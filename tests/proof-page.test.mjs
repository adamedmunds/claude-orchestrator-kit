// node --test tests/
// The proof page (scripts/proof-page-html.mjs and the proof-page command):
// the generated HTML's section order, what it leaves out, escaping of
// agent-written text, staleness notes, the not-ready list, the set-aside
// count and the video chapter links; and the command's files, warnings and
// exit codes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { renderProofPage } from "../plugins/orchestrator-kit/scripts/proof-page-html.mjs";
import { COMMIT, OLD, flaggedNoReason, full, notCompared, testOnly, valid, writeEvidence } from "./evidence-variants.mjs";
import { git, script, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-proof-page-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

const render = (data, opts) => renderProofPage(valid(data), opts);
const ids = (html) => [...html.matchAll(/<(?:section|header) id="([^"]+)"/g)].map((m) => m[1]);
// What a reader sees: the text without tags, entities decoded.
const visible = (html) =>
  html
    .replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, "")
    .replace(/<\/?(?:a|code|strong|span|em)(?=[\s>])[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const sectionOf = (html, id) => {
  const m = new RegExp(`<(section|header) id="${id}"[\\s\\S]*?</\\1>`).exec(html);
  assert.ok(m, `no section ${id}`);
  return m[0];
};

describe("section order and dropped sections", () => {
  test("a passing ticket with every section shows them in the design's order", () =>
    assert.deepEqual(ids(render(full())), [
      "top",
      "changes",
      "summary",
      "release-notes",
      "checklist",
      "video",
      "how",
      "tests",
      "decisions",
      "review",
      "risk",
      "follow-ups",
    ]));
  test("the not-ready list comes straight after the header", () =>
    assert.deepEqual(ids(render(flaggedNoReason())).slice(0, 3), ["top", "not-ready", "changes"]));
  test("a test-only ticket drops what it doesn't have: changes, release notes, video, how it works, decisions, follow-ups", () =>
    assert.deepEqual(ids(render(testOnly())), ["top", "summary", "checklist", "tests", "review", "risk"]));
  test("empty summary parts are left out; the rest stay", () => {
    const s = visible(sectionOf(render(testOnly()), "summary"));
    for (const k of ["What changed", "Why", "Scope"]) assert.match(s, new RegExp(k));
    for (const k of ["Out of scope", "Tradeoffs"]) assert.doesNotMatch(s, new RegExp(k));
  });
  test("maintenance edits alone don't make a changes section; they are listed, folded, under the tests", () => {
    const d = full();
    d.changedCases.flagged = [];
    const html = render(d);
    assert.ok(!ids(html).includes("changes"));
    assert.match(visible(sectionOf(html, "tests")), /edited without changing what they check \(1\).*fills the new Reason field/);
  });
  test("the tests and review sections are folded", () => {
    const html = render(full());
    for (const id of ["tests", "review"]) assert.match(sectionOf(html, id), /<details>\s*<summary>/);
  });
});

describe("header", () => {
  test("ticket, title, ✅ n/n, the short commit, branch and base; the title tag is 2-4 words", () => {
    const html = render(full());
    const head = visible(sectionOf(html, "top"));
    assert.match(head, /SAMPLE-12 Refund reason on the refund form/);
    assert.match(head, /✅ 5\/5 checks pass/);
    assert.match(head, /Verified at commit 3f9c2a7 /);
    assert.match(head, /Branch sample-12-refund-reason Builds on main/);
    assert.match(html, /<title>SAMPLE-12 proof<\/title>/);
    assert.doesNotMatch(head, /Pull request/);
  });
  test("a PR number shows, linked when its GitHub URL is known", () => {
    const d = full();
    d.pr = 42;
    assert.match(visible(sectionOf(render(d), "top")), /Pull request #42/);
    assert.match(render(d, { prUrl: "https://github.com/acme/shop/pull/42" }), /<a href="https:\/\/github.com\/acme\/shop\/pull\/42">#42<\/a>/);
  });
  test("a failing item takes the ✅ away and says how many fail", () => {
    const d = full();
    d.checklist[1].status = "FAIL";
    d.checklist[1].evidence[0].status = "failed";
    const head = visible(sectionOf(render(d), "top"));
    assert.doesNotMatch(head, /✅/);
    assert.match(head, /4\/5 checks pass, ❌ 1 fails/);
  });
  test("a deferred owner check is ready for a PR but isn't all green", () => {
    const d = full();
    d.checklist[4] = { id: "AC5", text: "Support agree", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [], owner: { deferred: true, note: "Next week", deferredOn: "2026-11-30T10:00:00Z" } };
    const html = render(d);
    assert.ok(!ids(html).includes("not-ready"));
    const head = visible(sectionOf(html, "top"));
    assert.doesNotMatch(head, /✅/);
    assert.match(head, /4\/5 checks pass, 1 waits for the owner/);
  });
});

describe("not ready for a PR", () => {
  test("ready evidence has no not-ready list", () => assert.doesNotMatch(render(full()), /id="not-ready"/));
  test("a flagged change without a reason: the list says so, the header loses its ✅, and the change says the reason is missing", () => {
    const html = render(flaggedNoReason());
    assert.match(
      visible(sectionOf(html, "not-ready")),
      /an existing acceptance check changed with no reason given: acceptance\/refunds\/refund\.spec\.ts \("issue a refund"\), what the check expects changed/,
    );
    const head = visible(sectionOf(html, "top"));
    assert.doesNotMatch(head, /✅/);
    assert.match(head, /Not ready for a PR: 1 thing missing/);
    assert.match(visible(sectionOf(html, "changes")), /No reason given\. A pull request can't open until the reason for this change is written\./);
  });
  test("every shortfall is listed, not just the first", () => {
    const d = flaggedNoReason();
    d.checklist[3].status = "FAIL";
    d.library = null;
    const list = sectionOf(render(d), "not-ready");
    assert.equal(list.match(/<li>/g).length, 3);
    assert.match(visible(list), /AC4 .* fails/);
    assert.match(visible(list), /the full set of saved acceptance checks hasn't been run/);
  });
  test("the changes section shows old and new wording and the reason", () => {
    const s = visible(sectionOf(render(full()), "changes"));
    assert.match(s, /What the check expects changed in acceptance\/refunds\/refund\.spec\.ts, check "issue a refund"/);
    assert.match(s, /Before .*toContainText\('12\.50'\);/);
    assert.match(s, /Now .*toContainText\('12\.50 - Test reason'\);/);
    assert.match(s, /Why\. AC 1 adds the reason to each line of the list\./);
  });
  test("an added line (nothing before) says so, then shows the new line; a removed one says removed", () => {
    const d = full();
    Object.assign(d.changedCases.flagged[0], { old: null, new: "return loads;" });
    const s = visible(sectionOf(render(d), "changes"));
    assert.match(s, /Before Nothing: this was added\. Now return loads; Why\./);
    Object.assign(d.changedCases.flagged[0], { old: "return a;", new: null });
    assert.match(visible(sectionOf(render(d), "changes")), /Before return a; Now Removed\. Why\./);
  });
});

describe("staleness", () => {
  test("an owner confirmation at an earlier commit says so", () =>
    assert.match(visible(render(full())), /Confirmed at aa11bb2; later commits since\./));
  test("an item checked at another commit says so; one checked at the file's commit doesn't", () => {
    const d = full();
    d.checklist[3].checkedAt = OLD;
    const html = render(d);
    assert.match(visible(sectionOf(html, "checklist")), /AC4 .*Checked at 1111111, an earlier commit than 3f9c2a7\./);
    assert.equal(visible(html).match(/an earlier commit than/g).length, 1);
  });
  test("an entry that can't be re-run, taken at an earlier commit than its item was checked at, says so", () => {
    const d = full();
    d.checklist[0].evidence[1].takenAt = OLD;
    assert.match(visible(render(d)), /The list after the refund Taken at an earlier commit \(1111111\)/);
    assert.doesNotMatch(visible(render(full())), /Taken at an earlier commit/);
  });
  test("a pass resting on a by-hand check from an earlier commit takes the green ✅ off the header", () => {
    const d = full();
    d.checklist[1].evidence = [{ type: "manual", text: "Clicked it, looked fine.", takenAt: OLD }];
    const html = render(d);
    assert.ok(!ids(html).includes("not-ready"), "it is still ready for a PR");
    const head = sectionOf(html, "top");
    assert.match(head, /class="verdict wait"/);
    assert.equal(visible(head).match(/5\/5 checks pass\. Some evidence for AC2 is from an earlier commit\./)?.length, 1);
    assert.doesNotMatch(visible(head), /✅/);
  });
  test("unreviewed code takes the green ✅ off the header", () => {
    const d = full();
    d.review = null;
    const head = sectionOf(render(d), "top");
    assert.match(head, /class="verdict wait"/);
    assert.match(visible(head), /5\/5 checks pass\. The code hasn't been reviewed yet\./);
    assert.match(sectionOf(render(full()), "top"), /class="verdict ok">✅ 5\/5 checks pass</);
  });
  test("a library run at another commit says so", () => {
    const d = full();
    d.library.commit = OLD;
    assert.match(visible(sectionOf(render(d), "risk")), /These results are from commit 1111111, not 3f9c2a7\./);
    assert.doesNotMatch(visible(render(full())), /These results are from commit/);
  });
});

describe("risk", () => {
  test("each risk has its confidence in words", () => {
    const s = visible(sectionOf(render(full()), "risk"));
    assert.match(s, /Old refunds have no reason.* Confidence 4 of 5: ran it\./);
    assert.match(s, /Clients posting refunds .* Confidence 2 of 5: pointed at the code\./);
  });
  test("library results in plain words, with the set-aside count", () => {
    const s = visible(sectionOf(render(full()), "risk"));
    assert.match(s, /6 saved checks ran at 3f9c2a7: 5 passed, 1 failed\./);
    assert.match(s, /Passes on main, fails on this branch: this change broke it: 0/);
    assert.match(s, /Fails on main too: broken before this change: 0/);
    assert.match(s, /Passes only sometimes: set aside as unreliable: 1 "the page loads within a second"/);
    assert.match(s, /1 check set aside as unreliable\./);
  });
  test("failures that couldn't be compared have their own row, each override marked with the owner's words, commit and time", () => {
    const s = visible(sectionOf(render(notCompared()), "risk"));
    assert.match(
      s,
      /Fails on this branch, couldn't compare with main: counts as broken by this change unless the owner says it isn't: 2 "lists payments" acceptance\/payments\/list\.spec\.ts passed 0 of 3 on this branch Owner: not this ticket\. The payments list is the payments team's; it broke in their release on Friday\. \(given at 3f9c2a7, 30 Nov 2026, 14:05 UTC, for the run at 3f9c2a7\) "exports a CSV"/,
    );
    // Given for an earlier run: both commits, and nothing the build didn't check.
    assert.match(s, /Owner: not this ticket\. Export is being rewritten in ABC-140\. \(given at 1111111, 29 Nov 2026, 09:00 UTC, for the run at 3f9c2a7\)/);
    assert.doesNotMatch(s, /still fails/);
    assert.doesNotMatch(s, /lists payments.{0,80}on main/, "an un-compared case never reads as compared");
    // Nothing was compared: no rows with counts that read as measured.
    assert.doesNotMatch(s, /this change broke it|broken before this change|Passes only sometimes/);
    // No row for it when there's nothing in it.
    assert.doesNotMatch(visible(render(full())), /couldn't compare/);
  });
  test("overridden failures keep the green ✅ off the header, and say why; ready, so no not-ready list", () => {
    const html = render(notCompared());
    const head = sectionOf(html, "top");
    assert.match(head, /class="verdict wait"/);
    assert.match(visible(head), /2 saved checks fail on this branch and couldn't be compared with main; the owner said they aren't this change's\./);
    assert.ok(!ids(html).includes("not-ready"));
  });
  test("one the owner hasn't answered holds the PR back, named in the not-ready list, with no override mark", () => {
    const html = render(notCompared({ waiting: true }));
    assert.match(visible(sectionOf(html, "not-ready")), /"shows the balance" \(acceptance\/balance\/show\.spec\.ts\) fails on this branch and couldn't be compared with main, so it counts as broken by this ticket; only the owner can say it isn't this ticket's/);
    const li = /<li>&quot;shows the balance&quot;[\s\S]*?<\/li>|<li>"shows the balance"[\s\S]*?<\/li>/.exec(sectionOf(html, "risk"))?.[0];
    assert.ok(li, "no line for the case");
    assert.doesNotMatch(li, /Owner: not this ticket/);
    assert.equal((html.match(/Owner: not this ticket\./g) ?? []).length, 2);
  });
  test("the owner's words are escaped", () => {
    const d = notCompared();
    d.library.brokeIt[0].override.note = `<img src=x onerror=alert(1)> "quoted"`;
    const html = render(d);
    assert.ok(!html.includes("<img src=x"));
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &quot;quoted&quot;/);
  });
  test("the set-aside count shows even when it is 0, and says it isn't known before the library runs", () => {
    const d = full();
    d.library.setAside = 0;
    assert.match(visible(sectionOf(render(d), "risk")), /0 checks set aside as unreliable\./);
    d.library = null;
    assert.match(visible(sectionOf(render(d), "risk")), /Checks set aside as unreliable: not known until the full set runs\./);
  });
});

describe("a repo with no acceptance library", () => {
  const d = full();
  d.library = null;
  d.checklist[4].owner.confirmedAt = d.commit;
  const html = render(d, { libraryRequired: false });
  test("nothing is missing, and the page says there are no saved checks instead of that they haven't run", () => {
    assert.ok(!ids(html).includes("not-ready"));
    assert.match(visible(sectionOf(html, "risk")), /This repo keeps no saved acceptance checks, so there are none to run\./);
    assert.doesNotMatch(visible(html), /hasn't run yet|not known until the full set runs|\blibrary\b/);
  });
  test("a run that is there is shown as usual", () => assert.match(visible(sectionOf(render(full(), { libraryRequired: false }), "risk")), /6 saved checks ran at 3f9c2a7/));
});

describe("tests that prove it", () => {
  test("three groups shown separately with counts; passing on the base is said not to prove the change", () => {
    const s = visible(sectionOf(render(full()), "tests"));
    assert.match(s, /Fail without the change: these prove the change \(2\)/);
    assert.match(s, /Couldn't run without the change: .* \(0\)/);
    assert.match(s, /Pass without the change: these don't prove the change \(1\) formats pence/);
  });
  test("no new tests, and not run yet, are each said plainly", () => {
    const d = full();
    d.testsFailBefore.tests = [];
    assert.match(visible(sectionOf(render(d), "tests")), /adds or changes no unit or integration tests/);
    d.testsFailBefore = null;
    assert.match(visible(sectionOf(render(d), "tests")), /hasn't run yet/);
  });
  test("no kit words reach the reader, on a ready page or on one with several shortfalls", () => {
    const d = flaggedNoReason();
    d.checklist[1].status = "FAIL";
    d.checklist[1].evidence[0].status = "failed";
    d.testsFailBefore = null;
    d.library = null;
    d.changedCases.commit = OLD;
    d.checklist[4] = { id: "AC5", text: "Support agree", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [] };
    const notReady = render(d);
    assert.ok(sectionOf(notReady, "not-ready").match(/<li>/g).length >= 5);
    for (const s of [visible(render(full())), visible(notReady)])
      for (const w of [/brokeIt|alreadyBroken|setAside|ticketFailed/, /checkedAt|takenAt|bucket/, /(passed|failed|could-not-run)-on-base/, /\bOWNER (CHECK|CONFIRMED)\b/, /\b(PASS|FAIL)\b/, /assertion-changed|changed-cases|tests-fail-before|\blibrary\b|acceptance entry/])
        assert.doesNotMatch(s, w);
  });
});

describe("video and chapters", () => {
  test("one player per video file, with controls, preload=metadata and playsinline", () => {
    const players = render(full()).match(/<video [^>]*>/g);
    assert.equal(players.length, 1);
    // #t=0.1 makes browsers show the first frame instead of a black box.
    assert.match(players[0], /id="video-1" src="videos\/refund-reason\.webm#t=0\.1" controls preload="metadata" playsinline/);
  });
  test("chapters point at their video at each step's start, sorted, labelled with the step and its result", () => {
    const d = full();
    d.checklist[0].evidence[0].startMs = 9000; // AC1 now after AC2
    d.checklist[0].evidence[0].endMs = 9500;
    d.checklist[2].evidence[0].video = "videos/api.webm";
    d.checklist[2].evidence[0].startMs = 61500;
    d.checklist[2].evidence[0].endMs = 62000;
    const video = sectionOf(render(d), "video");
    const chapters = [...video.matchAll(/<li>(✅|❌) <a class="chapter" href="#(video-\d)" data-seek="([\d.]+)">([\d:]+)<\/a> ([^<]*)<\/li>/g)].map((m) => m.slice(1));
    assert.deepEqual(chapters, [
      ["✅", "video-1", "4.40", "0:04", "AC 2: no reason, no refund"],
      ["✅", "video-1", "9.00", "0:09", "AC 1: the reason shows in the list of issued refunds"],
      ["✅", "video-2", "61.50", "1:01", "AC 3: no reason answers 400"],
    ]);
    assert.match(video, /<video id="video-2" src="videos\/api\.webm#t=0\.1"/);
  });
  test("a failed step's chapter is marked ❌", () => {
    const d = full();
    d.checklist[1].status = "FAIL";
    d.checklist[1].evidence[0].status = "failed";
    assert.match(sectionOf(render(d), "video"), /<li>❌ <a class="chapter" href="#video-1" data-seek="4.40">0:04<\/a> AC 2/);
  });
  test("the checklist's website steps link to their chapter", () => {
    const item = sectionOf(render(full()), "checklist");
    assert.match(item, /<a class="chapter" href="#video-1" data-seek="1.20">Watch from 0:01<\/a>/);
    assert.match(item, /<a class="chapter" href="#video-1" data-seek="4.40">Watch from 0:04<\/a>/);
  });
  test("the script seeks the video the link names, and the page has no other script", () => {
    const html = render(full());
    assert.equal(html.match(/<script/g).length, 1);
    assert.match(html, /v\.currentTime = Number\(a\.dataset\.seek\)/);
    assert.doesNotMatch(html, /fetch\(|<link |src="http/);
  });
  test("a missing video is said, not shown as a broken player; its chapters stay", () => {
    const html = render(full(), { media: (p) => ({ exists: p !== "videos/refund-reason.webm", size: 10 }) });
    const video = sectionOf(html, "video");
    assert.doesNotMatch(video, /<video/);
    assert.match(visible(video), /The video videos\/refund-reason\.webm is missing, so it can't be shown\./);
    assert.match(visible(video), /0:01 AC 1/);
    assert.match(visible(sectionOf(html, "checklist")), /\(its video is missing\)/);
  });
  test("a video over 15 MB plays, with a note that a published page may not carry it", () => {
    const html = render(full(), { media: () => ({ exists: true, size: 16 * 1024 * 1024 }) });
    assert.match(visible(sectionOf(html, "video")), /This video is 16\.0 MB, more than a published page can carry\./);
  });
  test("a cited step results file that is missing is said, not linked", () => {
    const html = render(full(), { media: (p) => ({ exists: p !== "results/refund-reason.json", size: 10 }) });
    assert.match(visible(sectionOf(html, "checklist")), /Its step results file results\/refund-reason\.json is missing\./);
    assert.doesNotMatch(html, /href="results\//);
    assert.match(render(full()), /<a href="results\/refund-reason\.json">Step results<\/a>/);
  });
  test("a file the command refused as a link or outside the folder is said so, not shown", () => {
    const html = render(full(), { media: (p) => (p === "screenshots/ac1-list.png" ? { exists: false, size: 0, outside: true } : { exists: true, size: 10 }) });
    assert.match(visible(html), /The screenshot screenshots\/ac1-list\.png is a link or lies outside the evidence folder, so it isn't shown\./);
    assert.doesNotMatch(html, /<img src="screenshots/);
  });
  test("missing screenshots and diagrams are said too", () => {
    const html = render(full(), { media: () => ({ exists: false, size: 0 }) });
    assert.match(visible(html), /The screenshot screenshots\/ac1-list\.png is missing/);
    assert.match(visible(html), /The diagram how\/1-form\.svg is missing/);
    assert.doesNotMatch(html, /<img /);
  });
});

describe("decisions and review", () => {
  test("principles are named as their skills title them, not by slug", () => {
    const html = render(full());
    assert.match(visible(sectionOf(html, "decisions")), /Principle: Subtract Before You Add/);
    assert.match(visible(sectionOf(html, "review")), /\(principle: Prove It Works\)/);
    assert.doesNotMatch(visible(html), /subtract-before-you-add|prove-it-works/);
  });
  test("an unknown principle is shown in words; none is left out", () => {
    const d = full();
    d.decisions.push({ ...d.decisions[0], principle: "keep-it-small" }, { ...d.decisions[0], decision: "Another", principle: "none" });
    const s = visible(sectionOf(render(d), "decisions"));
    assert.match(s, /Principle: Keep it small/);
    assert.equal(s.match(/Principle:/g).length, 2);
  });
});

describe("checklist", () => {
  test("each evidence type is shown: steps, screenshots, API calls, tests and the owner's note", () => {
    const s = sectionOf(render(full()), "checklist");
    assert.match(s, /<img src="screenshots\/ac1-list\.png" alt="The list after the refund"/);
    assert.match(visible(s), /API call POST http:\/\/localhost:3101\/api\/refunds answered 400 Sent \{"amount":"5"\} Answer \{"error":"Enter a reason"\}/);
    assert.match(visible(s), /Test "refuses a reason over 200 characters" test\/refunds\.test\.mjs/);
    assert.match(visible(s), /The owner said\. Checked with support, wording is fine\. \(confirmed at aa11bb2, 30 Nov 2026, 13:40 UTC\)/);
  });
  test("database queries show the command, the output and what was expected; by-hand checks say so", () => {
    const d = full();
    d.checklist[1] = {
      id: "AC2",
      text: "The refund is stored with its reason",
      kind: "db",
      status: "PASS",
      checkedAt: COMMIT,
      evidence: [
        { type: "query", command: "psql -c 'select reason from refunds'", output: "Damaged item", expect: { contains: ["Damaged item"] } },
        { type: "manual", text: "Opened the admin page and saw the reason.", takenAt: COMMIT },
      ],
    };
    const s = visible(sectionOf(render(d), "checklist"));
    assert.match(s, /Database query, expected the output to contain Damaged item psql -c 'select reason from refunds' Output Damaged item/);
    assert.match(s, /Checked by hand Opened the admin page/);
  });
  test("a deferred owner check says the owner said it can wait", () => {
    const d = full();
    d.checklist[4] = { id: "AC5", text: "Support agree", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [], owner: { deferred: true, note: "Next week", deferredOn: "2026-11-30T10:00:00Z" } };
    assert.match(visible(sectionOf(render(d), "checklist")), /The owner will check this later .*The owner said it can wait\. Next week/);
  });
});

describe("escaping agent-written text", () => {
  const HOSTILE = `</script><script>alert(1)</script>"><img src=x onerror=alert(2)>'`;
  function hostile() {
    const d = full();
    d.ticket = `T-1${HOSTILE}`;
    d.title = HOSTILE;
    d.summary.what = HOSTILE;
    d.releaseNotes = `- ${HOSTILE}\n\n[click](javascript:alert(3)) **${HOSTILE}**`;
    d.checklist[0].text = HOSTILE;
    d.checklist[0].note = HOSTILE;
    d.checklist[0].evidence[0].step = HOSTILE;
    d.checklist[0].evidence[1].caption = HOSTILE;
    d.checklist[2].evidence[1].response = HOSTILE;
    d.changedCases.flagged[0].old = HOSTILE;
    d.changedCases.flagged[0].reason = HOSTILE;
    d.decisions[0].decision = HOSTILE;
    d.review.notes[0] = HOSTILE;
    d.risk[0].risk = HOSTILE;
    d.howItWorks.steps[0].caption = HOSTILE;
    d.followUps[0].title = HOSTILE;
    d.checklist[0].evidence[1].path = "screenshots/it's a \"shot\" #1?.png";
    return d;
  }
  const html = render(hostile());
  test("no markup from the evidence reaches the page", () => {
    assert.equal(html.match(/<script/g).length, 1, "only the page's own script");
    assert.equal(html.match(/<\/script>/g).length, 1);
    assert.doesNotMatch(html, /<img src=x|onerror=alert\(2\)>|href="javascript:/);
    assert.match(html, /&lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;&gt;&lt;img src=x onerror=alert\(2\)&gt;&#39;/);
  });
  test("the text still reads as written", () => assert.ok(visible(html).includes(HOSTILE)));
  test("paths are URL-encoded in src and href", () =>
    assert.match(html, /<img src="screenshots\/it&#39;s%20a%20%22shot%22%20%231%3F\.png"/));
  test("release notes render their lists, bold and https links, and nothing else", () => {
    const d = full();
    d.releaseNotes = "Refunds record a reason.\n\n- **New:** the reason column\n- See [the guide](https://example.com/guide)\n\n[bad](javascript:alert(1))";
    const s = sectionOf(render(d), "release-notes");
    assert.match(
      s,
      /<ul><li><strong>New:<\/strong> the reason column<\/li><li>See <a href="https:\/\/example.com\/guide">the guide<\/a> <span class="muted">\(example\.com\)<\/span><\/li><\/ul>/,
    );
    assert.doesNotMatch(s, /href="javascript/);
  });
  test("a release-notes link whose text looks like another address shows where it really goes", () => {
    const d = full();
    d.releaseNotes = "Open [https://claude.ai/artifact/real](https://evil.example/phish?a=1&b=2) now";
    const s = sectionOf(render(d), "release-notes");
    assert.match(s, /<a href="https:\/\/evil\.example\/phish\?a=1&amp;b=2">https:\/\/claude\.ai\/artifact\/real<\/a> <span class="muted">\(evil\.example\)<\/span> now/);
  });
});

describe("the theme and layout rules", () => {
  const html = render(full());
  test("colours are tokens, redefined for dark mode both ways; the body has a background", () => {
    assert.match(html, /:root \{\s*color-scheme: light;\s*--bg:/);
    assert.match(html, /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{\s*color-scheme: dark;\s*--bg:/);
    assert.match(html, /:root\[data-theme="dark"\] \{\s*color-scheme: dark;\s*--bg:/);
    assert.match(html, /body \{[^}]*background: var\(--bg\)/);
  });
  test("no external scripts, stylesheets or fonts", () => assert.doesNotMatch(html, /https?:\/\/[^"]*\.(js|css)|fonts\.googleapis|<link /));
});

// The command itself.
const run = (...args) => spawnSync(process.execPath, [script("proof-page.mjs"), ...args], { encoding: "utf8" });

describe("orchestrator-kit-proof-page", () => {
  test("writes index.html next to the evidence and lists the files that exist for publishing", () => {
    const file = writeEvidence(tmp, full());
    const dir = path.dirname(file);
    fs.mkdirSync(path.join(dir, "screenshots"));
    fs.writeFileSync(path.join(dir, "screenshots", "ac1-list.png"), "png");
    fs.mkdirSync(path.join(dir, "videos"));
    fs.writeFileSync(path.join(dir, "videos", "refund-reason.webm"), "webm");
    const r = run(file, "--files-json");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      "videos/refund-reason.webm": path.join(dir, "videos", "refund-reason.webm"),
      "screenshots/ac1-list.png": path.join(dir, "screenshots", "ac1-list.png"),
      "evidence.json": file,
    });
    assert.match(r.stderr, /warning: the results results\/refund-reason\.json is missing/);
    assert.match(r.stderr, /warning: the image how\/1-form\.svg is missing/);
    assert.doesNotMatch(r.stderr, /ac1-list|refund-reason\.webm/);
    const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
    assert.match(html, /<video id="video-1" src="videos\/refund-reason\.webm#t=0\.1"/);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  });
  test("a file reached through a junction or a symlink out of the evidence folder is refused, not published", () => {
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "ac1-list.png"), "secret");
    fs.writeFileSync(path.join(outside, "refund-reason.webm"), "secret");
    const file = writeEvidence(tmp, full());
    const dir = path.dirname(file);
    // A junction needs no admin rights on Windows; elsewhere it is a symlink.
    fs.symlinkSync(outside, path.join(dir, "screenshots"), "junction");
    let fileLink = true;
    fs.mkdirSync(path.join(dir, "videos"));
    try {
      fs.symlinkSync(path.join(outside, "refund-reason.webm"), path.join(dir, "videos", "refund-reason.webm"), "file");
    } catch {
      fileLink = false; // Windows without Developer Mode can't make file symlinks
    }
    const r = run(file, "--files-json");
    assert.equal(r.status, 0, r.stderr);
    const published = JSON.parse(r.stdout);
    assert.ok(!("screenshots/ac1-list.png" in published));
    assert.match(r.stderr, /warning: the screenshot screenshots\/ac1-list\.png is a link or lies outside the evidence folder/);
    const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
    assert.doesNotMatch(html, /<img src="screenshots/);
    if (fileLink) {
      assert.ok(!("videos/refund-reason.webm" in published));
      assert.match(r.stderr, /warning: the video videos\/refund-reason\.webm is a link or lies outside the evidence folder/);
      assert.doesNotMatch(html, /<video/);
    }
    assert.ok(Object.values(published).every((p) => !p.startsWith(outside)));
  });
  test("a file with a hard link (another name, maybe outside the folder) is refused, not published", () => {
    const outside = path.join(tmp, "outside-hard");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "id_rsa.png"), "secret");
    const file = writeEvidence(tmp, full());
    const dir = path.dirname(file);
    fs.mkdirSync(path.join(dir, "screenshots"));
    // A hard link needs no admin rights on Windows.
    fs.linkSync(path.join(outside, "id_rsa.png"), path.join(dir, "screenshots", "ac1-list.png"));
    const r = run(file, "--files-json");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!("screenshots/ac1-list.png" in JSON.parse(r.stdout)));
    assert.match(r.stderr, /warning: the screenshot screenshots\/ac1-list\.png is a link or lies outside the evidence folder/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "index.html"), "utf8"), /<img src="screenshots/);
  });
  test("a link is refused even when it points inside the evidence folder", () => {
    const file = writeEvidence(tmp, full());
    const dir = path.dirname(file);
    fs.mkdirSync(path.join(dir, "real"));
    fs.writeFileSync(path.join(dir, "real", "ac1-list.png"), "png");
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "screenshots"), "junction");
    const r = run(file, "--files-json");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!("screenshots/ac1-list.png" in JSON.parse(r.stdout)));
    assert.match(r.stderr, /screenshots\/ac1-list\.png is a link or lies outside the evidence folder/);
  });
  test("a file over 15 MB is warned about and left out of the files to publish", () => {
    const file = writeEvidence(tmp, testOnly());
    const d = testOnly();
    d.checklist[0].evidence.push({ type: "file", path: "big.log", caption: "Server log", takenAt: COMMIT });
    fs.writeFileSync(file, JSON.stringify(d));
    const big = path.join(path.dirname(file), "big.log");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 15 * 1024 * 1024 + 1);
    const r = run(file, "--files-json");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /warning: the file big\.log is 15\.0 MB, over the 15 MB a published page's file can be/);
    assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ["evidence.json"]);
  });
  test("--out writes elsewhere in the evidence folder; outside it is a usage error", () => {
    const file = writeEvidence(tmp, testOnly());
    const r = run(file, "--out", path.join(path.dirname(file), "proof.html"));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Wrote .*proof\.html\.\n1 supporting file to publish/);
    assert.ok(fs.existsSync(path.join(path.dirname(file), "proof.html")));
    const bad = run(file, "--out", path.join(tmp, "elsewhere.html"));
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--out must be a file in the evidence folder/);
  });
  test("a PR number links to the PR on GitHub when the folder is in a GitHub repo", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "remote", "add", "origin", "git@github.com:acme/shop.git");
    const d = testOnly();
    d.pr = 7;
    const file = writeEvidence(repo, d, "notes/evidence");
    assert.equal(run(file).status, 0);
    assert.match(fs.readFileSync(path.join(path.dirname(file), "index.html"), "utf8"), /<a href="https:\/\/github\.com\/acme\/shop\/pull\/7">#7<\/a>/);
  });
  test("an invalid evidence file writes nothing and exits 1, listing the problems", () => {
    const d = full();
    d.checklist[0].status = "MAYBE";
    const file = writeEvidence(tmp, d);
    const r = run(file);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /isn't a valid evidence file .*\n  - checklist\[0\]\.status/);
    assert.ok(!fs.existsSync(path.join(path.dirname(file), "index.html")));
    const missing = run(path.join(tmp, "nope", "evidence.json"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /can't read/);
  });
  test("usage errors exit 2; --help exits 0", () => {
    assert.equal(run().status, 2);
    assert.equal(run("a.json", "b.json").status, 2);
    assert.equal(run("a.json", "--bogus").status, 2);
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: orchestrator-kit-proof-page /);
  });
});
