// node --test tests/
// The PR body (scripts/pr-body-md.mjs and the pr-body command): its
// sections, the 40-line limit and the order it shortens in, what it never
// drops, the exact last line, and where it says the proof page is.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { ATTRIBUTION, inlineCode, renderPrBody } from "../plugins/orchestrator-kit/scripts/pr-body-md.mjs";
import { COMMIT, OLD, flaggedNoReason, full, large, testOnly, valid, writeEvidence } from "./evidence-variants.mjs";
import { git, script, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-pr-body-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

const URL = "https://claude.ai/artifact/abc";
const body = (data, page = { url: URL }) => renderPrBody(valid(data), { page });
const headings = (lines) => lines.filter((l) => /^## /.test(l)).map((l) => l.slice(3));

describe("sections", () => {
  const { lines, text } = body(full());
  test("in the design's order, the last line exactly the attribution", () => {
    assert.deepEqual(headings(lines), ["Why", "What changed", "Scope", "Tradeoffs", "Risk", "Verification", "Release notes", "Follow-ups"]);
    assert.equal(lines.at(-1), ATTRIBUTION);
    assert.ok(text.endsWith(`${ATTRIBUTION}\n`));
    const at = (re) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/^## Release notes/) < at(/^> \[!WARNING\]/), "changes box after the release notes");
    assert.ok(at(/^> \[!WARNING\]/) < at(/^Proof page/), "page link after the changes box");
    assert.ok(at(/^Proof page/) < at(/^## Follow-ups/));
  });
  test("a small ticket fits without shortening: every item has its line, with its status", () => {
    assert.ok(lines.length <= 40);
    for (const id of ["AC1", "AC2", "AC3", "AC4"]) assert.ok(lines.some((l) => l.startsWith(`- ✅ ${id} `)), id);
    assert.ok(lines.includes(`- ✅ AC5 Support agree the wording "Enter a reason" (confirmed by the owner at aa11bb2; later commits since)`));
    assert.ok(!lines.some((l) => /more checks? pass/.test(l)));
  });
  test("readable without the page: why, what, scope, risk with confidence, release notes, the change and its reason", () => {
    assert.match(text, /## Why\nSupport staff couldn't tell why a refund was made/);
    assert.match(text, /Out of scope: Editing the reason of a refund already issued\./);
    assert.match(text, /- Old refunds have no reason; the list shows them without one \(confidence 4 of 5: ran it\)/);
    assert.match(text, /- 6 saved checks ran at 3f9c2a7: 5 passed, 1 failed\. This change broke none; 0 were broken before it; 1 passes only sometimes\. 1 check set aside as unreliable\./);
    assert.match(text, /## Release notes\nRefunds now record a reason/);
    assert.match(text, /> - What the check expects changed in `acceptance\/refunds\/refund\.spec\.ts` \("issue a refund"\)\. Was `.*'12\.50'\);`, now `.*'12\.50 - Test reason'\);`\. Why: AC 1 adds the reason/);
    assert.match(text, /- New and changed tests: 2 fail without the change, so they prove it; 1 passes without it, so it doesn't prove it\./);
    assert.ok(lines.includes(`Proof page, with the walkthrough video and the evidence for each check: ${URL}`));
  });
  test("ready evidence has no not-ready list", () => assert.doesNotMatch(text, /Not ready/));
});

describe("dropped and changed sections", () => {
  test("empty scope, tradeoffs, release notes, changes and follow-ups are dropped", () => {
    const { lines, text } = body(testOnly());
    assert.deepEqual(headings(lines), ["Why", "What changed", "Scope", "Risk", "Verification"]);
    assert.doesNotMatch(text, /Out of scope|\[!WARNING\]|Follow-ups|Release notes/);
    const d = testOnly();
    d.summary.scope = "";
    assert.ok(!headings(body(d).lines).includes("Scope"));
    d.summary.outOfScope = "Other currencies";
    assert.match(body(d).text, /## Scope\nOut of scope: Other currencies\n/);
  });
  test("statuses in words: ❌ with what happened, owner checks waiting or deferred, staleness", () => {
    const d = full();
    d.checklist[1].status = "FAIL";
    d.checklist[1].evidence[0].status = "failed";
    d.checklist[1].note = "No message showed";
    d.checklist[3].checkedAt = OLD;
    d.checklist.push({ id: "AC6", text: "Support sign off", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [] });
    d.checklist.push({ id: "AC7", text: "Finance sign off", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [], owner: { deferred: true, note: "Next week", deferredOn: "2026-11-30T10:00:00Z" } });
    const { lines } = body(d);
    assert.ok(lines.includes(`- ❌ AC2 Pressing Refund with no reason shows "Enter a reason" and issues nothing. What happened: No message showed`));
    assert.ok(lines.some((l) => l.startsWith("- ✅ AC4 ") && l.endsWith("(checked at 1111111, an earlier commit than 3f9c2a7)")));
    assert.ok(lines.includes("- Owner to check, not done yet: AC6 Support sign off"));
    assert.ok(lines.includes("- Owner to check later (they said it can wait): AC7 Finance sign off"));
  });
  test("a not-ready file says what's missing at the top, and a missing reason loudly", () => {
    const { lines } = body(flaggedNoReason());
    assert.equal(lines[0], "**Not ready for a PR yet.** What's missing:");
    assert.match(lines[1], /^- the change to acceptance\/refunds\/refund\.spec\.ts \("issue a refund"\) \(assertion-changed\) has no reason$/);
    assert.ok(lines.some((l) => l.startsWith("> - What the check expects changed") && l.endsWith("**No reason given.**")));
  });
  test("text with newlines stays on one line, so the count is honest", () => {
    const d = full();
    d.checklist[0].text = "line one\nline two\n\nline three";
    d.summary.why = "why\none";
    const { lines } = body(d);
    assert.ok(lines.includes("- ✅ AC1 line one line two line three"));
    assert.ok(lines.includes("why one"));
  });
  test("code spans survive backticks in the changed lines", () => {
    assert.equal(inlineCode("a ` b"), "``a ` b``");
    assert.equal(inlineCode("`x`"), "`` `x` ``");
  });
});

describe("the 40-line limit", () => {
  const big = large();
  const { lines, text, over, applied } = body(big);
  test("a large ticket (20 items, 10 risks, 5 flagged changes) fits in 40 lines, ending with the attribution", () => {
    assert.ok(lines.length <= 40, `${lines.length} lines:\n${text}`);
    assert.equal(over, false);
    assert.equal(lines.at(-1), ATTRIBUTION);
  });
  test("failing and owner items are never dropped", () => {
    for (const l of [
      "- ❌ AC5 Failing check number 5. What happened: Expected 5, saw nothing",
      "- ❌ AC12 Failing check number 12. What happened: Expected 12, saw nothing",
      "- Owner to check, not done yet: AC9 Owner check number 9",
      "- ✅ AC17 Owner-confirmed check number 17 (confirmed by the owner)",
    ])
      assert.ok(lines.includes(l), l);
  });
  test("every flagged change and every not-ready line stays", () => {
    assert.equal(lines.filter((l) => /^> - What the check expects changed in `acceptance\/area\/case-\d\.spec\.ts`/.test(l)).length, 5);
    assert.ok(lines.some((l) => l.includes("case-4.spec.ts") && l.endsWith("**No reason given.**")));
    const notReady = lines.slice(1, lines.findIndex((l) => l.startsWith("## ")));
    assert.deepEqual(
      notReady.filter((l) => l.startsWith("- ")).map((l) => l.slice(2)),
      [
        "AC5 (Failing check number 5) is FAIL",
        "AC9 (Owner check number 9) needs the owner's check (or the owner's word that it can wait)",
        "AC12 (Failing check number 12) is FAIL",
        'the change to acceptance/area/case-4.spec.ts ("case 4") (assertion-changed) has no reason',
      ],
    );
  });
  test("passing checks collapse into one line that counts them all", () => {
    const shown = lines.filter((l) => /^- ✅ AC\d+ Passing/.test(l)).length;
    const m = lines.map((l) => /^- ✅ (\d+) more checks pass \(see the proof page\)$/.exec(l)).find(Boolean);
    assert.ok(m, "no collapsed line");
    assert.equal(shown + Number(m[1]), 16);
  });
  test("only the 3 most confident risks stay, with a count of the rest", () => {
    const risks = lines.filter((l) => /^- Risk number/.test(l));
    assert.deepEqual(risks, [
      "- Risk number 4 (confidence 4 of 5: ran it)",
      "- Risk number 5 (confidence 5 of 5: reproduced in the app)",
      "- Risk number 10 (confidence 5 of 5: reproduced in the app)",
    ]);
    assert.ok(lines.includes("- 7 more risks with lower confidence, listed on the proof page."));
  });
  test("follow-ups become a count, and why, what, scope and tradeoffs a line each, when the rest isn't enough", () => {
    assert.equal(applied.followUpCount, true);
    assert.ok(lines.includes("Follow-ups: 4 tickets, listed on the proof page."));
    assert.equal(applied.compactSummary, true);
    const at = lines.indexOf("## Summary");
    assert.deepEqual(lines.slice(at + 1, at + 5), [
      "- **Why.** Support staff couldn't tell why a refund was made without asking the person who made it.",
      "- **What changed.** The refund form asks for a reason, and each issued refund shows it.",
      "- **Scope.** The refund form, the refunds API and the list of issued refunds. Out of scope: Editing the reason of a refund already issued.",
      "- **Tradeoffs.** The reason is free text, not a fixed list, until support agree the list.",
    ]);
  });

  // The order: blank lines first, then passing checks, then risks, then
  // follow-ups, then the summary, then release notes. Each case adds just enough to need the
  // next step, and the steps after it stay unused.
  const fill = (n) => {
    const d = full();
    for (let i = 6; i < 6 + n; i++) d.checklist.push({ id: `AC${i}`, text: `Check ${i}`, kind: "unit", status: "PASS", checkedAt: COMMIT, evidence: [{ type: "test", file: "t.mjs", name: `t${i}` }] });
    return d;
  };
  test("1: the blank lines go before anything is collapsed", () => {
    const r = body(fill(8)); // 13 items
    assert.equal(r.applied.tight, true);
    assert.equal(r.applied.collapse, undefined);
    assert.ok(r.lines.length <= 40);
    r.lines.forEach((l, i) => assert.ok(!(l.startsWith("## ") && r.lines[i - 1] === ""), `blank line before ${l}`));
    // a plain line after a list keeps its blank line, or Markdown joins them
    assert.equal(r.lines[r.lines.findIndex((l) => l.startsWith("Proof page")) - 1], "");
  });
  test("2: passing checks collapse before any risk is dropped", () => {
    const d = fill(25);
    d.risk = Array.from({ length: 6 }, (_, i) => ({ risk: `R${i}`, confidence: 3, evidence: "" }));
    const r = body(d);
    assert.ok(r.applied.collapse >= 2);
    assert.equal(r.applied.topRisks, undefined);
    assert.equal(r.lines.filter((l) => /^- R\d \(/.test(l)).length, 6);
  });
  test("3 and 4: risks are cut before follow-ups become a count, and follow-ups before the summary is folded", () => {
    const d = fill(25);
    d.risk = Array.from({ length: 20 }, (_, i) => ({ risk: `R${i}`, confidence: 3, evidence: "" }));
    const r = body(d);
    assert.equal(r.applied.topRisks, true);
    assert.equal(r.applied.followUpCount, undefined);
    assert.ok(r.lines.includes("## Follow-ups"));
    const d2 = fill(25);
    d2.risk = Array.from({ length: 20 }, (_, i) => ({ risk: `R${i}`, confidence: 3, evidence: "" }));
    d2.followUps = Array.from({ length: 14 }, (_, i) => ({ title: `F${i}`, kind: "follow-up", status: "draft", key: null, url: null }));
    const r2 = body(d2);
    assert.equal(r2.applied.followUpCount, true);
    assert.equal(r2.applied.compactSummary, undefined);
    assert.ok(r2.lines.includes("## Why"));
  });
  test("6: release notes point at the page only when everything else isn't enough", () => {
    const d = large();
    d.releaseNotes = Array.from({ length: 6 }, (_, i) => `- note ${i}`).join("\n");
    const r = body(d);
    assert.equal(r.applied.releaseOnPage, true);
    assert.ok(r.lines.includes("Release notes: on the proof page."));
    assert.ok(r.lines.length <= 40);
  });
  test("when what may never be dropped is itself over 40 lines, all of it stays and the body says it is over", () => {
    const d = full();
    d.checklist = Array.from({ length: 45 }, (_, i) => ({ id: `AC${i + 1}`, text: `Fails ${i + 1}`, kind: "web", status: "FAIL", checkedAt: COMMIT, note: "broken", evidence: [] }));
    const r = body(d);
    assert.equal(r.over, true);
    for (let i = 1; i <= 45; i++) {
      assert.ok(r.lines.includes(`- ❌ AC${i} Fails ${i}. What happened: broken`), `AC${i} verification line`);
      assert.ok(r.lines.includes(`- AC${i} (Fails ${i}) is FAIL`), `AC${i} not-ready line`);
    }
    assert.equal(r.lines.at(-1), ATTRIBUTION);
  });
});

const run = (args, opts = {}) => spawnSync(process.execPath, [script("pr-body.mjs"), ...args], { encoding: "utf8", ...opts });

describe("orchestrator-kit-pr-body", () => {
  test("with no page URL, it says the page is in the notes folder, at its path in the repo", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    const file = writeEvidence(repo, full(), "docs/agents/runs/SAMPLE-12-refund-reason/evidence");
    const r = run([file]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\nThe proof page isn't published\. It is in the notes folder at `docs\/agents\/runs\/SAMPLE-12-refund-reason\/evidence\/index\.html`\.\n/);
  });
  test("the evidence's pageUrl is the link; --page overrides it", () => {
    const d = full();
    d.pageUrl = "https://claude.ai/artifact/from-evidence";
    const file = writeEvidence(tmp, d);
    assert.match(run([file]).stdout, /: https:\/\/claude\.ai\/artifact\/from-evidence\n/);
    assert.match(run([file, "--page", "https://claude.ai/artifact/given"]).stdout, /: https:\/\/claude\.ai\/artifact\/given\n/);
  });
  test("--out writes the file for gh pr create --body-file", () => {
    const file = writeEvidence(tmp, full());
    const out = path.join(tmp, "body.md");
    const r = run([file, "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Wrote .*body\.md \(\d+ lines\)\.\n$/);
    assert.ok(fs.readFileSync(out, "utf8").endsWith(`${ATTRIBUTION}\n`));
    assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp")), []);
  });
  test("over 40 lines of what can't be dropped: a warning on stderr, the body still printed", () => {
    const d = full();
    d.checklist = Array.from({ length: 45 }, (_, i) => ({ id: `AC${i + 1}`, text: "x", kind: "unit", status: "FAIL", checkedAt: COMMIT, note: "n", evidence: [] }));
    const r = run([writeEvidence(tmp, d)]);
    assert.equal(r.status, 0);
    assert.match(r.stderr, /^warning: the PR body is \d+ lines, over 40\./);
    assert.ok(r.stdout.endsWith(`${ATTRIBUTION}\n`));
  });
  test("an invalid evidence file exits 1; usage errors exit 2; --help exits 0", () => {
    const d = full();
    delete d.summary;
    const bad = run([writeEvidence(tmp, d)]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /summary: is missing/);
    assert.equal(run([]).status, 2);
    assert.equal(run(["a.json", "--page"]).status, 2);
    assert.equal(run(["a.json", "--nope"]).status, 2);
    const help = run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: orchestrator-kit-pr-body /);
  });
});
