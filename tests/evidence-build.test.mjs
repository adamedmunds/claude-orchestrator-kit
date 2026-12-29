// node --test tests/
// Building evidence.json from the verifier's draft (`orchestrator-kit-evidence
// build`, scripts/evidence-build.mjs, reference/evidence-draft.md). The draft
// is the reference page's own example; the acceptance results are written
// here exactly as templates/acceptance/_kit/ac.ts writes them, and the section
// files as the scripts write them.
//
// Every build needs the app the results ran against (--app-url), which must
// have started after HEAD last moved, after the worktree's files were
// written, and before the results and the library run. Here that app is this
// test process, listening on a free port on 127.0.0.1, and the worktree is
// made to look untouched since long ago: every git command records its HEAD
// moves (the reflog) as long ago, through GIT_COMMITTER_DATE, and before each
// build every file in the worktree, .git included, is dated 2020. These
// tests are about the build's other rules. The app rules are tested with
// real times and real servers in evidence-build-app.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { listenersOn } from "../plugins/orchestrator-kit/scripts/app-check.mjs";
import { parseDecisions, planBuild, stepItemId, writeBuild } from "../plugins/orchestrator-kit/scripts/evidence-build.mjs";
import { prReadiness, validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { commitAll, fixtureRepo, git, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const DOC = fs.readFileSync(path.join(plugin, "reference", "evidence-draft.md"), "utf8");
// The example draft on the reference page.
const DRAFT = JSON.parse(/## A full example\s+```json\n([\s\S]*?)\n```/.exec(DOC)[1]);
const TICKET = DRAFT.ticket;
const SPEC_REL = "refunds/refund-reason.spec.ts";
const TITLE = "a refund records its reason";
const API_SPEC = "refunds/refund-api.spec.ts";
const API_TITLE = "the API asks for a reason";
const VIDEO = Buffer.from("not really a webm, but the bytes must arrive intact");

const tmp = tempDir("orch-kit-build-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
let appUrl, appPort, appProcess;
const app = http.createServer((req, res) => res.end("ok"));
before(async () => {
  app.listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  appPort = app.address().port;
  appUrl = `http://127.0.0.1:${appPort}`;
  // The process the helper would record as answering: this one.
  const [l] = listenersOn(appPort).listeners;
  appProcess = { pid: l.pid, name: l.name, started: l.started.toISOString() };
  // Every result written below starts in a later second than the app.
  await new Promise((r) => setTimeout(r, 1100));
});
after(() => app.close());
let n = 0;
// Every file under `dir`, .git included, dated long before the app started.
const LONG_AGO = new Date("2020-01-01T00:00:00Z");
function ageFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) ageFiles(full);
    else if (e.isFile()) fs.utimesSync(full, LONG_AGO, LONG_AGO);
  }
}

// The acceptance-results.json ac.ts writes for one test, with `steps` as
// [label, status, startMs, endMs].
function results({ title = TITLE, file = SPEC_REL, tags = [`@${TICKET}`], steps, retry = 0, video = "video.webm", commit, dirty = false, status, startedAt = new Date().toISOString() }) {
  const failed = steps.find((s) => s[1] !== "passed");
  return {
    title,
    titlePath: [file, title],
    file,
    tags,
    status: status ?? (failed ? "failed" : "passed"),
    ...(failed ? { error: "Error: expect(locator).toHaveText(expected) failed" } : {}),
    retry,
    startedAt,
    videoStartedAt: startedAt,
    video,
    commit,
    dirty,
    app: { baseURL: appUrl, servers: [{ address: "127.0.0.1", host: "127.0.0.1", port: appPort, seen: "page", local: true, process: appProcess }] },
    steps: steps.map(([label, status, startMs, endMs]) => ({ label, startMs, endMs, status, ...(status === "failed" ? { error: "Error: expect failed" } : {}) })),
  };
}
const GOOD_STEPS = [
  ["Sign in: as the test support user", "passed", 300, 1100],
  ["AC 1: the reason shows in the list of issued refunds", "passed", 1200, 4350],
];
const API_STEPS = [["AC 2: no reason answers 400", "passed", 0, 85]];

// A ticket worktree (a repo on the ticket branch, everything committed) with
// a library run's results, the scripts' section files, a decision log and an
// evidence folder holding the screenshot the draft cites.
function scenario({ steps = GOOD_STEPS, apiSteps = API_STEPS, main = {}, extraResults = [] } = {}) {
  const dir = path.join(tmp, `s${++n}`);
  const wt = path.join(dir, "wt");
  fs.mkdirSync(wt, { recursive: true });
  fixtureRepo(wt, { commit: false });
  fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(wt, "acceptance"), { recursive: true });
  fs.mkdirSync(path.join(wt, "acceptance", "refunds"));
  fs.writeFileSync(path.join(wt, "acceptance", SPEC_REL), "// the ticket's acceptance case\n");
  commitAll(wt, "sample app");
  git(wt, "checkout", "-q", "-b", "sample-12-refund-reason");
  fs.writeFileSync(path.join(wt, "acceptance", SPEC_REL), "// the ticket's acceptance case, now checking the reason\n");
  fs.writeFileSync(path.join(wt, "acceptance", API_SPEC), "// the ticket's API case\n");
  commitAll(wt, "test(acceptance): the refund reason");
  const head = git(wt, "rev-parse", "HEAD");
  const base = git(wt, "rev-parse", "main");

  // The library run's output, as the runner and ac.ts leave it (gitignored).
  const out = path.join(wt, "acceptance", ".results", "test-output");
  const write = (folder, r) => {
    fs.mkdirSync(path.join(out, folder), { recursive: true });
    fs.writeFileSync(path.join(out, folder, "acceptance-results.json"), `${JSON.stringify(r, null, 2)}\n`);
    // The runner's own video, next to the results (not one named elsewhere).
    if (r.video && !path.isAbsolute(r.video) && !r.video.includes("..")) fs.writeFileSync(path.join(out, folder, r.video), VIDEO);
  };
  write("refunds-refund-reason-a-refund-records-its-reason-chromium", results({ steps, commit: head, ...main }));
  write("refunds-refund-api-the-api-asks-for-a-reason-chromium", results({ title: API_TITLE, file: API_SPEC, steps: apiSteps, video: null, commit: head }));
  // Another ticket's test, whose step also says "AC 1".
  write("refunds-refund-a-refund-chromium", results({ title: "issue a refund", file: "refunds/refund.spec.ts", tags: ["@SAMPLE-3"], steps: [["AC 1: the refund shows", "failed", 10, 20]], commit: head }));
  extraResults.forEach((r, i) => write(`extra-${i}`, results({ commit: head, ...r })));
  fs.writeFileSync(path.join(out, "..", "report.json"), "{}");

  const files = path.join(dir, "files");
  fs.mkdirSync(files);
  const sections = {
    testsFailBefore: {
      commit: head,
      baseCommit: base,
      command: "node --test --test-reporter=<kit reporter> test/refunds.test.mjs",
      tests: [{ file: "test/refunds.test.mjs", name: "refuses a reason over 200 characters", bucket: "failed-on-base", excerpt: "undefined !== 'Keep the reason under 200 characters'" }],
    },
    changedCases: {
      commit: head,
      baseCommit: base,
      flagged: [
        { file: "acceptance/refunds/refund.spec.ts", test: "issue a refund", change: "assertion-changed", old: "toContainText('12.50')", new: "toContainText('12.50 - Test reason')", reason: null },
      ],
      maintenance: [{ file: "acceptance/refunds/refund.spec.ts", test: "issue a refund", summary: "fills the new Reason field" }],
    },
    library: {
      commit: head, baseCommit: base, ranAt: new Date().toISOString(), total: 6, passed: 5, failed: 1, ticketFailed: 0,
      brokeIt: [], alreadyBroken: [], unreliable: [{ file: "acceptance/health/health.spec.ts", test: "the page loads within a second", branch: { passed: 2, runs: 3 }, base: { passed: 3, runs: 3 }, fixTicket: null }],
      setAside: 1,
    },
  };
  // changed-cases writes the bare section; the others are wrapped, which the
  // build takes too.
  fs.writeFileSync(path.join(files, "tests.json"), JSON.stringify({ testsFailBefore: sections.testsFailBefore }));
  fs.writeFileSync(path.join(files, "changed.json"), JSON.stringify(sections.changedCases));
  fs.writeFileSync(path.join(files, "library.json"), JSON.stringify(sections.library));

  // The decision log, written by the kit's own command.
  const log = path.join(dir, "decisions.tsv");
  for (const row of [
    ["plan", "Kept the reason check next to parseAmount", "One module owns what a refund needs", "subtract-before-you-add", "src/refunds.mjs:7", "accepted"],
    ["review", "=SUM(A1) stays text", "Formula-looking text in a cell", "", "", "noted"],
  ]) {
    const r = runScript("log-decision.mjs", [log, ...row], dir);
    assert.equal(r.status, 0, r.stderr);
  }

  const evidence = path.join(dir, "evidence");
  fs.mkdirSync(path.join(evidence, "screenshots"), { recursive: true });
  fs.writeFileSync(path.join(evidence, "screenshots", "ac1-list.png"), "png");
  const draftFile = path.join(evidence, "draft.json");
  fs.writeFileSync(draftFile, JSON.stringify(DRAFT, null, 2));
  return { dir, wt, head, base, evidence, draftFile, files, log, out, sections };
}

