// The PR body's Markdown, from an evidence.json (design §10). pr-body.mjs is
// the command; this module only turns data into lines, so the tests can call
// it directly.
//
//   renderPrBody(data, { page }) -> { text, lines, over }
//
// `page` is where the proof page is: { url } once published, or { path }
// (relative to the repo) while it is only in the notes folder.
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
//   6. the release notes become a pointer to the proof page.
// A failing check, a check waiting for or confirmed by the owner, a change
// to agreed behaviour and the not-ready list are never dropped. When those
// alone are more than MAX_LINES, the body keeps them and `over` is true.
import { prReadiness } from "./evidence-format.mjs";
import { CHANGE_WORDS, confidenceWords, itemStaleness, libraryWords, oneLine, plural, statusWords } from "./evidence-text.mjs";

export const MAX_LINES = 40;
export const ATTRIBUTION = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

// Inline code that survives backticks in the text.
export function inlineCode(s) {
  const text = oneLine(s);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

// One verification line per item.
function itemLine(item, commit) {
  const stale = itemStaleness(item, commit);
  const what = `${oneLine(item.id)} ${oneLine(item.text)}`;
  switch (item.status) {
    case "PASS":
      return `- ✅ ${what}${stale ? ` (${stale})` : ""}`;
    case "FAIL":
      return `- ❌ ${what}${item.note ? `. What happened: ${oneLine(item.note)}` : ""}${stale ? ` (${stale})` : ""}`;
    case "OWNER CONFIRMED":
      return `- ✅ ${what} (confirmed by the owner${stale ? ` ${stale.replace(/^confirmed /, "")}` : ""})`;
    default:
      return item.owner?.deferred
        ? `- Owner to check later (they said it can wait): ${what}`
        : `- Owner to check, not done yet: ${what}`;
  }
}

function flaggedLine(f) {
  const where = `${inlineCode(f.file)}${f.test ? ` ("${oneLine(f.test)}")` : ""}`;
  const was = f.old === null ? "" : ` Was ${inlineCode(f.old)}`;
  const now = f.new === null ? (f.old === null ? " Removed." : ", now removed.") : `${was ? "," : ""} now ${inlineCode(f.new)}.`;
  const reason = f.reason && f.reason.trim() ? ` Why: ${oneLine(f.reason)}` : " **No reason given.**";
  return `> - ${CHANGE_WORDS[f.change]} in ${where}.${was}${now}${reason}`;
}

// The body's lines with the given shortening steps applied: `collapse` is
// how many passing checks are folded into one line; the rest are booleans.
function layout(data, page, { collapse = 0, topRisks = false, followUpCount = false, tight = false, compactSummary = false, releaseOnPage = false }) {
  const sections = [];
  const add = (lines) => lines.length && sections.push(lines);

  const notReady = prReadiness(data, data.commit);
  if (notReady.length) add(["**Not ready for a PR yet.** What's missing:", ...notReady.map((m) => `- ${oneLine(m)}`)]);

  const s = data.summary;
  const scope = [];
  if (s.scope.trim()) scope.push(oneLine(s.scope));
  if (s.outOfScope.trim()) scope.push(`Out of scope: ${oneLine(s.outOfScope)}`);
  if (compactSummary) {
    const lead = (label, text) => `- **${label}.** ${text}`;
    add([
      "## Summary",
      lead("Why", oneLine(s.why)),
      lead("What changed", oneLine(s.what)),
      ...(scope.length ? [lead("Scope", `${scope.map((x) => x.replace(/.$/, "")).join(". ")}.`)] : []),
      ...(s.tradeoffs.trim() ? [lead("Tradeoffs", oneLine(s.tradeoffs))] : []),
    ]);
  } else {
    add(["## Why", oneLine(s.why)]);
    add(["## What changed", oneLine(s.what)]);
    if (scope.length) add(["## Scope", ...scope.map((l, i) => (i < scope.length - 1 ? `${l}  ` : l))]);
    if (s.tradeoffs.trim()) add(["## Tradeoffs", oneLine(s.tradeoffs)]);
  }

  // Risk: the blast-radius risks, then the whole library's results.
  let risks = data.risk.map((r, i) => ({ ...r, i }));
  const dropped = topRisks && risks.length > 3 ? risks.length - 3 : 0;
  if (dropped) {
    const keep = new Set([...risks].sort((a, b) => b.confidence - a.confidence || a.i - b.i).slice(0, 3).map((r) => r.i));
    risks = risks.filter((r) => keep.has(r.i));
  }
  const lw = libraryWords(data);
  let lib = `- ${lw.summary}`;
  if (data.library) {
    const l = data.library;
    lib += ` This change broke ${l.brokeIt.length || "none"}; ${l.alreadyBroken.length} ${l.alreadyBroken.length === 1 ? "was" : "were"} broken before it; ${l.unreliable.length} ${l.unreliable.length === 1 ? "passes" : "pass"} only sometimes.`;
    if (lw.stale) lib += ` ${lw.stale}`;
  }
  lib += ` ${lw.setAside}`;
  add([
    "## Risk",
    ...risks.map((r) => `- ${oneLine(r.risk)} (${confidenceWords(r.confidence)})`),
    ...(dropped ? [`- ${plural(dropped, "more risk")} with lower confidence, listed on the proof page.`] : []),
    lib,
  ]);

  // Verification: one line per item, passing ones collapsed from the end.
  const passIdx = data.checklist.map((it, i) => (it.status === "PASS" ? i : -1)).filter((i) => i >= 0);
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
  add(["## Verification", ...verify]);

  if (data.releaseNotes && data.releaseNotes.trim())
    add(
      releaseOnPage
        ? ["Release notes: on the proof page."]
        : ["## Release notes", ...data.releaseNotes.replace(/\r\n/g, "\n").trim().split("\n").filter((l, i, a) => l.trim() || (a[i - 1] ?? "").trim())],
    );

  const flagged = data.changedCases?.flagged ?? [];
  if (flagged.length) add(["> [!WARNING]", "> **Changes to agreed behaviour.** These existing checks now test something different:", ...flagged.map(flaggedLine)]);

  add([
    page.url
      ? `Proof page, with the walkthrough video and the evidence for each check: ${page.url}`
      : `The proof page isn't published. It is in the notes folder at ${inlineCode(page.path)}.`,
  ]);

  const fu = data.followUps ?? [];
  if (fu.length)
    add(
      followUpCount
        ? [`Follow-ups: ${plural(fu.length, "ticket")}, listed on the proof page.`]
        : [
            "## Follow-ups",
            ...fu.map((f) => {
              const status = { draft: "drafted", approved: "approved", posted: "filed" }[f.status];
              const key = f.key ? (f.url ? `[${oneLine(f.key)}](${f.url})` : oneLine(f.key)) : f.url ? `[link](${f.url})` : "";
              return `- ${oneLine(f.title)} (${f.kind === "fix" ? "fix" : "follow-up"}, ${status}${key ? `: ${key}` : ""})`;
            }),
          ],
    );

  add([ATTRIBUTION]);
  // Tight: a heading or a quote box needs no blank line before it, but a
  // plain line does, or Markdown would join it to the list above.
  return sections.flatMap((lines, i) => (i === 0 || (tight && /^[#>]/.test(lines[0])) ? lines : ["", ...lines]));
}

export function renderPrBody(data, { page }) {
  const passing = data.checklist.filter((i) => i.status === "PASS").length;
  const opts = {};
  const fits = () => layout(data, page, opts).length <= MAX_LINES;
  if (!fits()) opts.tight = true;
  // Folding one passing line into one line saves nothing: start at 2.
  for (let k = 2; !fits() && k <= passing; k++) opts.collapse = k;
  for (const step of ["topRisks", "followUpCount", "compactSummary", "releaseOnPage"]) if (!fits()) opts[step] = true;
  const lines = layout(data, page, opts);
  return { lines, text: `${lines.join("\n")}\n`, over: lines.length > MAX_LINES, applied: opts };
}
