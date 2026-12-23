// The proof page's HTML: one self-contained page (CSS and the little JS it
// needs inline) rendering an evidence.json, in the order of the design's §9.
// proof-page.mjs is the command that writes it; this module only turns data
// into markup, so the tests can call it directly.
//
//   renderProofPage(data, { media, prUrl, evidenceFile }) -> html
//
// `data` must already be valid (validateEvidence). `media(path)` says
// whether a file the page points at exists and how big it is
// ({ exists, size, outside }); a missing one, or one the command refused
// because it is a link or lies outside the evidence folder (outside), is
// named on the page instead of showing a broken player or image. `prUrl` links the PR number when known.
//
// Everything in the evidence is agent-written text, so every piece of it is
// HTML-escaped, and paths are URL-encoded before they go into src or href.
// The page reads without JS; the script only makes video chapter links seek
// the video.
import { prReadiness } from "./evidence-format.mjs";
import {
  KIND_WORDS,
  caveats,
  changeWords,
  confidenceWords,
  entryIsOlder,
  itemStaleness,
  libraryWords,
  linkHost,
  overrideWhen,
  plural,
  principleName,
  short,
  statusWords,
  tally,
  when,
} from "./evidence-text.mjs";

export const PUBLISH_LIMIT = 15 * 1024 * 1024; // an Artifact's per-file limit

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const UNESC = Object.fromEntries(Object.entries(ESC).map(([k, v]) => [v, k]));
const unesc = (s) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => UNESC[e]);
// An evidence path (already checked: relative, forward slashes, no scheme)
// as a URL, each part encoded.
export const href = (p) => esc(p.split("/").map(encodeURIComponent).join("/"));

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// Every evidence path the page points at, in page order, with what it is:
// [{ path, what }]. The proof-page command checks these exist and lists
// them for publishing.
export function referencedFiles(data) {
  const out = [];
  const add = (p, what) => p && !out.some((x) => x.path === p) && out.push({ path: p, what });
  for (const item of data.checklist)
    for (const e of item.evidence) {
      if (e.type === "acceptance") {
        add(e.video, "video");
        add(e.results, "results");
      }
      if (e.type === "screenshot") add(e.path, "screenshot");
      if (e.type === "file") add(e.path, "file");
    }
  for (const s of data.howItWorks?.steps ?? []) add(s.image, "image");
  return out;
}

// The walkthrough videos: one per video file the website checks point at,
// in order of first use, each with its chapters sorted by start time.
function videosOf(data) {
  const videos = [];
  data.checklist.forEach((item) =>
    item.evidence.forEach((e) => {
      if (e.type !== "acceptance" || !e.video) return;
      let v = videos.find((x) => x.path === e.video);
      if (!v) videos.push((v = { path: e.video, id: `video-${videos.length + 1}`, chapters: [] }));
      if (!v.chapters.some((c) => c.step === e.step && c.startMs === e.startMs)) v.chapters.push({ ...e, itemId: item.id });
    }),
  );
  for (const v of videos) v.chapters.sort((a, b) => a.startMs - b.startMs);
  return videos;
}

// Release notes are the one Markdown field: paragraphs, - or 1. lists,
// `code`, **bold** and [text](https://...) links. Everything is escaped
// first.
export function markdown(text) {
  const inline = (s) =>
    s
      .split(/(`[^`]+`)/)
      .map((part) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 1
          ? `<code>${esc(part.slice(1, -1))}</code>`
          : esc(part)
              .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
              // The host after the link, so link text that looks like one
              // address can't hide that it goes to another.
              .replace(/\[([^\]]+)\]\((https:\/\/[^\s()]+)\)/g, (_, text, url) => `<a href="${url}">${text}</a> <span class="muted">(${esc(linkHost(unesc(url)))})</span>`),
      )
      .join("");
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n").map((l) => l.trim());
      if (lines.every((l) => /^[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join("")}</ul>`;
      if (lines.every((l) => /^\d+[.)] /.test(l))) return `<ol>${lines.map((l) => `<li>${inline(l.replace(/^\d+[.)] /, ""))}</li>`).join("")}</ol>`;
      return `<p>${inline(lines.map((l) => l.replace(/^#{1,6} /, "")).join(" "))}</p>`;
    })
    .join("\n");
}