// The ticket's cases run again at the worktree's HEAD: every results file
// now says it ran there.
function rerunAtHead(s) {
  const head = git(s.wt, "rev-parse", "HEAD");
  for (const f of fs.readdirSync(s.out, { recursive: true }).filter((x) => String(x).endsWith("acceptance-results.json"))) {
    const p = path.join(s.out, f);
    fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, "utf8")), commit: head }));
  }
  return head;
}

function build(s, { draft, extra = [], without = [] } = {}) {
  if (draft) fs.writeFileSync(s.draftFile, JSON.stringify(draft, null, 2));
  const opts = {
    "--draft": s.draftFile,
    "--worktree": s.wt,
    "--evidence-dir": s.evidence,
    "--app-url": appUrl,
    "--acceptance": path.join(s.wt, "acceptance", ".results"),
    "--tests-fail-before": path.join(s.files, "tests.json"),
    "--changed-cases": path.join(s.files, "changed.json"),
    "--library": path.join(s.files, "library.json"),
    "--decisions": s.log,
  };
  const args = ["build", ...Object.entries(opts).filter(([k]) => !without.includes(k)).flat(), ...extra];
  ageFiles(s.wt);
  return runScript("evidence.mjs", args, s.dir);
}
const evidenceOf = (s) => JSON.parse(fs.readFileSync(path.join(s.evidence, "evidence.json"), "utf8"));
const item = (data, id) => data.checklist.find((i) => i.id === id);
const draftWith = (change) => {
  const d = structuredClone(DRAFT);
  change(d);
  return d;
};

