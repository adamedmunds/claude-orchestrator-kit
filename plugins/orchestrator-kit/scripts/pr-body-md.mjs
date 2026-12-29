// The PR body's Markdown, from an evidence.json (design §10). pr-body.mjs is
// the command; this module only turns data into lines, so the tests can call
// it directly.
//
//   renderPrBody(data, { page, libraryRequired }) -> { text, lines, over, applied }
//
// `page` is where the proof page is: { url } once published, or { path }
// (relative to the repo) while it is only in the notes folder.
// `libraryRequired` is false in a repo with no acceptance library.
//
// Everything from the evidence is agent-written text, so none of it becomes
// Markdown or HTML on GitHub: plain text goes through mdText (escaped, one
// line, no @mentions), link targets through linkTarget, code through
// inlineCode. Release notes are the one Markdown field, and keep only
// paragraphs, lists, `code`, **bold** and https links.
//
// Order: the not-ready list, why, what changed, scope, tradeoffs, risk,
// verification, the changes to agreed behaviour, release notes, the proof
// page link, follow-ups. Release notes come after the warnings, so nothing
// in them can hide one.
//
// At most MAX_LINES lines, the last one exactly ATTRIBUTION. When the body is
// longer, it is shortened in this order, one step at a time, until it fits:
//   1. the blank lines before headings and the changes box go (GitHub shows
//      the body the same without them);
//   2. passing checks collapse, from the last one up, into one
//      "✅ n more checks pass (see the proof page)" line;
//   3. only the 3 risks with the highest confidence stay, plus a line
//      saying how many more are on the page;
//   4. follow-ups become a count;
//   5. why, what changed, scope and tradeoffs become one list under
//      "## Summary", a line each;
//   6. the release notes become a pointer to the proof page;
//   7. the changes to agreed behaviour become one line for each file, with
//      how many there are, how many of them removed something, and at most 3
//      of their reasons (those of the removals first), plus a line saying the
//      full list is on the page. A file's only change keeps its own line.
//      Skipped when it saves no line.
// Never dropped or folded: a failing check, a check waiting for or confirmed
// by the owner, a passing check with evidence from an earlier commit, a
// change to agreed behaviour with no reason given, "not reviewed yet", the
// not-ready list, and the library line (with each owner's override on a
// failure that couldn't be compared).
// When those alone are more than MAX_LINES, the body keeps them and `over`
// is true.
import { prReadiness } from "./evidence-format.mjs";
import { WHITESPACE, changeWords, confidenceWords, itemStaleness, libraryWords, linkHost, olderEvidence, oneLine, overrideWhen, plural } from "./evidence-text.mjs";

export const MAX_LINES = 40;
export const ATTRIBUTION = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