const section = (id, title, body, cls = "") =>
  `<section id="${id}" class="band${cls ? ` ${cls}` : ""}"><div class="wrap">\n<h2>${esc(title)}</h2>\n${body}\n</div></section>`;
const folded = (id, title, summary, body) =>
  `<section id="${id}" class="band"><div class="wrap">\n<details>\n<summary><h2>${esc(title)}</h2><span class="sum">${esc(summary)}</span></summary>\n${body}\n</details>\n</div></section>`;
const note = (cls, text) => `<p class="flag ${cls}">${text}</p>`;
const code = (s) => `<pre><code>${esc(s)}</code></pre>`;

export function renderProofPage(data, { media = () => ({ exists: true, size: 0 }), prUrl = null, evidenceFile = "evidence.json", libraryRequired = true } = {}) {
  const t = tally(data);
  const notReady = prReadiness(data, data.commit, { libraryRequired });
  const videos = videosOf(data);
  const videoOf = (path) => videos.find((v) => v.path === path);
  const missing = (p) => !media(p).exists;

  // A plain note that a file the page would show can't be shown.
  const missingNote = (p, what) =>
    note(
      "warn",
      media(p).outside
        ? `The ${esc(what)} <code>${esc(p)}</code> is a link or lies outside the evidence folder, so it isn't shown.`
        : `The ${esc(what)} <code>${esc(p)}</code> is missing, so it can't be shown.`,
    );
  const gone = (p) => (media(p).outside ? "isn't in the evidence folder" : "is missing");

  const parts = [];

  // Header. Never all green while something is missing: the ✅ goes when
  // the evidence isn't enough for a PR, when some of it is from an earlier
  // commit, or when the code hasn't been reviewed.
  const warnings = caveats(data);
  const green = !notReady.length && t.all && !warnings.length;
  const verdict = green
    ? `✅ ${t.line}`
    : [
        `${t.line}.`,
        ...(notReady.length ? [`Not ready for a PR: ${plural(notReady.length, "thing")} missing.`] : []),
        ...warnings,
      ].join(" ");
  const verdictClass = notReady.length || t.failing ? "bad" : green ? "ok" : "wait";
  const meta = [
    ["Verified at commit", `<code title="${esc(data.commit)}">${esc(short(data.commit))}</code>`],
    ["Branch", `<code>${esc(data.branch)}</code>`],
    ["Builds on", `<code>${esc(data.base)}</code>`],
  ];
  if (data.pr) meta.push(["Pull request", prUrl ? `<a href="${esc(prUrl)}">#${data.pr}</a>` : `#${data.pr}`]);
  meta.push(["Evidence written", esc(when(data.generatedAt))]);
  const segs = data.checklist
    .map((item) => {
      const cls = { PASS: "pass", "OWNER CONFIRMED": "pass", FAIL: "fail", "OWNER CHECK": "owner" }[item.status];
      return `<a class="seg ${cls}" href="#item-${data.checklist.indexOf(item) + 1}" title="${esc(`${item.id}: ${statusWords(item).words}`)}">${esc(item.id)}</a>`;
    })
    .join("");
  parts.push(`<header id="top" class="band head"><div class="wrap">
<p class="ticket">${esc(data.ticket)}</p>
<h1>${esc(data.title)}</h1>
<p class="verdict ${verdictClass}">${esc(verdict)}</p>
<div class="tally" aria-label="Checklist results">${segs}</div>
<dl class="meta">${meta.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>
</div></header>`);

  if (notReady.length)
    parts.push(
      section(
        "not-ready",
        "Not ready for a PR",
        `<p>This evidence isn't enough to open or update a pull request yet. What's missing:</p>\n<ul>${notReady.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>`,
        "alert",
      ),
    );

  // Changes to agreed behaviour.
  const flagged = data.changedCases?.flagged ?? [];
  if (flagged.length)
    parts.push(
      section(
        "changes",
        "Changes to agreed behaviour",
        `<p>These existing checks now test something different from what was agreed before this ticket.</p>\n` +
          flagged
            .map(
              (f) => `<article class="change">
<p class="what"><strong>${esc(changeWords(f.change))}</strong> in <code>${esc(f.file)}</code>${f.test ? `, check "${esc(f.test)}"` : ""}</p>
<div class="was"><p class="lbl">Before</p>${f.old === null ? "<p>Nothing: this was added.</p>" : code(f.old)}</div>
<div class="now"><p class="lbl">Now</p>${f.new === null ? "<p>Removed.</p>" : code(f.new)}</div>
${f.reason && f.reason.trim() ? `<p class="reason"><strong>Why.</strong> ${esc(f.reason)}</p>` : note("bad", "❌ <strong>No reason given.</strong> A pull request can't open until the reason for this change is written.")}
</article>`,
            )
            .join("\n"),
        "alert",
      ),
    );

  // What changed, why, scope.
  const s = data.summary;
  const rows = [
    ["What changed", s.what],
    ["Why", s.why],
    ["Scope", s.scope],
    ["Out of scope", s.outOfScope],
    ["Tradeoffs", s.tradeoffs],
  ].filter(([, v]) => v && v.trim());
  parts.push(section("summary", "What changed and why", `<dl class="summary">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`));

  if (data.releaseNotes && data.releaseNotes.trim()) parts.push(section("release-notes", "Release notes", `<div class="md">${markdown(data.releaseNotes)}</div>`));

  // Checklist with evidence.
  const entryHtml = (e, item) => {
    const older = entryIsOlder(e, item) ? note("warn", `Taken at an earlier commit (${esc(short(e.takenAt))}) than the item was last checked at.`) : "";
    switch (e.type) {
      case "acceptance": {
        const mark = e.status === "passed" ? "✅" : "❌";
        const where = `<p class="src">Recorded check "${esc(e.test)}" in <code>${esc(e.spec)}</code>${
          !e.results ? "" : missing(e.results) ? `. <span class="muted">Its step results file <code>${esc(e.results)}</code> ${gone(e.results)}.</span>` : `. <a href="${href(e.results)}">Step results</a>`
        }</p>`;
        let watch = "";
        if (e.video) {
          const v = videoOf(e.video);
          watch = missing(e.video)
            ? ` <span class="muted">(its video ${gone(e.video)})</span>`
            : ` <a class="chapter" href="#${v.id}" data-seek="${(e.startMs / 1000).toFixed(2)}">Watch from ${clock(e.startMs)}</a>`;
        }
        const status = e.status === "passed" ? "" : ` <strong class="bad-text">(step ${esc(e.status)})</strong>`;
        return `<li class="ev"><p>${mark} ${esc(e.step)}${status}${watch}</p>${where}</li>`;
      }
      case "test":
        return `<li class="ev"><p>Test "${esc(e.name)}"</p><p class="src"><code>${esc(e.file)}</code></p></li>`;
      case "query":
        return `<li class="ev"><p>Database query, expected the output to ${
          e.expect.contains ? `contain ${e.expect.contains.map((x) => `<code>${esc(x)}</code>`).join(", ")}` : `be <code>${esc(e.expect.equals)}</code>`
        }</p>${code(e.command)}<p class="lbl">Output</p>${code(e.output)}</li>`;
      case "request":
        return `<li class="ev"><p>API call <code>${esc(e.method)} ${esc(e.url)}</code> answered <strong>${e.status}</strong></p>${
          e.request !== undefined ? `<p class="lbl">Sent</p>${code(e.request)}` : ""
        }${e.response !== undefined ? `<p class="lbl">Answer</p>${code(e.response)}` : ""}${older}</li>`;
      case "screenshot":
        return `<li class="ev"><figure>${
          missing(e.path) ? missingNote(e.path, "screenshot") : `<a href="${href(e.path)}"><img src="${href(e.path)}" alt="${esc(e.caption || "Screenshot")}" loading="lazy"></a>`
        }${e.caption ? `<figcaption>${esc(e.caption)}</figcaption>` : ""}</figure>${older}</li>`;
      case "file":
        return `<li class="ev">${
          missing(e.path) ? missingNote(e.path, "file") : `<p><a href="${href(e.path)}">${esc(e.caption || e.path)}</a> <span class="muted">(<code>${esc(e.path)}</code>)</span></p>`
        }${older}</li>`;
      case "manual":
        return `<li class="ev"><p><span class="tag">Checked by hand</span> ${esc(e.text)}</p>${older}</li>`;
      default:
        return "";
    }
  };
  const itemHtml = (item, i) => {
    const sw = statusWords(item);
    const cls = { PASS: "pass", "OWNER CONFIRMED": "pass", FAIL: "fail", "OWNER CHECK": "owner" }[item.status];
    const stale = itemStaleness(item, data.commit);
    let owner = "";
    if (item.status === "OWNER CONFIRMED")
      owner = `<p class="owner-note"><strong>The owner said.</strong> ${esc(item.owner.note)} <span class="muted">(confirmed at <code>${esc(short(item.owner.confirmedAt))}</code>, ${esc(when(item.owner.confirmedOn))})</span></p>`;
    else if (item.owner?.deferred)
      owner = `<p class="owner-note"><strong>The owner said it can wait.</strong> ${esc(item.owner.note)} <span class="muted">(${esc(when(item.owner.deferredOn))})</span></p>`;
    return `<article class="item ${cls}" id="item-${i + 1}">
<p class="st">${sw.mark ? `${sw.mark} ` : ""}${esc(sw.words)}${item.kind === "owner" ? "" : ` <span class="kind">${esc(KIND_WORDS[item.kind])}</span>`}</p>
<h3><span class="id">${esc(item.id)}</span> ${esc(item.text)}</h3>
${stale ? note("warn", esc(stale.charAt(0).toUpperCase() + stale.slice(1)) + ".") : ""}
${item.note ? `<p class="note">${esc(item.note)}</p>` : ""}${owner}
${item.evidence.length ? `<ul class="evidence">${item.evidence.map((e) => entryHtml(e, item)).join("")}</ul>` : ""}
</article>`;
  };
  parts.push(section("checklist", "Checklist", data.checklist.map(itemHtml).join("\n")));

  // Walkthrough videos.
  if (videos.length)
    parts.push(
      section(
        "video",
        videos.length === 1 ? "Walkthrough video" : "Walkthrough videos",
        videos
          .map((v) => {
            const m = media(v.path);
            const player = !m.exists
              ? `<div id="${v.id}">${missingNote(v.path, "video")}</div>`
              : `<video id="${v.id}" src="${href(v.path)}#t=0.1" controls preload="metadata" playsinline></video>${
                  m.size > PUBLISH_LIMIT ? note("warn", `This video is ${esc(mb(m.size))}, more than a published page can carry. If it doesn't play here, it is in the ticket's evidence folder as <code>${esc(v.path)}</code>.`) : ""
                }`;
            const chapters = v.chapters
              .map(
                (c) =>
                  `<li>${c.status === "passed" ? "✅" : "❌"} <a class="chapter" href="#${v.id}" data-seek="${(c.startMs / 1000).toFixed(2)}">${clock(c.startMs)}</a> ${esc(c.step)}</li>`,
              )
              .join("");
            return `<div class="video">${player}<p class="lbl">Chapters</p><ol class="chapters">${chapters}</ol></div>`;
          })
          .join("\n"),
      ),
    );

  // How it works now.
  if (data.howItWorks)
    parts.push(
      section(
        "how",
        "How it works now",
        `<h3>${esc(data.howItWorks.title)}</h3>\n<ol class="how">${data.howItWorks.steps
          .map(
            (st) =>
              `<li><p class="cap">${esc(st.caption)}</p>${
                st.image ? (missing(st.image) ? missingNote(st.image, "diagram") : `<img src="${href(st.image)}" alt="${esc(st.caption)}" loading="lazy">`) : ""
              }${st.text ? `<p>${esc(st.text)}</p>` : ""}</li>`,
          )
          .join("")}</ol>`,
      ),
    );

  // Tests that prove it.
  const tf = data.testsFailBefore;
  const maintenance = data.changedCases?.maintenance ?? [];
  if (!tf) parts.push(section("tests", "Tests that prove it", note("warn", "The check that new tests fail without the change hasn't run yet.")));
  else {
    const groups = [
      ["failed-on-base", "Fail without the change: these prove the change"],
      ["could-not-run-on-base", "Couldn't run without the change: the code they test is new, which proves less"],
      ["passed-on-base", "Pass without the change: these don't prove the change"],
    ].map(([b, title]) => ({ b, title, tests: tf.tests.filter((x) => x.bucket === b) }));
    const [proves, couldnt, doesnt] = groups.map((g) => g.tests.length);
    const sum = tf.tests.length
      ? `${proves} ${proves === 1 ? "proves" : "prove"} it, ${couldnt} couldn't run, ${doesnt} ${doesnt === 1 ? "doesn't" : "don't"} prove it`
      : "no new or changed tests";
    let body = `<p>The tests this ticket adds or changes, run against <code>${esc(data.base)}</code> (commit <code>${esc(short(tf.baseCommit))}</code>) without the change.</p>`;
    if (tf.commit !== data.commit) body += note("warn", `These tests came from commit ${esc(short(tf.commit))}, not ${esc(short(data.commit))}.`);
    if (!tf.tests.length) body += "<p>This ticket adds or changes no unit or integration tests.</p>";
    else
      body += groups
        .map(
          (g) =>
            `<div class="bucket ${g.b}"><h3>${esc(g.title)} <span class="count">(${g.tests.length})</span></h3>${
              g.tests.length
                ? `<ul>${g.tests.map((x) => `<li><p>${esc(x.name)} <span class="muted"><code>${esc(x.file)}</code></span></p>${x.excerpt ? code(x.excerpt) : ""}</li>`).join("")}</ul>`
                : "<p class=\"muted\">None.</p>"
            }</div>`,
        )
        .join("");
    body += `<p class="lbl">Command</p>${code(tf.command)}`;
    if (maintenance.length)
      body += `<h3>Existing checks edited without changing what they check (${maintenance.length})</h3><ul>${maintenance
        .map((m) => `<li><code>${esc(m.file)}</code>${m.test ? `, "${esc(m.test)}"` : ""}: ${esc(m.summary)}</li>`)
        .join("")}</ul>`;
    parts.push(folded("tests", "Tests that prove it", sum, body));
  }

  // Decisions made without you.
  if (data.decisions.length)
    parts.push(
      section(
        "decisions",
        "Decisions made without you",
        `<ul class="decisions">${data.decisions
          .map(
            (d) =>
              `<li><p><strong>${esc(d.decision)}</strong></p>${d.why ? `<p>${esc(d.why)}</p>` : ""}${
                principleName(d.principle) ? `<p class="muted">Principle: ${esc(principleName(d.principle))}</p>` : ""
              }</li>`,
          )
          .join("")}</ul>`,
      ),
    );

  // Review summary.
  const r = data.review;
  if (!r) parts.push(section("review", "Code review", note("warn", "The code hasn't been reviewed yet.")));
  else {
    const reds = r.fixed.filter((f) => f.severity === "red").length;
    const yellows = r.fixed.length - reds;
    const body =
      `<p>${plural(r.rounds, "review round")}. Fixed: ${reds} blocking (🔴), ${yellows} important (🟡). Left open: ${r.notes.length} minor (🟢).</p>` +
      (r.fixed.length
        ? `<ul>${r.fixed.map((f) => `<li>${f.severity === "red" ? "🔴" : "🟡"} Fixed: ${esc(f.summary)}${principleName(f.principle) ? ` <span class="muted">(principle: ${esc(principleName(f.principle))})</span>` : ""}</li>`).join("")}</ul>`
        : "") +
      (r.notes.length ? `<ul>${r.notes.map((n) => `<li>🟢 Open: ${esc(n)}</li>`).join("")}</ul>` : "");
    parts.push(folded("review", "Code review", `${plural(r.rounds, "round")}, ${r.fixed.length} fixed, ${r.notes.length} left open`, body));
  }

  // Risk.
  const lw = libraryWords(data, { libraryRequired });
  const risks = data.risk.length
    ? `<ul class="risks">${data.risk
        .map(
          (k) =>
            `<li><p>${esc(k.risk)}</p><p class="conf"><span class="dots" aria-hidden="true">${"●".repeat(k.confidence)}${"○".repeat(5 - k.confidence)}</span> ${esc(
              confidenceWords(k.confidence).replace(/^c/, "C"),
            )}${k.evidence ? `. <span class="muted">${esc(k.evidence)}</span>` : ""}</p></li>`,
        )
        .join("")}</ul>`
    : "<p>No risks found beyond the checklist.</p>";
  const libRows = lw.rows
    .map(
      (row) =>
        `<div class="row ${row.key}${row.cases.length ? " some" : ""}"><p><strong>${esc(row.title)}</strong>: ${row.cases.length}</p>${
          row.cases.length
            ? `<ul>${row.cases
                .map(
                  (c) =>
                    `<li>"${esc(c.test)}" <span class="muted"><code>${esc(c.file)}</code></span>${[
                      c.branch ? ` passed ${c.branch.passed} of ${c.branch.runs} on this branch` : "",
                      c.base ? ` and ${c.base.passed} of ${c.base.runs} on ${esc(data.base)}` : "",
                    ].join("")}${c.fixTicket ? `. Fix ticket ${esc(c.fixTicket)}` : ""}${
                      c.override
                        ? `<p class="owner-note"><strong>Owner: not this ticket.</strong> ${esc(c.override.note)} <span class="muted">(${esc(overrideWhen(c, data.library))})</span></p>`
                        : ""
                    }</li>`,
                )
                .join("")}</ul>`
            : ""
        }</div>`,
    )
    .join("");
  parts.push(
    section(
      "risk",
      "Risk",
      `${risks}\n<h3>All saved checks</h3>\n<p>${esc(lw.summary)}</p>${lw.stale ? note("warn", esc(lw.stale)) : ""}${libRows}${lw.setAside ? `<p class="setaside"><strong>${esc(lw.setAside)}</strong></p>` : ""}`,
    ),
  );

  // Follow-ups.
  const fu = data.followUps ?? [];
  if (fu.length)
    parts.push(
      section(
        "follow-ups",
        "Follow-ups",
        `<ul>${fu
          .map((f) => {
            const label = f.key ? (f.url ? `<a href="${esc(f.url)}">${esc(f.key)}</a>` : esc(f.key)) : f.url ? `<a href="${esc(f.url)}">link</a>` : "";
            const status = { draft: "drafted, not filed yet", approved: "approved, not filed yet", posted: "filed" }[f.status];
            return `<li>${esc(f.title)} <span class="muted">(${f.kind === "fix" ? "fix" : "follow-up"}, ${status}${label ? `: ${label}` : ""})</span></li>`;
          })
          .join("")}</ul>`,
      ),
    );

  parts.push(
    `<footer class="band foot"><div class="wrap"><p>Made from <a href="${href(evidenceFile)}">${esc(evidenceFile)}</a>, written ${esc(when(data.generatedAt))} for commit <code>${esc(data.commit)}</code>.</p></div></footer>`,
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="claude:viewport-fit-sides" content="cover">
<title>${esc(`${data.ticket} proof`)}</title>
<style>${CSS}</style>
</head>
<body>
${parts.join("\n")}
<script>${JS}</script>
</body>
</html>
`;
}

// Chapter links seek their video. Without JS they still jump to it.
const JS = `
{
  for (const a of document.querySelectorAll("a[data-seek]"))
    a.addEventListener("click", (e) => {
      const v = document.getElementById(a.getAttribute("href").slice(1));
      if (!v || v.tagName !== "VIDEO") return;
      e.preventDefault();
      v.scrollIntoView({ block: "center" });
      const go = () => {
        v.currentTime = Number(a.dataset.seek);
        v.play().catch(() => {});
      };
      if (v.readyState >= 1) go();
      else v.addEventListener("loadedmetadata", go, { once: true });
    });
}
`;

const CSS = `
/* VOICE work: a test report a reviewer signs off from
   IDEA an inspection certificate: verdict first, then each check with its proof
   PICTURE the checklist strip under the title, one cell per item, coloured by result
   COLOUR white ground, near-black ink, one sober blue for links, green and red only for results
   TYPE system sans for text, system mono for commits, paths and code
   LAYOUT one reading column up to 880px; on a phone the same column with a 16px gutter */
:root {
  color-scheme: light;
  --bg: #ffffff; --ink: #14171c; --muted: #59616c; --rule: #d9dde3; --panel: #f4f6f8;
  --accent: #1d4ed8; --pass: #11703a; --pass-bg: #e6f4ea; --fail: #b4231f; --fail-bg: #fdeceb;
  --warn: #7a4b00; --warn-bg: #fff3d1; --owner: #5a4fcf; --owner-bg: #eeecfb; --code-bg: #f2f4f7;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0f1216; --ink: #e7eaee; --muted: #9aa3ae; --rule: #2a3038; --panel: #171b21;
    --accent: #8db0ff; --pass: #5fd08b; --pass-bg: #14271b; --fail: #ff8a80; --fail-bg: #2e1614;
    --warn: #f2c14e; --warn-bg: #2a2210; --owner: #b3a9ff; --owner-bg: #1e1b33; --code-bg: #1a1f26;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0f1216; --ink: #e7eaee; --muted: #9aa3ae; --rule: #2a3038; --panel: #171b21;
  --accent: #8db0ff; --pass: #5fd08b; --pass-bg: #14271b; --fail: #ff8a80; --fail-bg: #2e1614;
  --warn: #f2c14e; --warn-bg: #2a2210; --owner: #b3a9ff; --owner-bg: #1e1b33; --code-bg: #1a1f26;
}
* { box-sizing: border-box; min-width: 0; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; overflow-x: clip; }
a { color: var(--accent); }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.875em; }
code { overflow-wrap: anywhere; }
pre { background: var(--code-bg); border: 1px solid var(--rule); border-radius: 6px; padding: 10px 12px; margin: 6px 0 10px; overflow-x: auto; white-space: pre; }
pre code { overflow-wrap: normal; font-size: 13px; }
img, video { display: block; max-width: 100%; }
video { width: 100%; background: #000; border-radius: 6px; }
.band { padding-block: 28px; border-top: 1px solid var(--rule); }
.wrap { max-width: 880px; margin: 0 auto; padding-left: max(16px, 4vw, env(safe-area-inset-left, 0px)); padding-right: max(16px, 4vw, env(safe-area-inset-right, 0px)); }
@media (min-width: 960px) { .wrap { padding-left: 24px; padding-right: 24px; } }
h1 { font-size: clamp(28px, 5vw, 40px); line-height: 1.1; letter-spacing: -0.02em; margin: 4px 0 14px; overflow-wrap: anywhere; }
h2 { font-size: 22px; line-height: 1.25; margin: 0 0 14px; }
h3 { font-size: 17px; line-height: 1.35; margin: 0 0 8px; overflow-wrap: anywhere; }
p { margin: 0 0 8px; overflow-wrap: anywhere; }
ul, ol { padding-left: 1.3em; margin: 0 0 10px; }
li { margin-bottom: 6px; }
.muted { color: var(--muted); }
.head { background: var(--panel); border-top: 0; padding-block: 32px 24px; }
.ticket { font-weight: 600; color: var(--muted); margin: 0; }
.verdict { font-size: 22px; font-weight: 700; margin: 0 0 10px; }
.verdict.ok { color: var(--pass); }
.verdict.bad { color: var(--fail); }
.verdict.wait { color: var(--owner); }
.tally { display: flex; flex-wrap: wrap; gap: 4px; margin: 0 0 18px; }
.seg { flex: 1 1 52px; max-width: 140px; text-align: center; padding: 6px 4px; border-radius: 4px; font: 600 13px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-decoration: none; overflow-wrap: anywhere; }
.seg.pass { background: var(--pass-bg); color: var(--pass); box-shadow: inset 0 -3px 0 var(--pass); }
.seg.fail { background: var(--fail-bg); color: var(--fail); box-shadow: inset 0 -3px 0 var(--fail); }
.seg.owner { background: var(--owner-bg); color: var(--owner); box-shadow: inset 0 -3px 0 var(--owner); }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px 20px; margin: 0; }
.meta dt { font-size: 13px; color: var(--muted); }
.meta dd { margin: 0; overflow-wrap: anywhere; }
.alert { background: var(--fail-bg); }
.alert h2 { color: var(--fail); }
.change { background: var(--bg); border: 1px solid var(--rule); border-left: 4px solid var(--fail); border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; }
.lbl { font-size: 13px; font-weight: 600; color: var(--muted); margin: 8px 0 2px; }
.flag { border-radius: 6px; padding: 8px 12px; margin: 6px 0 10px; }
.flag.warn { background: var(--warn-bg); color: var(--warn); }
.flag.bad { background: var(--fail-bg); color: var(--fail); border: 1px solid var(--fail); }
.bad-text { color: var(--fail); }
.summary { margin: 0; }
.summary div { display: grid; grid-template-columns: minmax(0, 9em) minmax(0, 1fr); gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--rule); }
.summary div:last-child { border-bottom: 0; }
.summary dt { font-weight: 600; }
.summary dd { margin: 0; }
@media (max-width: 600px) { .summary div { grid-template-columns: minmax(0, 1fr); gap: 2px; } }
.item { border: 1px solid var(--rule); border-left: 4px solid var(--rule); border-radius: 6px; padding: 14px 16px 6px; margin-bottom: 14px; }
.item.pass { border-left-color: var(--pass); }
.item.fail { border-left-color: var(--fail); }
.item.owner { border-left-color: var(--owner); }
.st { font-weight: 700; margin-bottom: 4px; }
.item.pass .st { color: var(--pass); }
.item.fail .st { color: var(--fail); }
.item.owner .st { color: var(--owner); }
.kind { font-weight: 400; color: var(--muted); font-size: 14px; margin-left: 6px; }
.id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 15px; color: var(--muted); margin-right: 4px; }
.evidence { list-style: none; padding: 0; margin: 10px 0 8px; }
.ev { border-top: 1px dashed var(--rule); padding-top: 8px; margin: 0 0 8px; }
.src { font-size: 14px; color: var(--muted); }
.tag { display: inline-block; font-size: 13px; font-weight: 600; background: var(--panel); border: 1px solid var(--rule); border-radius: 4px; padding: 0 6px; margin-right: 4px; }
.chapter { white-space: nowrap; font-weight: 600; }
figure { margin: 4px 0 8px; }
figure img { border: 1px solid var(--rule); border-radius: 6px; }
figcaption { font-size: 14px; color: var(--muted); margin-top: 4px; }
.owner-note { background: var(--owner-bg); border-radius: 6px; padding: 8px 12px; }
.video { margin-bottom: 20px; }
.chapters { list-style: none; padding: 0; }
.chapters li { padding: 4px 0; border-bottom: 1px solid var(--rule); }
.how { padding-left: 1.4em; }
.how li { margin-bottom: 18px; }
.how .cap { font-weight: 600; }
.how img { border: 1px solid var(--rule); border-radius: 6px; background: #fff; margin: 6px 0; }
details > summary { cursor: pointer; list-style: none; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
details > summary::-webkit-details-marker { display: none; }
details > summary h2 { display: inline; margin: 0; }
details > summary h2::before { content: "▸ "; color: var(--muted); }
details[open] > summary h2::before { content: "▾ "; }
details[open] > summary { margin-bottom: 14px; }
.sum { color: var(--muted); }
.bucket { margin-bottom: 14px; }
.bucket.failed-on-base h3 { color: var(--pass); }
.bucket.passed-on-base h3 { color: var(--warn); }
.count { font-weight: 400; color: var(--muted); }
.decisions li { margin-bottom: 12px; }
.risks { list-style: none; padding: 0; }
.risks li { border-bottom: 1px solid var(--rule); padding-bottom: 8px; margin-bottom: 10px; }
.conf { font-size: 14px; }
.dots { letter-spacing: 2px; color: var(--accent); white-space: nowrap; }
.row { margin-bottom: 6px; }
.row.broke.some strong { color: var(--fail); }
.row.not-compared.some > p strong { color: var(--warn); }
.setaside { margin-top: 10px; }
.foot { color: var(--muted); font-size: 14px; }
`;