describe("a build from the example draft", () => {
  let s, r, data;
  before(() => {
    s = scenario();
    r = build(s);
    data = r.status === 0 ? evidenceOf(s) : null;
  });

  test("writes a valid evidence.json, pinned to the worktree's HEAD and branch", () => {
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(validateEvidence(data), []);
    assert.equal(data.commit, s.head);
    assert.equal(data.branch, "sample-12-refund-reason");
    assert.equal(data.ticket, TICKET);
    assert.ok(Math.abs(Date.parse(data.generatedAt) - Date.now()) < 120000);
    assert.match(r.stdout, /Wrote .*evidence\.json for SAMPLE-12 at [0-9a-f]{7}: 5 items/);
  });
  test("every PASS item is checked at HEAD; the owner item isn't", () => {
    for (const i of data.checklist) assert.equal(i.checkedAt, i.status === "PASS" ? s.head : null, i.id);
    assert.equal(item(data, "AC5").status, "OWNER CHECK");
  });
  test("each step goes on the item its label names, with the video's times, copied video and results", () => {
    const [e, ...more] = item(data, "AC1").evidence.filter((x) => x.type === "acceptance");
    assert.equal(more.length, 0);
    assert.deepEqual(
      { ...e, video: undefined, results: undefined },
      {
        type: "acceptance",
        spec: `acceptance/${SPEC_REL}`,
        test: TITLE,
        titlePath: [SPEC_REL, TITLE],
        step: "AC 1: the reason shows in the list of issued refunds",
        status: "passed",
        video: undefined,
        startMs: 1200,
        endMs: 4350,
        results: undefined,
      },
    );
    assert.match(e.video, /^videos\/[a-z0-9-]+\.webm$/);
    assert.match(e.results, /^results\/[a-z0-9-]+\.json$/);
    assert.ok(fs.readFileSync(path.join(s.evidence, e.video)).equals(VIDEO));
    const copied = JSON.parse(fs.readFileSync(path.join(s.evidence, e.results), "utf8"));
    assert.equal(copied.title, TITLE);
    const ac2 = item(data, "AC2").evidence.find((x) => x.type === "acceptance");
    assert.equal(ac2.step, "AC 2: no reason answers 400");
    assert.equal(ac2.test, API_TITLE);
    assert.equal(ac2.video, null); // an API test has no page, so no video
    assert.ok(fs.existsSync(path.join(s.evidence, ac2.results)));
  });
  test("acceptance entries come first; the draft's entries follow, stamped with HEAD", () => {
    assert.deepEqual(item(data, "AC1").evidence.map((x) => x.type), ["acceptance", "screenshot"]);
    assert.equal(item(data, "AC1").evidence[1].takenAt, s.head);
    assert.equal(item(data, "AC2").evidence.find((x) => x.type === "request").takenAt, s.head);
    assert.deepEqual(item(data, "AC3").evidence, DRAFT.checklist[2].evidence);
  });
  test("another ticket's results are left out, and a step naming no item is listed", () => {
    assert.ok(!data.checklist.some((i) => i.evidence.some((e) => e.test === "issue a refund")));
    assert.match(r.stderr, /1 results file for tests not tagged @SAMPLE-12 left out/);
    assert.match(r.stderr, /steps that name no checklist item.*"Sign in: as the test support user"/);
  });
  test("the scripts' sections are taken as written, with the draft's reasons on the flagged changes", () => {
    assert.deepEqual(data.testsFailBefore, s.sections.testsFailBefore);
    assert.deepEqual(data.library, s.sections.library);
    assert.equal(data.changedCases.flagged[0].reason, DRAFT.reasons[0].reason);
    assert.deepEqual(data.changedCases.maintenance, s.sections.changedCases.maintenance);
  });
  test("the decision log's rows, oldest first, with the spreadsheet guard taken off", () => {
    assert.deepEqual(data.decisions.map((d) => [d.phase, d.decision, d.result]), [
      ["plan", "Kept the reason check next to parseAmount", "accepted"],
      ["review", "=SUM(A1) stays text", "noted"],
    ]);
    assert.match(data.decisions[0].ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });
  test("the draft's other parts are copied as they are; pr and pageUrl are null", () => {
    for (const k of ["title", "base", "summary", "releaseNotes", "review", "risk"]) assert.deepEqual(data[k], DRAFT[k], k);
    assert.equal(data.pr, null);
    assert.equal(data.pageUrl, null);
  });
  test("check passes; ready lists only the owner's check", () => {
    const check = runScript("evidence.mjs", ["check", path.join(s.evidence, "evidence.json")], s.dir);
    assert.equal(check.status, 0, check.stdout);
    const ready = runScript("evidence.mjs", ["ready", path.join(s.evidence, "evidence.json"), "--head", s.head], s.dir);
    assert.equal(ready.status, 1);
    assert.deepEqual(ready.stdout.trim().split("\n").slice(1), [`  - AC5 (${DRAFT.checklist[4].text}) needs the owner's check (or the owner's word that it can wait)`]);
  });
});

describe("a rebuild", () => {
  let s, data, ready, firstHead;
  const manual = { type: "manual", text: "Checked the list by hand after the review fix." };
  before(() => {
    s = scenario();
    assert.equal(build(s).status, 0);
    firstHead = s.head;
    // Since the first build: the owner confirmed AC5, the PR opened and the
    // page was published (the orchestrator records these in evidence.json).
    const first = evidenceOf(s);
    Object.assign(item(first, "AC5"), {
      status: "OWNER CONFIRMED",
      owner: { note: "Support are happy with the wording.", confirmedAt: s.head, confirmedOn: "2026-11-30T15:00:00Z" },
    });
    first.pr = 42;
    first.pageUrl = "https://claude.ai/artifact/abc";
    fs.writeFileSync(path.join(s.evidence, "evidence.json"), JSON.stringify(first));
    // A new commit, and a draft that no longer repeats the reason.
    fs.writeFileSync(path.join(s.wt, "src", "greet.mjs"), `${fs.readFileSync(path.join(s.wt, "src", "greet.mjs"), "utf8")}// review fix\n`);
    commitAll(s.wt, "fix: review");
    s.head = rerunAtHead(s);
    for (const f of ["tests.json", "changed.json", "library.json"]) {
      const p = path.join(s.files, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll(s.sections.library.commit, s.head));
    }
    const r = build(s, {
      draft: draftWith((d) => {
        delete d.reasons;
        d.checklist[0].evidence.push(manual);
      }),
    });
    assert.equal(r.status, 0, r.stdout);
    data = evidenceOf(s);
    ready = runScript("evidence.mjs", ["ready", path.join(s.evidence, "evidence.json"), "--head", s.head], s.dir);
  });

  test("keeps the owner's confirmation, the PR and the page", () => {
    assert.equal(item(data, "AC5").status, "OWNER CONFIRMED");
    assert.equal(item(data, "AC5").owner.note, "Support are happy with the wording.");
    assert.equal(data.pr, 42);
    assert.equal(data.pageUrl, "https://claude.ai/artifact/abc");
  });
  test("a library run at an earlier commit of this branch is fine, and the build says how far back", () => {
    const lib = JSON.parse(fs.readFileSync(path.join(s.files, "library.json"), "utf8"));
    fs.writeFileSync(path.join(s.files, "library.json"), JSON.stringify({ ...lib, commit: firstHead }));
    const r = build(s);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stderr, new RegExp(`the library ran at ${firstHead.slice(0, 7)}, 1 commit before HEAD`));
    assert.equal(evidenceOf(s).library.commit, firstHead);
    fs.writeFileSync(path.join(s.files, "library.json"), JSON.stringify(lib));
    assert.equal(build(s, { draft: draftWith((d) => (delete d.reasons, d.checklist[0].evidence.push(manual))) }).status, 0);
  });
  test("keeps the reason the last build had for the same flagged change", () =>
    assert.equal(data.changedCases.flagged[0].reason, DRAFT.reasons[0].reason));
  test("moves every check to the new HEAD", () => {
    assert.equal(data.commit, s.head);
    for (const i of data.checklist.filter((x) => x.status === "PASS")) assert.equal(i.checkedAt, s.head, i.id);
  });
  test("ready passes at HEAD", () => assert.equal(ready.status, 0, ready.stdout));
  test("an entry that is the same observation as before keeps the commit it was made at; a new one gets HEAD", () => {
    const taken = (id, type) => item(data, id).evidence.find((e) => e.type === type).takenAt;
    assert.notEqual(firstHead, s.head);
    assert.equal(taken("AC1", "screenshot"), firstHead);
    assert.equal(taken("AC2", "request"), firstHead);
    assert.equal(taken("AC1", "manual"), s.head);
  });
  test("a draft that gives its own owner record, PR or page wins", () => {
    const r = build(s, {
      draft: draftWith((d) => {
        d.pr = 43;
        d.pageUrl = null;
        Object.assign(d.checklist[4], { status: "OWNER CHECK", owner: { deferred: true, note: "Check after launch.", deferredOn: "2026-11-30T16:00:00Z" } });
      }),
    });
    assert.equal(r.status, 0, r.stdout);
    const again = evidenceOf(s);
    assert.equal(again.pr, 43);
    assert.equal(again.pageUrl, null);
    assert.equal(item(again, "AC5").status, "OWNER CHECK");
    assert.equal(item(again, "AC5").owner.deferred, true);
  });
});