// Agent text as Markdown text: whitespace runs become one space, and every
// character Markdown or GitHub's HTML would act on is backslash-escaped.
// GitHub adds its own features on top, which a backslash doesn't stop; each
// is broken where it starts, checked against GitHub's renderer
// (gh api markdown, mode gfm):
// - @ gets a zero-width space after it: no mention, no email link;
// - "https://" becomes "https\://" and "www." "www\.": no autolink;
// - every $ is followed by an empty <b></b>: no math, in any arrangement
//   ($x$, $$x$$, $`x`$), while "$20" still reads "$20" (a backslash, an
//   entity or a zero-width space doesn't stop it);
// - #1, owner/repo#1 and GH-1 get an empty <b></b> before the number: no
//   issue link (a backslash doesn't stop them);
// - a ":" that opens an emoji shortcode (":white_check_mark:") gets an
//   empty <b></b> after it: no emoji faking a status.
// The empty <b></b> shows nothing on GitHub.
const NOTHING = "<b></b>";
const mdEscape = (s) =>
  String(s ?? "")
    .replace(WHITESPACE, " ")
    .replace(/[\\`*_[\]()<>#|!~&]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/:\/\//g, "\\://")
    .replace(/(www)\./gi, "$1\\.")
    .replace(/\$/g, () => `$${NOTHING}`)
    .replace(/#(?=\d)/g, `#${NOTHING}`)
    .replace(/\b(gh)-(?=\d)/gi, `$1${NOTHING}-`)
    .replace(/:(?=(?:[a-zA-Z0-9+-]|\\_)+:)/g, `:${NOTHING}`);
// At the start of a line, -, + and = (lists, heading underlines) and "1."
// (a numbered list) are escaped too.
const leading = (t) => t.replace(/^([-+=])/, "\\$1").replace(/^(\d+)([.)])/, "$1\\$2");
export const mdText = (s) => leading(mdEscape(oneLine(s)));

// A link target, written <...> so its own brackets can't end the link.
export const linkTarget = (url) =>
  `<${String(url).replace(/[\s<>()\\]/g, (c) => ({ " ": "%20", "<": "%3C", ">": "%3E", "(": "%28", ")": "%29", "\\": "%5C" })[c] ?? encodeURIComponent(c))}>`;

// Inline code that survives backticks in the text.
export function inlineCode(s) {
  const text = oneLine(s);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

// Release notes: the same subset the proof page renders. `code`, **bold**
// and [text](https://...) links are kept; everything else is text.
function mdInline(s) {
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https:\/\/[^\s()]+)\)/g;
  let out = "";
  let last = 0;
  for (const m of s.matchAll(re)) {
    out += mdEscape(s.slice(last, m.index));
    if (m[1] !== undefined) out += inlineCode(m[1]);
    else if (m[2] !== undefined) out += `**${mdEscape(m[2])}**`;
    // The host after the link, in plain text, so link text that looks like
    // one address can't hide that it goes to another.
    else out += `[${mdEscape(m[3])}](${linkTarget(m[4])}) (${mdEscape(linkHost(m[4]))})`;
    last = m.index + m[0].length;
  }
  return out + mdEscape(s.slice(last));
}
// Paragraphs (one line each) and - or 1. lists, blocks separated by a blank
// line; heading marks are dropped.
export function releaseNotesLines(text) {
  const blocks = text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n").map((l) => l.trim());
      if (lines.every((l) => /^[-*] /.test(l))) return lines.map((l) => `- ${leading(mdInline(l.slice(2).trim()))}`);
      if (lines.every((l) => /^\d+[.)] /.test(l))) return lines.map((l, i) => `${i + 1}. ${leading(mdInline(l.replace(/^\d+[.)] /, "").trim()))}`);
      return [leading(mdInline(lines.map((l) => l.replace(/^#{1,6} /, "")).join(" ").trim()))];
    });
  return blocks.flatMap((b, i) => (i ? ["", ...b] : b));
}

// One verification line per item.
function itemLine(item, commit) {
  const stale = itemStaleness(item, commit);
  const older = olderEvidence(item);
  const what = `${mdText(item.id)} ${mdText(item.text)}`;
  const notes = [stale, older].filter(Boolean).join("; ");
  switch (item.status) {
    case "PASS":
      return `- ✅ ${what}${notes ? ` (${notes})` : ""}`;
    case "FAIL":
      return `- ❌ ${what}${item.note ? `. What happened: ${mdText(item.note)}` : ""}${notes ? ` (${notes})` : ""}`;
    case "OWNER CONFIRMED":
      return `- ✅ ${what} (confirmed by the owner${stale ? ` ${stale.replace(/^confirmed /, "")}` : ""})`;
    default:
      return item.owner?.deferred
        ? `- Owner to check later (they said it can wait): ${what}`
        : `- Owner to check, not done yet: ${what}`;
  }
}

const hasReason = (f) => !!f.reason?.trim();
function flaggedLine(f) {
  const where = `${inlineCode(f.file)}${f.test ? ` ("${mdText(f.test)}")` : ""}`;
  const was = f.old === null ? "" : ` Was ${inlineCode(f.old)}`;
  // A line with nothing before it was added: "Added `x`.", not "now `x`".
  const now = f.new === null ? (f.old === null ? " Removed." : ", now removed.") : was ? `, now ${inlineCode(f.new)}.` : ` Added ${inlineCode(f.new)}.`;
  const reason = hasReason(f) ? ` Why: ${mdText(f.reason)}` : " **No reason given.**";
  return `> - ${changeWords(f.change)} in ${where}.${was}${now}${reason}`;
}

// The changes that removed something, by kind, the most serious first, in the
// words of CHANGE_WORDS. An assertion that went is an "assertion-changed" with
// nothing new.
const REMOVALS = [
  { word: "removed check", is: (f) => f.change === "case-removed" },
  { word: "removed step", is: (f) => f.change === "step-removed" },
  { word: "removed expectation", is: (f) => f.change === "assertion-changed" && f.new === null },
];

// ", 2 of them removed checks and 1 a removed step", or "" with no removals.
function removedWords(changes) {
  const parts = REMOVALS.map(({ word, is }) => ({ word, n: changes.filter(is).length }))
    .filter(({ n }) => n)
    .map(({ word, n }, i) => `${n}${i ? "" : " of them"} ${n === 1 ? `a ${word}` : `${word}s`}`);
  if (!parts.length) return "";
  return `, ${[parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(" and ")}`;
}

// The flagged changes grouped by file: a line for each change with no reason,
// then one for the rest of the file's, then `where` the full list is.
function flaggedByFile(flagged, where) {
  const lines = [];
  for (const file of new Set(flagged.map((f) => f.file))) {
    const changes = flagged.filter((f) => f.file === file);
    const rest = changes.filter(hasReason);
    lines.push(...changes.filter((f) => !hasReason(f)).map(flaggedLine));
    if (rest.length < 2) {
      lines.push(...rest.map(flaggedLine));
      continue;
    }
    const removalsFirst = [...REMOVALS.flatMap(({ is }) => rest.filter(is)), ...rest];
    const reasons = [...new Set(removalsFirst.map((f) => oneLine(f.reason).replace(/\.$/, "")))];
    const why = reasons.slice(0, 3).map(mdText);
    if (reasons.length > 3) why.push(`and ${plural(reasons.length - 3, "more reason")}`);
    lines.push(`> - ${rest.length}${rest.length < changes.length ? " other" : ""} changes in ${inlineCode(file)}${removedWords(rest)}. Why: ${why.join("; ")}.`);
  }
  return [...lines, `> - The full list, with the old and new text of each change, is on the proof page: ${where}`];
}

// The body's lines with the given shortening steps applied: `collapse` is
// how many passing checks are folded into one line; the rest are booleans.
function layout(data, page, libraryRequired, { collapse = 0, topRisks = false, followUpCount = false, tight = false, compactSummary = false, releaseOnPage = false, changesByFile = false }) {
  const sections = [];
  const add = (lines) => lines.length && sections.push(lines);

  const notReady = prReadiness(data, data.commit, { libraryRequired });
  if (notReady.length) add(["**Not ready for a PR yet.** What's missing:", ...notReady.map((m) => `- ${mdText(m)}`)]);

  const s = data.summary;
  const scope = [];
  if (s.scope.trim()) scope.push(oneLine(s.scope));
  if (s.outOfScope.trim()) scope.push(`Out of scope: ${oneLine(s.outOfScope)}`);
  if (compactSummary) {
    const lead = (label, text) => `- **${label}.** ${mdText(text)}`;
    add([
      "## Summary",
      lead("Why", s.why),
      lead("What changed", s.what),
      ...(scope.length ? [lead("Scope", `${scope.map((x) => x.replace(/\.$/, "")).join(". ")}.`)] : []),
      ...(s.tradeoffs.trim() ? [lead("Tradeoffs", s.tradeoffs)] : []),
    ]);
  } else {
    add(["## Why", mdText(s.why)]);
    add(["## What changed", mdText(s.what)]);
    if (scope.length) add(["## Scope", ...scope.map((l, i) => `${mdText(l)}${i < scope.length - 1 ? "  " : ""}`)]);
    if (s.tradeoffs.trim()) add(["## Tradeoffs", mdText(s.tradeoffs)]);
  }

  // Risk: the blast-radius risks, then the whole library's results.
  let risks = data.risk.map((r, i) => ({ ...r, i }));
  const dropped = topRisks && risks.length > 3 ? risks.length - 3 : 0;
  if (dropped) {
    const keep = new Set([...risks].sort((a, b) => b.confidence - a.confidence || a.i - b.i).slice(0, 3).map((r) => r.i));
    risks = risks.filter((r) => keep.has(r.i));
  }
  // The library line, in Markdown pieces joined by spaces: plain text through
  // mdText, the owner's words in a code span, so nothing in them can pass for
  // the line's own wording.
  const lw = libraryWords(data, { libraryRequired });
  const lib = [mdText(lw.summary)];
  if (data.library) {
    const l = data.library;
    const nc = lw.notCompared;
    // Nothing compared, nothing sorted: no counts that read as measured.
    if (!nc.length)
      lib.push(
        mdText(
          `This change broke ${lw.broke.length || "none"}; ${l.alreadyBroken.length} ${l.alreadyBroken.length === 1 ? "was" : "were"} broken before it; ${l.unreliable.length} ${l.unreliable.length === 1 ? "passes" : "pass"} only sometimes.`,
        ),
      );
    else {
      // Each override with the owner's words: never folded away.
      lib.push(mdText(`Couldn't compare with ${data.base}, so none of the failures could be sorted: ${nc.length} ${nc.length === 1 ? "fails" : "fail"} on this branch.`));
      for (const c of nc.filter((x) => x.override))
        lib.push(`${mdText(`Owner: not this ticket, for "${c.test}" (${c.file}), in their words:`)} ${inlineCode(c.override.note)} ${mdText(`(${overrideWhen(c, l)}).`)}`);
      const waiting = nc.filter((x) => !x.override).length;
      if (waiting) lib.push(mdText(`${waiting} still ${waiting === 1 ? "counts" : "count"} as broken by this change.`));
    }
    if (lw.stale) lib.push(mdText(lw.stale));
  }
  if (lw.setAside) lib.push(mdText(lw.setAside));
  add([
    "## Risk",
    ...risks.map((r) => `- ${mdText(r.risk)} (${confidenceWords(r.confidence)})`),
    ...(dropped ? [`- ${plural(dropped, "more risk")} with lower confidence, listed on the proof page.`] : []),
    `- ${lib.join(" ")}`,
  ]);

  // Verification: one line per item. Only plain passes (checked at this
  // commit, all evidence from it) collapse, from the end.
  const plainPass = (it) => it.status === "PASS" && !itemStaleness(it, data.commit) && !olderEvidence(it);
  const passIdx = data.checklist.map((it, i) => (plainPass(it) ? i : -1)).filter((i) => i >= 0);
  const folded = new Set(passIdx.slice(passIdx.length - collapse));
  const verify = data.checklist.filter((_, i) => !folded.has(i)).map((it) => itemLine(it, data.commit));
  if (folded.size) verify.push(`- ✅ ${folded.size} ${verify.length ? "more " : ""}${folded.size === 1 ? "check passes" : "checks pass"} (see the proof page)`);
  const tf = data.testsFailBefore;
  if (tf?.tests.length) {
    const n = (b) => tf.tests.filter((t) => t.bucket === b).length;
    const parts = [`${n("failed-on-base")} ${n("failed-on-base") === 1 ? "fails" : "fail"} without the change, so ${n("failed-on-base") === 1 ? "it proves" : "they prove"} it`];
    if (n("could-not-run-on-base")) parts.push(`${n("could-not-run-on-base")} couldn't run without it`);
    if (n("passed-on-base")) parts.push(`${n("passed-on-base")} ${n("passed-on-base") === 1 ? "passes" : "pass"} without it, so ${n("passed-on-base") === 1 ? "it doesn't" : "they don't"} prove it`);
    verify.push(`- New and changed tests: ${parts.join("; ")}.`);
  }
  if (!data.review) verify.push("- Not reviewed yet: no code review has run.");
  add(["## Verification", ...verify]);

  const pageAt = page.url ? linkTarget(page.url) : `${inlineCode(page.path)} in the notes folder (not published).`;
  const flagged = data.changedCases?.flagged ?? [];
  if (flagged.length) add(["> [!WARNING]", "> **Changes to agreed behaviour.** These existing checks now test something different:", ...(changesByFile ? flaggedByFile(flagged, pageAt) : flagged.map(flaggedLine))]);

  if (data.releaseNotes && data.releaseNotes.trim())
    add(releaseOnPage ? ["Release notes: on the proof page."] : ["## Release notes", ...releaseNotesLines(data.releaseNotes)]);

  add([`Proof page${page.url ? ", with the walkthrough video and the evidence for each check" : ""}: ${pageAt}`]);

  const fu = data.followUps ?? [];
  if (fu.length)
    add(
      followUpCount
        ? [`Follow-ups: ${plural(fu.length, "ticket")}, listed on the proof page.`]
        : [
            "## Follow-ups",
            ...fu.map((f) => {
              const status = { draft: "drafted", approved: "approved", posted: "filed" }[f.status];
              const label = f.key ? mdText(f.key) : "link";
              const key = f.url ? `[${label}](${linkTarget(f.url)})` : f.key ? label : "";
              return `- ${mdText(f.title)} (${f.kind === "fix" ? "fix" : "follow-up"}, ${status}${key ? `: ${key}` : ""})`;
            }),
          ],
    );

  add([ATTRIBUTION]);
  // Tight: a heading or a quote box needs no blank line before it, but a
  // plain line does, or Markdown would join it to the list above.
  return sections.flatMap((lines, i) => (i === 0 || (tight && /^[#>]/.test(lines[0])) ? lines : ["", ...lines]));
}

export function renderPrBody(data, { page, libraryRequired = true }) {
  const passing = data.checklist.filter((i) => i.status === "PASS").length;
  const opts = {};
  const count = (o) => layout(data, page, libraryRequired, o).length;
  const fits = () => count(opts) <= MAX_LINES;
  if (!fits()) opts.tight = true;
  // Folding one passing line into one line saves nothing: start at 2.
  for (let k = 2; !fits() && k <= passing; k++) opts.collapse = k;
  for (const step of ["topRisks", "followUpCount", "compactSummary", "releaseOnPage"]) if (!fits()) opts[step] = true;
  // Grouping takes away old and new text, and adds a line of its own: only
  // when the body gets shorter.
  if (!fits() && count({ ...opts, changesByFile: true }) < count(opts)) opts.changesByFile = true;
  const lines = layout(data, page, libraryRequired, opts);
  return { lines, text: `${lines.join("\n")}\n`, over: lines.length > MAX_LINES, applied: opts };
}
