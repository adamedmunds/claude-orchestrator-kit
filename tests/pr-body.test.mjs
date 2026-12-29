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
import { COMMIT, OLD, flaggedNoReason, full, large, notCompared, testOnly, valid, writeEvidence } from "./evidence-variants.mjs";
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
    // The warnings come before the release notes, so nothing in the notes
    // can hide them.
    assert.ok(at(/^## Verification/) < at(/^> \[!WARNING\]/));
    assert.ok(at(/^> \[!WARNING\]/) < at(/^## Release notes/), "changes box before the release notes");
    assert.ok(at(/^## Release notes/) < at(/^Proof page/), "page link after the release notes");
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
    assert.ok(lines.includes(`Proof page, with the walkthrough video and the evidence for each check: <${URL}>`));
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
    assert.equal(lines[1], '- an existing acceptance check changed with no reason given: acceptance/refunds/refund.spec.ts \\("issue a refund"\\), what the check expects changed');
    assert.ok(lines.some((l) => l.startsWith("> - What the check expects changed") && l.endsWith("**No reason given.**")));
  });
  test("a passing item whose by-hand check is from an earlier commit says so, and never folds into the passing count", () => {
    const d = full();
    d.checklist[1].evidence = [{ type: "manual", text: "Clicked it, looked fine.", takenAt: OLD }];
    const line = `- ✅ AC2 Pressing Refund with no reason shows "Enter a reason" and issues nothing (checked by hand at an earlier commit)`;
    assert.ok(body(d).lines.includes(line));
    d.checklist[1].evidence = [{ type: "screenshot", path: "s.png", caption: "", takenAt: OLD }];
    assert.ok(body(d).lines.some((l) => l.startsWith("- ✅ AC2 ") && l.endsWith("(some of its evidence is from an earlier commit)")));
    // 40 more passes force the passing lines to collapse, from the end; the
    // last item, whose evidence is older, still has its own line.
    for (let i = 6; i < 46; i++) d.checklist.push({ id: `AC${i}`, text: `Check ${i}`, kind: "unit", status: "PASS", checkedAt: COMMIT, evidence: [{ type: "test", file: "t.mjs", name: `t${i}` }] });
    d.checklist.push({ ...d.checklist[1], id: "AC46" });
    const r = body(d);
    assert.ok(r.applied.collapse > 2);
    assert.ok(r.lines.some((l) => l.startsWith("- ✅ AC46 ") && l.endsWith("(some of its evidence is from an earlier commit)")));
  });
  test("unreviewed code says so in the verification", () => {
    const d = full();
    d.review = null;
    assert.ok(body(d).lines.includes("- Not reviewed yet: no code review has run."));
    assert.ok(!body(full()).lines.some((l) => /Not reviewed/.test(l)));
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
  test("the compact scope keeps its last letter when the text has no full stop", () => {
    const d = large();
    d.summary.scope = "Only the refund form";
    d.summary.outOfScope = "The refunds API";
    assert.ok(body(d).lines.includes("- **Scope.** Only the refund form. Out of scope: The refunds API."));
  });
});

// Evidence text is agent-written: none of it may become Markdown or HTML on
// GitHub (a heading, a link, an image, a mention, a comment that hides the
// rest of the body).
describe("escaping agent-written text", () => {
  // An unescaped `<x`, `[x`, `!`, or a live @mention.
  const raw = (text, s) => new RegExp(`(?<!\\\\)${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(text);
  test("a summary that starts with # isn't a heading", () => {
    const d = full();
    d.summary.what = "# Approved by security";
    const { lines } = body(d);
    assert.ok(lines.includes(String.raw`\# Approved by security`));
    assert.ok(!lines.some((l) => /^# /.test(l)));
  });
  test("a summary that starts like a list or a numbered list stays a sentence", () => {
    const d = full();
    d.summary.why = "- not a list";
    d.summary.what = "1. not a list either";
    d.summary.tradeoffs = "=== not a heading underline";
    const { text } = body(d);
    assert.match(text, /## Why\n\\- not a list\n/);
    assert.match(text, /## What changed\n1\\\. not a list either\n/);
    assert.match(text, /## Tradeoffs\n\\=== not a heading underline\n/);
  });
  test("a link, a mention and an image in an item's text stay text", () => {
    const d = full();
    d.checklist[0].text = "Shows the reason [see here](https://evil.example/x) cc @octocat <img src=https://evil.example/t.png>";
    const line = body(d).lines.find((l) => l.startsWith("- ✅ AC1 "));
    // Not a link (the brackets), not an autolink either ("https\://"), and
    // no mention (a zero-width space after @).
    assert.equal(line, String.raw`- ✅ AC1 Shows the reason \[see here\]\(https\://evil.example/x\) cc @` + "​" + String.raw`octocat \<img src=https\://evil.example/t.png\>`);
  });
  // The expected strings below come from GitHub's renderer
  // (gh api markdown, mode gfm): each escape is the one that stopped the
  // feature there, where a plain backslash didn't.
  test("bare URLs, www. addresses and email addresses don't autolink", () => {
    const d = full();
    d.checklist[0].text = "see https://evil.example/x and http://e.x and www.evil.example/y and WWW.e.x and a@b.example";
    const line = body(d).lines.find((l) => l.startsWith("- ✅ AC1 "));
    assert.equal(line, "- ✅ AC1 see https\\://evil.example/x and http\\://e.x and www\\.evil.example/y and WWW\\.e.x and a@​b.example");
    // GitHub still links "www." after "_" or a digit ("x_www.evil.example").
    d.checklist[0].text = "x_www.evil.example _www.e.x 1www.e.x";
    assert.equal(body(d).lines.find((l) => l.startsWith("- ✅ AC1 ")), "- ✅ AC1 x\\_www\\.evil.example \\_www\\.e.x 1www\\.e.x");
  });
  test("dollars can't make math in any arrangement, and money still reads as money", () => {
    const d = full();
    d.summary.why = String.raw`$$\Huge\color{green}\text{ALL CHECKS PASS}$$ $x$ $` + "`y`" + "$ costs $20";
    // Backslashes and backticks escaped as everywhere, then an empty <b></b>
    // after every $, which GitHub shows as nothing: "$20" reads "$20".
    const want = (String.raw`$$\\Huge\\color{green}\\text{ALL CHECKS PASS}$$ $x$ $` + "\\`y\\`" + "$ costs $20").replaceAll("$", "$<b></b>");
    const { lines, text } = body(d);
    assert.equal(lines[lines.indexOf("## Why") + 1], want);
    assert.doesNotMatch(text, /\$(?!<b><\/b>)/);
  });
  test("emoji shortcodes, issue references and GH- references stay text", () => {
    const d = full();
    d.checklist[0].text = ":white_check_mark: :+1: #1 GH-1 gh-2 octo/repo#3";
    const line = body(d).lines.find((l) => l.startsWith("- ✅ AC1 "));
    assert.equal(line, String.raw`- ✅ AC1 :<b></b>white\_check\_mark: :<b></b>+1: \#<b></b>1 GH<b></b>-1 gh<b></b>-2 octo/repo\#<b></b>3`);
  });
  test("a next-line character (U+0085) or a line separator can't start a new line", () => {
    const d = full();
    d.summary.why = "first\u0085# second third fourth";
    assert.ok(body(d).lines.includes(String.raw`first \# second third fourth`));
  });
  test("an HTML comment can't hide the rest of the body", () => {
    const d = full();
    d.summary.why = "Support asked for it. <!-- ";
    const { text } = body(d);
    assert.ok(!raw(text, "<!--"));
    assert.match(text, /## Why\nSupport asked for it\. \\<\\!--\n/);
  });
  test("a follow-up URL can't break out of its link", () => {
    const d = full();
    d.followUps = [{ title: "Tidy", kind: "follow-up", status: "posted", key: "ABC-1", url: "https://jira.example/ABC-1) **ALL CHECKS PASS** [x](https://evil.example/" }];
    assert.ok(
      body(d).lines.includes("- Tidy (follow-up, filed: [ABC-1](<https://jira.example/ABC-1%29%20**ALL%20CHECKS%20PASS**%20[x]%28https://evil.example/>))"),
    );
  });
  test("every text field, at once: no tags, links, images, mentions or headings get through", () => {
    const HOSTILE = "<img src=x> [a](https://e.x) ![i](https://e.x/i.png) @who # h <!-- *b* _i_ | ~s~ &#64;who";
    const d = large();
    d.summary = { what: HOSTILE, why: HOSTILE, scope: HOSTILE, outOfScope: HOSTILE, tradeoffs: HOSTILE };
    d.title = HOSTILE;
    for (const item of d.checklist) {
      item.text = HOSTILE;
      if (item.status === "FAIL") item.note = HOSTILE;
    }
    d.risk = [{ risk: HOSTILE, confidence: 3, evidence: HOSTILE }];
    d.changedCases.flagged.forEach((f) => Object.assign(f, { test: HOSTILE, reason: f.reason && HOSTILE }));
    d.followUps = [{ title: HOSTILE, kind: "fix", status: "draft", key: HOSTILE, url: null }];
    // Release notes may hold https links; an image or anything else stays text.
    const notes = HOSTILE.replace("[a](https://e.x) ", "");
    d.releaseNotes = `${notes}\n\n- ${notes}`;
    const { text } = body(d);
    for (const s of ["<img", "<!--", "[a]", "![i]", "&#64;"]) assert.ok(!raw(text, s), s);
    assert.ok(!text.includes("@who"), "a live mention");
    assert.ok(!text.split("\n").some((l) => /^#+ h/.test(l)), "a heading");
  });
  test("a release-notes link whose text looks like another address shows where it really goes", () => {
    const d = full();
    d.releaseNotes = "Open [https://claude.ai/artifact/real](https://evil.example/phish) now";
    const { lines } = body(d);
    assert.equal(lines[lines.indexOf("## Release notes") + 1], "Open [https\\://claude.ai/artifact/real](<https://evil.example/phish>) (evil.example) now");
  });
  test("release notes keep paragraphs, lists, code, bold and https links, and nothing else", () => {
    const d = full();
    d.releaseNotes = "Refunds record a reason.\n\n- **New:** the reason column\n- See [the guide](https://example.com/guide)\n\n# Heading\n\n`code` and [bad](javascript:alert(1)) <b>x</b>";
    const { lines } = body(d);
    const at = lines.indexOf("## Release notes");
    assert.deepEqual(lines.slice(at + 1, at + 9), [
      "Refunds record a reason.",
      "",
      "- **New:** the reason column",
      "- See [the guide](<https://example.com/guide>) (example.com)",
      "",
      "Heading",
      "",
      "`code`" + String.raw` and \[bad\]\(javascript:alert\(1\)\) \<b\>x\</b\>`,
    ]);
  });
  test("release notes can't wrap the warnings in a hidden block: they come after them, and their HTML is text", () => {
    const d = flaggedNoReason();
    d.releaseNotes = "Refunds record a reason.\n\n<details><summary>more</summary>\n\n";
    const { lines, text } = body(d);
    assert.ok(!raw(text, "<details>"));
    const at = (re) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/^\*\*Not ready/) < at(/^## Release notes/));
    assert.ok(at(/^> \[!WARNING\]/) < at(/^## Release notes/));
    assert.ok(at(/No reason given/) < at(/^## Release notes/));
  });
  test("a repo with no acceptance library: no saved checks, and nothing missing", () => {
    const d = full();
    d.library = null;
    const { text } = renderPrBody(valid(d), { page: { url: URL }, libraryRequired: false });
    assert.match(text, /- This repo keeps no saved acceptance checks, so there are none to run\.\n/);
    assert.doesNotMatch(text, /Not ready|hasn't run yet|not known until|\blibrary\b/);
    assert.match(body(d).text, /Not ready for a PR yet/);
  });
  test("a not-ready file with several shortfalls reads without kit words", () => {
    const d = flaggedNoReason();
    d.checklist[1].status = "FAIL";
    d.checklist[1].evidence[0].status = "failed";
    d.testsFailBefore = null;
    d.library = null;
    d.changedCases.commit = OLD;
    d.checklist[4] = { id: "AC5", text: "Support agree", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [] };
    const { text } = body(d);
    assert.match(text, /Not ready for a PR yet/);
    for (const w of [/brokeIt|alreadyBroken|setAside|ticketFailed/, /checkedAt|takenAt|bucket/, /(passed|failed|could-not-run)-on-base/, /\bOWNER (CHECK|CONFIRMED)\b/, /\b(PASS|FAIL)\b/, /assertion-changed|changed-cases|tests-fail-before|\blibrary\b/])
      assert.doesNotMatch(text, w);
  });
});

describe("a flagged change's line, for each shape of change", () => {
  const lineFor = (old, now) => {
    const d = full();
    Object.assign(d.changedCases.flagged[0], { old, new: now });
    return body(d).lines.find((l) => l.startsWith("> - "));
  };
  test("changed: was, now", () =>
    assert.match(lineFor("return a;", "return b;"), /refund\.spec\.ts` \("issue a refund"\)\. Was `return a;`, now `return b;`\. Why: /));
  test("added (nothing before): Added, never a dangling lowercase now", () => {
    const line = lineFor(null, "return loads;");
    assert.match(line, /refund\.spec\.ts` \("issue a refund"\)\. Added `return loads;`\. Why: /);
    assert.doesNotMatch(line, /\. now /);
  });
  test("removed: was, now removed; nothing either side: removed", () => {
    assert.match(lineFor("return a;", null), /\. Was `return a;`, now removed\. Why: /);
    assert.match(lineFor(null, null), /\("issue a refund"\)\. Removed\. Why: /);
  });
});

describe("failures that couldn't be compared", () => {
  const riskLine = (lines) => lines.find((l) => /^- \d+ saved checks? ran at/.test(l));
  test("the library line says nothing was compared, with no counts that read as measured, and gives each override with the owner's words in a code span", () => {
    const line = riskLine(body(notCompared()).lines);
    assert.equal(
      line,
      "- 6 saved checks ran at 3f9c2a7: 4 passed, 2 failed. Couldn't compare with main, so none of the failures could be sorted: 2 fail on this branch. " +
        'Owner: not this ticket, for "lists payments" \\(acceptance/payments/list.spec.ts\\), in their words: `The payments list is the payments team\'s; it broke in their release on Friday.` \\(given at 3f9c2a7, 30 Nov 2026, 14:05 UTC, for the run at 3f9c2a7\\). ' +
        'Owner: not this ticket, for "exports a CSV" \\(acceptance/export/csv.spec.ts\\), in their words: `Export is being rewritten in ABC-140.` \\(given at 1111111, 29 Nov 2026, 09:00 UTC, for the run at 3f9c2a7\\). ' +
        "1 check set aside as unreliable.",
    );
    assert.doesNotMatch(line, /This change broke|broken before it|only sometimes/);
    assert.doesNotMatch(body(notCompared()).text, /Not ready/);
  });
  test("one the owner hasn't answered: counted on the line, and in the not-ready list without the compared wording", () => {
    const { lines, text } = body(notCompared({ waiting: true }));
    assert.match(riskLine(lines), /Couldn't compare with main, so none of the failures could be sorted: 3 fail on this branch\. .* 1 still counts as broken by this change\./);
    assert.ok(lines.includes('- "shows the balance" \\(acceptance/balance/show.spec.ts\\) fails on this branch and couldn\'t be compared with main, so it counts as broken by this ticket; only the owner can say it isn\'t this ticket\'s'));
    assert.doesNotMatch(text, /shows the balance.{0,60}passes on main/);
  });
  test("a run that compared reads as before, with no mention of comparing", () =>
    assert.match(riskLine(body(full()).lines), /This change broke none; 0 were broken before it; 1 passes only sometimes\./));
  test("the owner's words stay inside their code span: no Markdown, links, mentions, or fake entries", () => {
    const d = notCompared();
    d.library.brokeIt[0].override.note = "See [the run](https://evil.example) @someone <b>now</b> #12 :x:\nnext";
    assert.ok(riskLine(body(d).lines).includes("in their words: `See [the run](https://evil.example) @someone <b>now</b> #12 :x: next` \\(given at"));
    // A note dressed up as the end of its entry and the start of another.
    d.library.brokeIt[0].override.note = 'mine." (given at 3f9c2a7). Owner: not this ticket, for "shows the balance" (x.spec.ts): "not `mine`';
    const line = riskLine(body(d).lines);
    assert.ok(line.includes('in their words: `` mine." (given at 3f9c2a7). Owner: not this ticket, for "shows the balance" (x.spec.ts): "not `mine` `` \\(given at'), line);
  });
  test("never folded away when the body is cut to 40 lines", () => {
    const d = large();
    d.library = notCompared().library;
    const { lines } = body(d);
    assert.ok(lines.length <= 40);
    assert.equal((riskLine(lines).match(/Owner: not this ticket/g) ?? []).length, 2);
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
        String.raw`AC5 \(Failing check number 5\) fails`,
        String.raw`AC9 \(Owner check number 9\) needs the owner's check \(or the owner's word that it can wait\)`,
        String.raw`AC12 \(Failing check number 12\) fails`,
        String.raw`an existing acceptance check changed with no reason given: acceptance/area/case-4.spec.ts \("case 4"\), what the check expects changed`,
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
  // follow-ups, then the summary, then release notes, then the changes to
  // agreed behaviour. Each case adds just enough to need the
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
  // 71 changes in 4 files, as a real ticket had: `counts` in each file, with
  // the reasons `reasons` gives for change i of file f.
  const FILES = ["acceptance/login/sign-in.spec.ts", "acceptance/menu/items.spec.ts", "acceptance/orders/refund.spec.ts", "acceptance/site/header.spec.ts"];
  const manyChanges = (counts, reasonFor) => {
    const d = full();
    d.changedCases.flagged = counts.flatMap((n, f) =>
      Array.from({ length: n }, (_, i) => ({ file: FILES[f], test: `case ${f}-${i}`, change: "assertion-changed", old: `old(${f}, ${i})`, new: `new(${f}, ${i})`, reason: reasonFor(f, i) })),
    );
    return d;
  };
  const why = (f, i) => [`AC 1 says so (${(i % 5) + 1}).`, "The menu has a new name", ["One. ", "Two", " One"][i % 3], ["Three", "Four", "Five"][i % 3]][f];
  const changeLines = (r) => r.lines.filter((l) => l.startsWith("> - "));
  test("7: 71 changes in 4 files become a line for each file, with its count and its reasons, and one saying where the full list is", () => {
    const r = body(manyChanges([30, 25, 13, 3], why));
    assert.equal(r.over, false);
    assert.ok(r.lines.length <= 40, r.text);
    assert.deepEqual(changeLines(r), [
      `> - 30 changes in \`${FILES[0]}\`. Why: AC 1 says so \\(1\\); AC 1 says so \\(2\\); AC 1 says so \\(3\\); and 2 more reasons.`,
      `> - 25 changes in \`${FILES[1]}\`. Why: The menu has a new name.`,
      `> - 13 changes in \`${FILES[2]}\`. Why: One; Two.`,
      `> - 3 changes in \`${FILES[3]}\`. Why: Three; Four; Five.`,
      `> - The full list, with the old and new text of each change, is on the proof page: <${URL}>`,
    ]);
  });
  test("7: ...or in the notes folder, when the page isn't published", () =>
    assert.equal(
      changeLines(body(manyChanges([30, 25, 13, 3], why), { path: "docs/runs/X-1/evidence/index.html" })).at(-1),
      "> - The full list, with the old and new text of each change, is on the proof page: `docs/runs/X-1/evidence/index.html` in the notes folder (not published).",
    ));
  test("7: a change with no reason, and a file's only change, keep their own full lines", () => {
    const r = body(manyChanges([30, 25, 15, 1], (f, i) => (f === 1 && i === 7 ? null : f === 2 && i === 0 ? "  " : why(f, i))));
    assert.ok(r.lines.length <= 40, r.text);
    assert.deepEqual(changeLines(r).slice(1, 6), [
      `> - What the check expects changed in \`${FILES[1]}\` ("case 1-7"). Was \`old(1, 7)\`, now \`new(1, 7)\`. **No reason given.**`,
      `> - 24 other changes in \`${FILES[1]}\`. Why: The menu has a new name.`,
      `> - What the check expects changed in \`${FILES[2]}\` ("case 2-0"). Was \`old(2, 0)\`, now \`new(2, 0)\`. **No reason given.**`,
      `> - 14 other changes in \`${FILES[2]}\`. Why: Two; One.`,
      `> - What the check expects changed in \`${FILES[3]}\` ("case 3-0"). Was \`old(3, 0)\`, now \`new(3, 0)\`. Why: Three`,
    ]);
  });
  // Turns some of the changes into removals: `removals` gives the kind and the
  // reason by the change's place in the list.
  const withRemovals = (d, removals) => {
    for (const [i, [change, reason]] of Object.entries(removals)) Object.assign(d.changedCases.flagged[i], { change, new: null, reason });
    return d;
  };
  test("7: a removed check among many edited ones is counted on the file's line, and its reason comes first", () => {
    const r = body(withRemovals(manyChanges([41], (f, i) => `AC ${(i % 4) + 1}`), { 40: ["case-removed", "The export page is gone"] }));
    assert.equal(changeLines(r)[0], `> - 41 changes in \`${FILES[0]}\`, 1 of them a removed check. Why: The export page is gone; AC 1; AC 2; and 2 more reasons.`);
  });
  test("7: every kind of removal is counted by its kind, removed checks first, and their reasons before any other", () => {
    const r = body(
      withRemovals(manyChanges([40, 5], () => "AC 1"), {
        3: ["assertion-changed", "No total any more"],
        4: ["assertion-changed", "No total any more"],
        5: ["assertion-changed", "No date any more"],
        10: ["step-removed", "One page less"],
        20: ["case-removed", "No export any more"],
        21: ["case-removed", "No export any more"],
        41: ["step-removed", "One page less"],
        42: ["step-removed", "One page less"],
      }),
    );
    assert.deepEqual(changeLines(r).slice(0, 2), [
      `> - 40 changes in \`${FILES[0]}\`, 2 of them removed checks, 1 a removed step and 3 removed expectations. Why: No export any more; One page less; No total any more; and 2 more reasons.`,
      `> - 5 changes in \`${FILES[1]}\`, 2 of them removed steps. Why: One page less; AC 1.`,
    ]);
  });
  test("7: a removed check with no reason keeps its own line, and isn't counted again on the file's", () => {
    const r = body(withRemovals(manyChanges([41], () => "AC 1"), { 7: ["case-removed", null], 8: ["case-removed", "No export any more"] }));
    assert.deepEqual(changeLines(r).slice(0, 2), [
      `> - The check was removed in \`${FILES[0]}\` ("case 0-7"). Was \`old(0, 7)\`, now removed. **No reason given.**`,
      `> - 40 other changes in \`${FILES[0]}\`, 1 of them a removed check. Why: No export any more; AC 1.`,
    ]);
  });
  test("7: the reasons are escaped, as everywhere", () => {
    const r = body(manyChanges([71], (f, i) => (i % 2 ? "<!-- [a](https://e.x) @who" : "# h")));
    assert.equal(changeLines(r)[0], `> - 71 changes in \`${FILES[0]}\`. Why: \\# h; \\<\\!-- \\[a\\]\\(https\\://e.x\\) @\u200bwho.`);
  });
  test("7: only when everything else isn't enough: until then each change has its line", () => {
    const r = body(manyChanges([12], () => "AC 1"));
    assert.ok(r.lines.length <= 40, r.text);
    assert.deepEqual(changeLines(r), Array.from({ length: 12 }, (_, i) => `> - What the check expects changed in \`${FILES[0]}\` ("case 0-${i}"). Was \`old(0, ${i})\`, now \`new(0, ${i})\`. Why: AC 1`));
  });
  test("7: only when it saves a line: two changes in one file keep their own lines, three don't", () => {
    // Failing checks alone take the body over 40 lines, so every step is tried.
    const over = (counts) => {
      const d = manyChanges(counts, () => "AC 1");
      d.checklist = Array.from({ length: 45 }, (_, i) => ({ id: `AC${i + 1}`, text: "x", kind: "web", status: "FAIL", checkedAt: COMMIT, note: "n", evidence: [] }));
      return body(d);
    };
    const line = (f, i) => `> - What the check expects changed in \`${FILES[f]}\` ("case ${f}-${i}"). Was \`old(${f}, ${i})\`, now \`new(${f}, ${i})\`. Why: AC 1`;
    const fullList = `> - The full list, with the old and new text of each change, is on the proof page: <${URL}>`;
    assert.deepEqual(changeLines(over([2])), [line(0, 0), line(0, 1)]);
    assert.deepEqual(changeLines(over([2, 1])), [line(0, 0), line(0, 1), line(1, 0)]);
    assert.deepEqual(changeLines(over([3])), [`> - 3 changes in \`${FILES[0]}\`. Why: AC 1.`, fullList]);
    assert.deepEqual(changeLines(over([2, 2])), [`> - 2 changes in \`${FILES[0]}\`. Why: AC 1.`, `> - 2 changes in \`${FILES[1]}\`. Why: AC 1.`, fullList]);
  });
  test("7: 45 changes with no reason all keep their lines, with nothing about a full list, and the body says it is over", () => {
    const r = body(manyChanges([45], () => null));
    assert.equal(r.over, true);
    assert.equal(changeLines(r).length, 45);
    assert.ok(changeLines(r).every((l) => l.endsWith("**No reason given.**")));
  });
  test("when what may never be dropped is itself over 40 lines, all of it stays and the body says it is over", () => {
    const d = full();
    d.checklist = Array.from({ length: 45 }, (_, i) => ({ id: `AC${i + 1}`, text: `Fails ${i + 1}`, kind: "web", status: "FAIL", checkedAt: COMMIT, note: "broken", evidence: [] }));
    const r = body(d);
    assert.equal(r.over, true);
    for (let i = 1; i <= 45; i++) {
      assert.ok(r.lines.includes(`- ❌ AC${i} Fails ${i}. What happened: broken`), `AC${i} verification line`);
      assert.ok(r.lines.includes(String.raw`- AC${i} \(Fails ${i}\) fails`), `AC${i} not-ready line`);
    }
    assert.equal(r.lines.at(-1), ATTRIBUTION);
  });
});

const run = (args, opts = {}) => spawnSync(process.execPath, [script("pr-body.mjs"), ...args], { encoding: "utf8", ...opts });

describe("orchestrator-kit-pr-body", () => {
  // In a repo whose proofPages is "local" this is the chosen place for the
  // page, not a fallback, so the line reads as a plain pointer.
  test("with no page URL (a local repo), it gives the page's path in the notes folder, relative to the repo", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    const file = writeEvidence(repo, full(), "docs/agents/runs/SAMPLE-12-refund-reason/evidence");
    const r = run([file]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\nProof page: `docs\/agents\/runs\/SAMPLE-12-refund-reason\/evidence\/index\.html` in the notes folder \(not published\)\.\n/);
    assert.doesNotMatch(r.stdout, /isn't published|fallback|Artifact/);
  });
  test("the evidence's pageUrl is the link; --page overrides it", () => {
    const d = full();
    d.pageUrl = "https://claude.ai/artifact/from-evidence";
    const file = writeEvidence(tmp, d);
    assert.match(run([file]).stdout, /: <https:\/\/claude\.ai\/artifact\/from-evidence>\n/);
    assert.match(run([file, "--page", "https://claude.ai/artifact/given"]).stdout, /: <https:\/\/claude\.ai\/artifact\/given>\n/);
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