describe("the owner's word, after the item changed", () => {
  test("a confirmed item whose text changed is OWNER CHECK again, and the build says so", () => {
    const s = scenario();
    assert.equal(build(s).status, 0);
    const first = evidenceOf(s);
    Object.assign(item(first, "AC5"), { status: "OWNER CONFIRMED", owner: { note: "wording is fine", confirmedAt: s.head, confirmedOn: "2026-11-30T12:00:00Z" } });
    fs.writeFileSync(path.join(s.evidence, "evidence.json"), JSON.stringify(first));
    const r = build(s, { draft: draftWith((d) => (d.checklist[4].text = "Refunds over 1000 need a manager's approval")) });
    assert.equal(r.status, 0, r.stdout);
    const it = item(evidenceOf(s), "AC5");
    assert.equal(it.status, "OWNER CHECK");
    assert.ok(!("owner" in it));
    assert.match(r.stderr, /AC5 changed since the owner confirmed it \(its text\): it's OWNER CHECK again/);
  });
});

// The owner's overrides on library failures that couldn't be compared: from
// the draft onto the case, refused for a compared case, and carried to a
// later library run (classify-library run again) only while the case still
// fails and still couldn't be compared.
describe("the owner's overrides", () => {
  const PAY = { file: "acceptance/payments/list.spec.ts", test: "lists payments", branch: { passed: 0, runs: 3 }, base: null, fixTicket: null };
  const CSV = { file: "acceptance/export/csv.spec.ts", test: "exports a CSV", branch: { passed: 0, runs: 3 }, base: null, fixTicket: null };
  const ON = "2026-11-30T14:05:09Z";
  const say = (c, givenAt, note = `${c.test} is another team's`) => ({ file: c.file, test: c.test, note, givenAt, givenOn: ON });
  // A library run that couldn't compare against the base: both failures
  // count as this ticket's.
  const notCompared = (s, commit = s.head) => ({ ...s.sections.library, commit, baseCommit: null, passed: 4, failed: 2, brokeIt: [PAY, CSV], unreliable: [] });
  const writeLibrary = (s, lib) => fs.writeFileSync(path.join(s.files, "library.json"), JSON.stringify(lib));
  const libraryOf = (s) => evidenceOf(s).library;
  const caseOf = (lib, c) => lib.brokeIt.find((x) => x.test === c.test);
  const libraryMissing = (s) => prReadiness(evidenceOf(s), s.head).filter((m) => !m.startsWith("AC5"));
  // A new commit, the ticket's cases run again there, and the scripts' files
  // made at it.
  function newCommit(s) {
    fs.writeFileSync(path.join(s.wt, "src", "greet.mjs"), `${fs.readFileSync(path.join(s.wt, "src", "greet.mjs"), "utf8")}// fix ${Math.random()}\n`);
    commitAll(s.wt, "fix: another");
    const old = s.head;
    s.head = rerunAtHead(s);
    for (const f of ["tests.json", "changed.json"]) {
      const p = path.join(s.files, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll(old, s.head));
    }
  }
  // A build that must be refused, leaving evidence.json as it was.
  function refusedWith(s, draft, re) {
    const file = path.join(s.evidence, "evidence.json");
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const r = build(s, { draft });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, re);
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, before);
    return r;
  }

  test("the draft's overrides go on the cases, with the owner's words, commit and time; the library is then ready", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const r = build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head), say(CSV, s.head)])) });
    assert.equal(r.status, 0, r.stdout);
    const lib = libraryOf(s);
    assert.deepEqual(caseOf(lib, PAY).override, { note: "lists payments is another team's", givenAt: s.head, givenOn: ON });
    assert.deepEqual(caseOf(lib, CSV).override.note, "exports a CSV is another team's");
    // Only the owner's check is left (the example's AC5).
    assert.deepEqual(libraryMissing(s), []);
  });
  test("with one not overridden, that one still holds the PR back", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head)])) }).status, 0);
    assert.ok(!("override" in caseOf(libraryOf(s), CSV)));
    const ready = runScript("evidence.mjs", ["ready", path.join(s.evidence, "evidence.json"), "--head", s.head], s.dir);
    assert.equal(ready.status, 1);
    assert.match(ready.stdout, /- "exports a CSV" \(acceptance\/export\/csv\.spec\.ts\) fails on this branch and couldn't be compared with main/);
    assert.doesNotMatch(ready.stdout, /lists payments/);
  });
  test("an override is for one case, by file and test: another test in the same file, or the same test name in another file, isn't covered", () => {
    const s = scenario();
    const sameFile = { ...PAY, test: "lists refunds" };
    const sameName = { ...PAY, file: "acceptance/payments/archive.spec.ts" };
    writeLibrary(s, { ...notCompared(s), passed: 2, failed: 4, brokeIt: [PAY, sameFile, sameName, CSV] });
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head)])) }).status, 0);
    assert.deepEqual(
      libraryOf(s).brokeIt.map((c) => [c.file, c.test, "override" in c]),
      [
        [PAY.file, PAY.test, true],
        [sameFile.file, sameFile.test, false],
        [sameName.file, sameName.test, false],
        [CSV.file, CSV.test, false],
      ],
    );
  });

  // Anything but a case that fails here and wasn't compared is refused.
  test("an override for a failure the run compared (this ticket broke it): refused, nothing written", () => {
    const s = scenario();
    writeLibrary(s, { ...notCompared(s), baseCommit: s.base, brokeIt: [{ ...PAY, base: { passed: 3, runs: 3 } }], failed: 1, passed: 5 });
    refusedWith(
      s,
      draftWith((d) => (d.overrides = [say(PAY, s.head)])),
      /the draft's override for "lists payments" \(acceptance\/payments\/list\.spec\.ts\) doesn't apply to the library run at \w{7}: the run compared it with the base, where it passes, and it fails on this branch, so this ticket broke it\. The owner can't override that: take it out of the draft's overrides and tell the owner/,
    );
  });
  test("an override for a case not in the library: refused, to be taken out", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    refusedWith(
      s,
      draftWith((d) => (d.overrides = [say({ file: "acceptance/x.spec.ts", test: "isn't there" }, s.head)])),
      /the draft's override for "isn't there" \(acceptance\/x\.spec\.ts\) doesn't apply to the library run at \w{7}: it didn't fail in this run: take it out of the draft's overrides; if it fails again later and can't be compared, ask the owner again/,
    );
  });
  test("an entry given at this run, written slightly differently (case, spaces, backslashes): refused, naming the similar case and saying to check with the owner (R7, R7b)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const r = refusedWith(
      s,
      draftWith((d) => (d.overrides = [{ ...say(PAY, s.head), test: "Lists  payments " }, { ...say(CSV, s.head), file: "acceptance\\export\\csv.spec.ts" }])),
      /the draft's override for "Lists {2}payments " \(acceptance\/payments\/list\.spec\.ts\) matches no case in the library run at \w{7} exactly\. A case with a similar name failed: "lists payments" \(acceptance\/payments\/list\.spec\.ts\)\. It may be a different test from the one the owner answered about: check with the owner which case their answer was about before changing the entry/,
    );
    assert.match(r.stdout, /override for "exports a CSV" \(acceptance\\export\\csv\.spec\.ts\) matches no case .*A case with a similar name failed: "exports a CSV" \(acceptance\/export\/csv\.spec\.ts\)\./);
    assert.doesNotMatch(r.stdout, /didn't fail in this run|did you mean|Copy file and test/);
  });
  test("several similar cases: every one is named (R17b)", () => {
    const s = scenario();
    const A = { ...PAY, test: "Lists payments" };
    const B = { ...PAY, test: "lists  payments" };
    writeLibrary(s, { ...notCompared(s), brokeIt: [A, B] });
    refusedWith(
      s,
      draftWith((d) => (d.overrides = [{ ...say(PAY, s.head), test: "LISTS PAYMENTS" }])),
      /matches no case in the library run at \w{7} exactly\. Cases with similar names failed: "Lists payments" \(acceptance\/payments\/list\.spec\.ts\), "lists {2}payments" \(acceptance\/payments\/list\.spec\.ts\)\. Each may be a different test from the one the owner answered about/,
    );
  });
  test("an entry from an earlier run whose case passes now, while a similarly named test fails: lapsed, no suggestion to move it (R17)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const L1 = s.head;
    const draft = draftWith((d) => (d.overrides = [say(PAY, L1), say(CSV, L1)]));
    assert.equal(build(s, { draft }).status, 0);
    newCommit(s);
    // "lists payments" passes now; "Lists payments", another test in the same
    // file, fails.
    const OTHER = { ...PAY, test: "Lists payments" };
    writeLibrary(s, { ...notCompared(s), brokeIt: [OTHER, CSV] });
    const r = refusedWith(
      s,
      draft,
      /the draft's override for "lists payments" \(acceptance\/payments\/list\.spec\.ts\) doesn't apply to the library run at \w{7}: it didn't fail in this run: take it out of the draft's overrides; if it fails again later and can't be compared, ask the owner again/,
    );
    assert.doesNotMatch(r.stdout, /Lists payments|similar name/);
  });
  test("an override for a case sorted as unreliable or already broken: refused", () => {
    const s = scenario();
    const flaky = s.sections.library.unreliable[0];
    writeLibrary(s, { ...s.sections.library, baseCommit: s.base, passed: 4, failed: 2, alreadyBroken: [{ ...CSV, base: { passed: 0, runs: 3 } }] });
    const r = refusedWith(s, draftWith((d) => (d.overrides = [say(flaky, s.head), say(CSV, s.head)])), /override for "the page loads within a second" .* the run found it passes only sometimes \(unreliable\), which doesn't hold the PR back: take it out/);
    assert.match(r.stdout, /override for "exports a CSV" .* the run found it fails on the base too \(already broken\)/);
  });
  test("the same case in two projects, one of them compared (R5): refused", () => {
    const s = scenario();
    writeLibrary(s, { ...notCompared(s), failed: 3, passed: 3, brokeIt: [PAY, { ...PAY, base: { passed: 3, runs: 3 } }, CSV] });
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, s.head)])), /override for "lists payments" .* so this ticket broke it/);
  });
  test("overrides in the draft but no library given (R8): refused", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const r = build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head)])), without: ["--library"] });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /the draft has overrides, but no library file was given: an override is checked against the library run it was given for, so give --library/);
  });
  // givenAt: the run the owner was shown, on this ticket's own branch.
  const notOnBranch = (sha) =>
    new RegExp(`override for "lists payments" .* was given at ${sha.slice(0, 7)}, which isn't in this branch's history up to the library run at \\w{7} \\(a rebase or amend since\\?\\): the owner's answer was for a run that isn't on this ticket's branch, so take the entry out of the draft and ask the owner again`);
  const onBase = (sha) =>
    new RegExp(`override for "lists payments" .* was given at ${sha.slice(0, 7)}, which is on the base, at or before where this ticket's branch starts \\(\\w{7}\\): the owner's answer was for a run that isn't on this ticket's branch, so take the entry out of the draft and ask the owner again`);
  test("given at a commit git doesn't know (R3), or one after the run: refused, to ask the owner again", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, "f".repeat(40))])), notOnBranch("f".repeat(40)));
    // A real commit after the run: the owner can't have been shown it.
    const run = s.head;
    newCommit(s);
    writeLibrary(s, notCompared(s, run));
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, s.head)])), notOnBranch(s.head));
  });
  test("given at the base commit, or the repo's first commit (on the base, before the ticket's branch): refused (R10)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const root = git(s.wt, "rev-list", "--max-parents=0", "HEAD").split("\n")[0];
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, s.base)])), onBase(s.base));
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, root)])), onBase(root));
  });
  test("given at a run the branch no longer has (an amend or rebase since): refused, to ask the owner again (R11)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const given = s.head;
    const draft = draftWith((d) => (d.overrides = [say(PAY, given)]));
    assert.equal(build(s, { draft }).status, 0);
    git(s.wt, "commit", "-q", "--amend", "-m", "reworded");
    const old = s.head;
    s.head = rerunAtHead(s);
    for (const f of ["tests.json", "changed.json"]) {
      const p = path.join(s.files, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll(old, s.head));
    }
    writeLibrary(s, notCompared(s));
    const r = refusedWith(s, draft, notOnBranch(given));
    assert.doesNotMatch(r.stdout, /givenAt is the commit/, "doesn't tell the agent which commit to write instead");
  });
  test("given at this run or an earlier run on the branch, also after the base was merged in: applied (R12)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const first = s.head;
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, first)])) }).status, 0);
    // main moves on and is merged into the branch; the library runs again.
    const side = git(s.wt, "commit-tree", git(s.wt, "rev-parse", `${s.base}^{tree}`), "-p", s.base, "-m", "main moved");
    git(s.wt, "branch", "-f", "main", side);
    git(s.wt, "merge", "-q", "--no-edit", "-m", "merge main", "main");
    const old = s.head;
    s.head = rerunAtHead(s);
    for (const f of ["tests.json", "changed.json"]) {
      const p = path.join(s.files, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll(old, s.head));
    }
    writeLibrary(s, notCompared(s));
    const r = build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, first), say(CSV, s.head)])) });
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(libraryOf(s).brokeIt.map((c) => c.override?.givenAt), [first, s.head]);
  });
  test("a draft override missing its note, commit or time, a wrong one, or two for one case: refused", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    for (const k of ["note", "givenAt", "givenOn"]) {
      const { [k]: _, ...o } = say(PAY, s.head);
      const r = build(s, { draft: draftWith((d) => (d.overrides = [o])) });
      assert.equal(r.status, 1, k);
      assert.match(r.stdout, new RegExp(`draft overrides\\[0\\]\\.${k}: is missing`));
    }
    const bad = build(s, { draft: draftWith((d) => (d.overrides = [{ ...say(PAY, s.head), givenAt: "abc1234", by: "me" }, { file: PAY.file }])) });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /draft overrides\[0\]\.givenAt: must be a full commit SHA/);
    assert.match(bad.stdout, /draft overrides\[0\]\.by: isn't a key of the draft format/);
    assert.match(bad.stdout, /draft overrides\[1\]\.test: is missing/);
    const twice = build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head), say(PAY, s.head, "again")])) });
    assert.equal(twice.status, 1);
    assert.match(twice.stdout, /draft overrides\[1\]: is for the same case as overrides\[0\]/);
  });

  // The draft is the only source: nothing comes back on its own.
  test("an override written into the library file itself isn't taken", () => {
    const s = scenario();
    writeLibrary(s, { ...notCompared(s), brokeIt: [{ ...PAY, override: { note: "slipped in", givenAt: s.head, givenOn: ON } }, CSV] });
    assert.equal(build(s).status, 0);
    assert.ok(!("override" in caseOf(libraryOf(s), PAY)));
  });
  test("nothing is carried from the evidence.json already there, even a hand-edited one (R6)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    assert.equal(build(s).status, 0);
    const ev = evidenceOf(s);
    ev.library.brokeIt = ev.library.brokeIt.map((c) => ({ ...c, override: { note: "x", givenAt: s.head, givenOn: ON } }));
    fs.writeFileSync(path.join(s.evidence, "evidence.json"), JSON.stringify(ev));
    const r = build(s);
    assert.equal(r.status, 0, r.stdout);
    assert.ok(!libraryOf(s).brokeIt.some((c) => "override" in c));
    assert.equal(libraryMissing(s).length, 2);
    assert.match(r.stderr, /the owner's override for "lists payments" .* in the evidence\.json already there, isn't applied now: the draft's overrides don't have it/);
  });
  test("the owner takes one back: the orchestrator removes it from the draft, and the rebuild holds the PR back again, saying so (R1)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head), say(CSV, s.head)])) }).status, 0);
    assert.deepEqual(libraryMissing(s), []);
    const r = build(s, { draft: draftWith((d) => (d.overrides = [say(CSV, s.head)])) });
    assert.equal(r.status, 0, r.stdout);
    assert.ok(!("override" in caseOf(libraryOf(s), PAY)));
    assert.match(r.stderr, /the owner's override for "lists payments" \(acceptance\/payments\/list\.spec\.ts\), given at \w{7}, in the evidence\.json already there, isn't applied now: the draft's overrides don't have it/);
    assert.deepEqual(libraryMissing(s).map((m) => m.slice(0, 16)), ['"lists payments"']);
  });
  test("...and after a later commit and library run too (R1b)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(PAY, s.head), say(CSV, s.head)])) }).status, 0);
    const first = s.head;
    newCommit(s);
    writeLibrary(s, notCompared(s));
    assert.equal(build(s, { draft: draftWith((d) => (d.overrides = [say(CSV, first)])) }).status, 0);
    assert.ok(!("override" in caseOf(libraryOf(s), PAY)));
    const ready = runScript("evidence.mjs", ["ready", path.join(s.evidence, "evidence.json"), "--head", s.head], s.dir);
    assert.equal(ready.status, 1);
    assert.match(ready.stdout, /"lists payments" .* fails on this branch and couldn't be compared with main/);
  });
  test("kept in the draft, it holds for a later run where the case still fails un-compared, keeping the commit it was given at", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const draft = draftWith((d) => (d.overrides = [say(PAY, s.head)]));
    assert.equal(build(s, { draft }).status, 0);
    const given = s.head;
    newCommit(s);
    writeLibrary(s, notCompared(s));
    const r = build(s, { draft });
    assert.equal(r.status, 0, r.stdout);
    const lib = libraryOf(s);
    assert.equal(lib.commit, s.head);
    assert.deepEqual(caseOf(lib, PAY).override, { note: "lists payments is another team's", givenAt: given, givenOn: ON });
  });
  test("a lapsed override never comes back: the case passes, the build refuses until it is taken out, and when it fails again the owner is asked again (R9)", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const draft = draftWith((d) => (d.overrides = [say(PAY, s.head)]));
    assert.equal(build(s, { draft }).status, 0);
    // Run 2: the case passes.
    newCommit(s);
    writeLibrary(s, { ...notCompared(s), passed: 5, failed: 1, brokeIt: [CSV] });
    refusedWith(s, draft, /override for "lists payments" .* it didn't fail in this run: take it out of the draft's overrides; if it fails again later and can't be compared, ask the owner again/);
    assert.equal(build(s, { draft: DRAFT }).status, 0);
    // Run 3: it fails again, not compared: it holds the PR back until the
    // owner is asked again.
    newCommit(s);
    writeLibrary(s, notCompared(s));
    const r = build(s, { draft: DRAFT });
    assert.equal(r.status, 0, r.stdout);
    assert.ok(!libraryOf(s).brokeIt.some((c) => "override" in c));
    assert.ok(libraryMissing(s).some((m) => m.startsWith('"lists payments"')));
  });
  test("once a later run compares the case and finds this ticket broke it, the draft's override is refused", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const draft = draftWith((d) => (d.overrides = [say(PAY, s.head)]));
    assert.equal(build(s, { draft }).status, 0);
    newCommit(s);
    writeLibrary(s, { ...notCompared(s), baseCommit: s.base, brokeIt: [{ ...PAY, base: { passed: 3, runs: 3 } }], failed: 1, passed: 5 });
    refusedWith(s, draft, /override for "lists payments" .* so this ticket broke it\. The owner can't override that/);
  });
  test("a library from a compared run with a case relabelled base null (R2): refused as invalid", () => {
    const s = scenario();
    writeLibrary(s, { ...notCompared(s), baseCommit: s.base, brokeIt: [PAY, { ...CSV, base: { passed: 3, runs: 3 } }] });
    refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, s.head)])), /library\.brokeIt\[0\]\.base: is null, but this run compared against the base/);
  });
  test("a library that compared nothing but has already broken or unreliable cases (R16): refused as invalid", () => {
    const s = scenario();
    const X = { file: "acceptance/x/old.spec.ts", test: "was broken before", branch: { passed: 0, runs: 3 }, base: { passed: 0, runs: 3 }, fixTicket: null };
    writeLibrary(s, { ...notCompared(s), passed: 3, failed: 3, brokeIt: [PAY], alreadyBroken: [X], unreliable: [CSV] });
    const r = refusedWith(s, draftWith((d) => (d.overrides = [say(PAY, s.head)])), /library\.alreadyBroken: must be empty when baseCommit is null/);
    assert.match(r.stdout, /library\.unreliable: must be empty when baseCommit is null/);
  });
  test("a re-verify's rebuild (the library kept from the evidence, the draft as it was): the draft's overrides stay", () => {
    const s = scenario();
    writeLibrary(s, notCompared(s));
    const draft = draftWith((d) => (d.overrides = [say(PAY, s.head)]));
    assert.equal(build(s, { draft }).status, 0);
    const old = evidenceOf(s);
    // What reverify does: the evidence's own library section as the library
    // file, the evidence as what's already there, the draft as it is.
    const kept = path.join(s.files, "kept-library.json");
    fs.writeFileSync(kept, JSON.stringify(old.library));
    ageFiles(s.wt);
    const plan = (d) =>
      planBuild({
        draft: d,
        worktree: s.wt,
        evidenceDir: s.evidence,
        acceptanceDir: path.join(s.wt, "acceptance", ".results"),
        sections: { testsFailBefore: path.join(s.files, "tests.json"), changedCases: path.join(s.files, "changed.json"), library: kept },
        existing: old,
        appUrl: [appUrl],
      });
    const withIt = plan(draft);
    assert.deepEqual(withIt.problems, []);
    assert.deepEqual(caseOf(withIt.data.library, PAY).override, old.library.brokeIt[0].override);
    // The draft without it: not applied, though the kept library had it.
    const without = plan(draftWith(() => {}));
    assert.deepEqual(without.problems, []);
    assert.ok(!("override" in caseOf(without.data.library, PAY)));
  });
});

describe("refusals: exit 1, every problem listed, nothing written", () => {
  // Builds once, so evidence.json exists, then breaks something and checks
  // the rebuild leaves the folder exactly as it was.
  function refused(s, opts, ...expected) {
    const before = fs.readdirSync(s.evidence, { recursive: true }).sort();
    const file = path.join(s.evidence, "evidence.json");
    const old = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const r = build(s, opts);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^Not written: \d+ problems?/m);
    for (const re of expected) assert.match(r.stdout, re);
    assert.deepEqual(fs.readdirSync(s.evidence, { recursive: true }).sort(), before, "files were added or removed");
    if (old) assert.ok(fs.readFileSync(file).equals(old), "evidence.json changed");
    return r;
  }

  test("an uncommitted change to a tracked file", () => {
    const s = scenario();
    fs.appendFileSync(path.join(s.wt, "src", "app.mjs"), "// not committed\n");
    refused(s, {}, /has uncommitted changes.*\n.*src\/app\.mjs/);
  });
  test("an untracked file (but not the gitignored library output)", () => {
    const s = scenario();
    assert.equal(build(s).status, 0); // the results under acceptance/.results don't count
    fs.writeFileSync(path.join(s.wt, "acceptance", "refunds", "new.spec.ts"), "");
    refused(s, {}, /uncommitted changes[\s\S]*acceptance\/refunds\/new\.spec\.ts/);
  });
  test("a PASS on a step that failed", () => {
    const steps = GOOD_STEPS.map((x) => (x[0].startsWith("AC 1") ? [x[0], "failed", x[2], x[3]] : x));
    refused(scenario({ steps }), {}, /checklist\[0\]\.evidence\[0\]\.status: the step failed, so the item can't be PASS/);
  });
  test("...which the draft can record as FAIL instead", () => {
    const steps = GOOD_STEPS.map((x) => (x[0].startsWith("AC 1") ? [x[0], "failed", x[2], x[3]] : x));
    const s = scenario({ steps });
    const r = build(s, { draft: draftWith((d) => (d.checklist[0].status = "FAIL")) });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(item(evidenceOf(s), "AC1").checkedAt, s.head);
  });
  test("a step naming an item the draft doesn't have", () => {
    const steps = [...GOOD_STEPS, ["AC 9: something not in the brief", "passed", 5000, 5100]];
    refused(scenario({ steps }), {}, /the step "AC 9: something not in the brief" .* names AC 9, which isn't an item in the draft/);
  });
  test("a web or api item marked PASS that no step checked", () => {
    const steps = GOOD_STEPS.filter((x) => !x[0].startsWith("AC 1"));
    refused(scenario({ steps }), {}, /AC1 is a web item marked PASS, but no acceptance step is labelled "AC1: \.\.\."/);
    refused(scenario(), { without: ["--acceptance"] }, /AC1 is a web item[\s\S]*AC2 is an api item marked PASS/);
  });
  test("...unless a web item was checked by hand", () => {
    const steps = GOOD_STEPS.filter((x) => !x[0].startsWith("AC 1"));
    const s = scenario({ steps });
    const r = build(s, { draft: draftWith((d) => d.checklist[0].evidence.push({ type: "manual", text: "Refunded with a reason through the browser tools; the list showed it." })) });
    assert.equal(r.status, 0, r.stdout);
  });
  test("a draft missing a required key, or with one the draft format doesn't have", () => {
    refused(scenario(), { draft: draftWith((d) => delete d.summary) }, /draft summary: is missing/);
    refused(scenario(), { draft: draftWith((d) => (d.checklist[1].staus = "PASS")) }, /draft checklist\[1\]\.staus: isn't a key/);
    refused(scenario(), { draft: draftWith((d) => d.checklist[1].evidence.push({ type: "acceptance", spec: "x" })) }, /acceptance entries come from the library's results files/);
  });
  test("a cited file that isn't there", () =>
    refused(scenario(), { draft: draftWith((d) => (d.checklist[0].evidence[0].path = "screenshots/missing.png")) }, /screenshots[\\/]missing\.png isn't there \(put it in the evidence folder/));
  test("results from before HEAD (the code changed after the library ran)", () => {
    const s = scenario();
    assert.equal(build(s).status, 0);
    fs.appendFileSync(path.join(s.wt, "src", "app.mjs"), "\nthrow new Error('the app is now broken');\n");
    commitAll(s.wt, "break the app");
    refused(s, {}, /the results for "refunds\/refund-reason\.spec\.ts > a refund records its reason" .* ran at [0-9a-f]{7}, not at HEAD/);
  });
  test("results that don't say which commit they ran at", () => refused(scenario({ main: { commit: undefined } }), {}, /don't say which commit they ran at/));
  test("results run with uncommitted changes", () => refused(scenario({ main: { dirty: true } }), {}, /ran with uncommitted changes/));
  test("results for a spec that isn't in HEAD", () =>
    refused(
      scenario({ extraResults: [{ title: "gone", file: "refunds/gone.spec.ts", steps: [["AC 1: from a spec never committed", "passed", 1, 2]] }] }),
      {},
      /acceptance\/refunds\/gone\.spec\.ts, which isn't in the commit at HEAD/,
    ));
  test("a PASS whose step passed but whose test failed afterwards", () =>
    refused(scenario({ main: { status: "failed" } }), {}, /AC1 is marked PASS, but the test "a refund records its reason" .* failed/));
  test("a test that failed and then passed on a retry", () =>
    refused(
      scenario({ main: { retry: 1 }, extraResults: [{ retry: 0, steps: [["AC 1: the reason shows in the list of issued refunds", "failed", 1200, 1900]] }] }),
      {},
      /failed on an earlier attempt and was retried/,
    ));
  test("a video outside the results folder, or not a .webm", () => {
    const s = scenario({ main: { video: "../../../../outside.webm" } });
    fs.writeFileSync(path.join(s.wt, "outside.webm"), "not from this run"); // four folders up from the test's results
    refused(s, {}, /the video named by .* is outside/);
    const secret = path.join(tmp, "outside-secret.txt");
    fs.writeFileSync(secret, "TOP SECRET");
    const t = scenario({ main: { video: secret.split(path.sep).join("/") } });
    const r = refused(t, {}, /outside-secret\.txt must be \.webm/);
    assert.doesNotMatch(r.stdout, /TOP SECRET/);
  });
  test("a link where the video should be (a junction, which any user can make)", () => {
    const s = scenario();
    const video = path.join(s.out, "refunds-refund-reason-a-refund-records-its-reason-chromium", "video.webm");
    fs.rmSync(video);
    const elsewhere = path.join(s.dir, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, video, "junction");
    refused(s, {}, /the video named by .* is a link; only plain files are copied/);
    fs.unlinkSync(video);
  });
  test("a link where a plain file should be (when this machine can make one)", (t) => {
    const s = scenario();
    const target = path.join(s.dir, "elsewhere.json");
    fs.writeFileSync(target, "{}");
    const link = path.join(s.out, "linked", "acceptance-results.json");
    fs.mkdirSync(path.dirname(link));
    try {
      fs.symlinkSync(target, link, "file");
    } catch (e) {
      return t.skip(`can't make file links here (${e.code})`);
    }
    refused(s, {}, /the results file .*acceptance-results\.json is a link/);
  });
  test("a screenshot to copy in that isn't an image, or a path that leaves the evidence folder", () => {
    const s = scenario();
    const txt = path.join(s.dir, "notes.txt");
    fs.writeFileSync(txt, "x");
    refused(s, { draft: draftWith((d) => Object.assign(d.checklist[0].evidence[0], { path: "screenshots/new.png", from: txt })) }, /notes\.txt must be \.png, \.jpg, \.jpeg/);
    const png = path.join(s.dir, "pic.png");
    fs.writeFileSync(png, "png");
    const escaping = ["shots", "..", "..", "escaped.png"].join(String.fromCharCode(92));
    refused(s, { draft: draftWith((d) => Object.assign(d.checklist[0].evidence[0], { path: escaping, from: png })) }, /isn't a path inside the evidence folder/);
    assert.ok(!fs.existsSync(path.join(s.dir, "escaped.png")));
  });
  test("a library run that isn't in this branch's history (another ticket's), saying how to go on: build without it first, which works", () => {
    const s = scenario();
    git(s.wt, "checkout", "-q", "-b", "other-ticket", "main");
    fs.writeFileSync(path.join(s.wt, "other.txt"), "another ticket\n");
    commitAll(s.wt, "another ticket's work");
    const other = git(s.wt, "rev-parse", "HEAD");
    git(s.wt, "checkout", "-q", "sample-12-refund-reason");
    const lib = path.join(s.files, "library.json");
    fs.writeFileSync(lib, JSON.stringify({ ...s.sections.library, commit: other }));
    refused(
      s,
      {},
      new RegExp(
        `the library ran at ${other.slice(0, 7)}, which isn't in this branch's history \\(another ticket's library\\?\\): build without --library, then the whole library has to run again \\(orchestrator-kit-reverify --whole-library\\)$`,
        "m",
      ),
    );
    const r = build(s, { without: ["--library"] });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  test("every problem at once, not just the first", () => {
    const s = scenario({ steps: [...GOOD_STEPS, ["AC 9: extra", "passed", 1, 2]] });
    fs.appendFileSync(path.join(s.wt, "README.md"), "dirty\n");
    const r = refused(s, { draft: draftWith((d) => (d.checklist[2].evidence = [])) }, /uncommitted/, /AC 9/, /a unit item's PASS needs a "test" entry/);
    assert.match(r.stdout, /^Not written: 4 problems/m);
  });
});

describe("writing", () => {
  test("a copy that fails leaves the old evidence.json and the files it points at as they were", () => {
    const s = scenario();
    assert.equal(build(s).status, 0);
    const files = fs.readdirSync(s.evidence, { recursive: true }).filter((f) => fs.statSync(path.join(s.evidence, f)).isFile());
    const before = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(s.evidence, f))]));
    // A newer run's video, then one of the files to copy goes missing
    // before the copy.
    fs.writeFileSync(path.join(s.out, "refunds-refund-reason-a-refund-records-its-reason-chromium", "video.webm"), "a newer video");
    ageFiles(s.wt);
    const plan = planBuild({ draft: DRAFT, worktree: s.wt, evidenceDir: s.evidence, acceptanceDir: path.join(s.wt, "acceptance", ".results"), existing: evidenceOf(s), appUrl });
    assert.deepEqual(plan.problems, []);
    // The newer video is copied before this file, which is the last.
    const last = plan.copies.at(-1);
    assert.ok(plan.copies.findIndex((c) => c.to.startsWith("videos/")) < plan.copies.length - 1);
    fs.rmSync(last.from);
    assert.throws(() => writeBuild(plan, s.evidence));
    for (const [f, bytes] of Object.entries(before)) assert.ok(fs.readFileSync(path.join(s.evidence, f)).equals(bytes), `${f} changed`);
    assert.deepEqual(fs.readdirSync(s.evidence).filter((f) => f.startsWith(".build-")), []);
  });
});

describe("writing, refused", () => {
  test("a plan that would copy outside the evidence folder writes nothing at all", () => {
    const dir = path.join(tmp, "outside-copy");
    const evidence = path.join(dir, "evidence");
    fs.mkdirSync(evidence, { recursive: true });
    const from = path.join(dir, "a.png");
    fs.writeFileSync(from, "png");
    for (const to of ["../escaped.png", "/abs.png", "shots\\..\\..\\x.png", "c:/x.png", "videos/./x.webm"]) {
      assert.throws(() => writeBuild({ data: {}, copies: [{ from, to: "videos/fine.webm" }, { from, to }] }, evidence), /not a path inside the evidence folder/, to);
      assert.deepEqual(fs.readdirSync(evidence), [], to);
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["a.png", "evidence"]);
  });
});

describe("pieces", () => {
  test("stepItemId reads the id before the colon, only when it looks like one", () => {
    assert.equal(stepItemId("AC 2: CSV has columns"), "AC 2");
    assert.equal(stepItemId("AC2: x"), "AC2");
    assert.equal(stepItemId("R3.1: nested"), "R3.1");
    for (const l of ["Sign in: as the user", "no colon here", "2: a number alone", ": empty"]) assert.equal(stepItemId(l), null, l);
  });
  test("parseDecisions refuses a row without seven columns", () => {
    const problems = [];
    parseDecisions("ts\tphase\tdecision\twhy\tprinciple\tevidence\tresult\n2026-11-30T10:00:00Z\tplan\tonly three\n", problems, "log");
    assert.deepEqual(problems, ["log line 2 has 3 columns, not 7 (ts, phase, decision, why, principle, evidence, result)"]);
  });
  test("draft-format prints the draft's reference page", () => {
    const r = runScript("evidence.mjs", ["draft-format"], tmp);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, DOC);
  });
  test("the verifier's prompt builds with flags the command takes, single-quoted, then checks the file", () => {
    const prompt = fs.readFileSync(path.join(plugin, "agents", "verifier.md"), "utf8");
    const line = /`(orchestrator-kit-evidence build [^`]+)`/.exec(prompt)?.[1];
    assert.ok(line, "no build line");
    const usage = runScript("evidence.mjs", ["--help"], tmp).stdout;
    for (const [, flag, value] of line.matchAll(/(--[a-z-]+) ('[^']*'|\S+)/g)) {
      assert.ok(usage.includes(`${flag} <`) || usage.includes(`[${flag} <`), `${flag} isn't a build flag`);
      assert.match(value, /^'[^']+'$/, `${flag}'s value isn't in single quotes`);
    }
    assert.match(prompt, /`orchestrator-kit-evidence check '<evidence folder>\/evidence\.json'`/);
    assert.match(prompt, /`orchestrator-kit-evidence draft-format`/);
  });
  test("build usage errors exit 2", () => {
    for (const args of [["build"], ["build", "--draft", "x"], ["build", "--draft", "x", "--worktree", "y", "--evidence-dir", "z", "--nope", "1"], ["draft-format", "x"]]) {
      const r = runScript("evidence.mjs", args, tmp);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /Usage:/);
    }
  });
});
