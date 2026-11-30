// node --test tests/
// `orchestrator-kit-evidence build --app-url`: the build refuses results
// from an app that may not run HEAD's code (scripts/app-check.mjs, and "The
// app" in scripts/evidence-build.mjs). Real times and real servers: the
// sample app, started and restarted around a commit, and the acceptance
// results written as the kit's helper writes them, at the moment a run
// would write them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { commitAll, fixtureRepo, git, plugin, runScript, snapshot, tempDir } from "./setup-helpers.mjs";

const DOC = fs.readFileSync(path.join(plugin, "reference", "evidence-draft.md"), "utf8");
const EXAMPLE = JSON.parse(/## A full example\s+```json\n([\s\S]*?)\n```/.exec(DOC)[1]);
const TICKET = "SAMPLE-12";
const SPEC = "refunds/reason.spec.ts";
const TITLE = "a refund records its reason";
const STEP = "AC 1: the reason shows in the list of issued refunds";
// A draft whose one item is checked by the ticket's acceptance case.
const WEB_DRAFT = {
  ticket: TICKET,
  title: "Refund reason",
  base: "main",
  summary: EXAMPLE.summary,
  checklist: [{ id: "AC1", text: "The reason shows in the list of issued refunds", kind: "web", status: "PASS" }],
};
// A draft with no acceptance case at all: one item for the owner.
const OWNER_DRAFT = { ...WEB_DRAFT, checklist: [{ id: "AC1", text: "Support agree the wording", kind: "owner", status: "OWNER CHECK" }] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startApp(dir, started) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: "0" }, windowsHide: true });
    started.push(child);
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the app in ${dir} didn't start: ${out}`));
    }, 15000);
    child.stdout.on("data", (c) => {
      out += c;
      const m = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], port: Number(m[2]), child });
      }
    });
    child.on("exit", () => reject(new Error(`the app in ${dir} exited: ${out}`)));
  });
}
async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await gone;
  }
}
const listening = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

describe("the build and the app the results ran against", () => {
  const tmp = tempDir("orch-kit-build-app-");
  const wt = path.join(tmp, "wt");
  const resultsDir = path.join(wt, "acceptance", ".results");
  const started = [];
  const apps = [];
  const runs = {};
  const evidence = path.join(tmp, "evidence");
  const draftFile = path.join(tmp, "draft.json");
  const ownerDraft = path.join(tmp, "owner-draft.json");

  // The ticket's cases run now: the results folder holds just this run's
  // results (a run empties it first), stamped with HEAD as the helper does.
  // `tag` is the test's tag; startedAt null leaves the start time out.
  // `attempts` (a start time for each) writes the test's retries too, every
  // attempt passing.
  const runCases = ({ tag = `@${TICKET}`, startedAt = new Date().toISOString(), attempts = [startedAt] } = {}) => {
    fs.rmSync(resultsDir, { recursive: true, force: true });
    attempts.forEach((started, retry) => {
      const out = path.join(resultsDir, "test-output", `refunds-reason-a-refund-records-its-reason-chromium${retry ? `-retry${retry}` : ""}`);
      fs.mkdirSync(out, { recursive: true });
      const r = {
        title: TITLE,
        titlePath: [SPEC, TITLE],
        file: SPEC,
        tags: [tag],
        status: "passed",
        retry,
        ...(started === null ? {} : { startedAt: started }),
        videoStartedAt: null,
        video: null,
        commit: git(wt, "rev-parse", "HEAD"),
        dirty: false,
        steps: [{ label: STEP, startMs: 0, endMs: 40, status: "passed" }],
      };
      fs.writeFileSync(path.join(out, "acceptance-results.json"), `${JSON.stringify(r, null, 2)}\n`);
    });
    fs.writeFileSync(path.join(resultsDir, "report.json"), "{}");
  };
  // `orchestrator-kit-evidence build`, with --app-url `url` (left out when
  // undefined); `acceptance: false` leaves --acceptance out.
  const build = (url, { draft = draftFile, dir = evidence, acceptance = true } = {}) =>
    runScript(
      "evidence.mjs",
      [
        "build",
        "--draft",
        draft,
        "--worktree",
        wt,
        "--evidence-dir",
        dir,
        ...(url === undefined ? [] : ["--app-url", url]),
        ...(acceptance ? ["--acceptance", resultsDir] : []),
      ],
      tmp,
    );
  // A build that must be refused, with the evidence folder left as it was.
  const refusedBuild = (name, url) => {
    const before = snapshot(evidence);
    runs[name] = build(url);
    const now = snapshot(evidence);
    runs[`${name}Same`] = JSON.stringify(Object.keys(now)) === JSON.stringify(Object.keys(before)) && Object.entries(before).every(([f, b]) => now[f].equals(b));
  };

  before(async () => {
    fs.mkdirSync(wt);
    fixtureRepo(wt, { commit: false });
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(wt, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(wt, "acceptance", "refunds"));
    fs.writeFileSync(path.join(wt, "acceptance", SPEC), "// the ticket's acceptance case\n");
    commitAll(wt, "sample app and its acceptance library");
    git(wt, "checkout", "-q", "-b", "sample-12-refund-reason");
    fs.writeFileSync(path.join(wt, "acceptance", SPEC), "// the ticket's acceptance case, checking the reason\n");
    commitAll(wt, "test(acceptance): the refund reason");
    fs.mkdirSync(evidence);
    fs.writeFileSync(draftFile, JSON.stringify(WEB_DRAFT, null, 2));
    fs.writeFileSync(ownerDraft, JSON.stringify(OWNER_DRAFT, null, 2));

    // The app is started, then a commit lands: it still runs the old code.
    // The cases run at the new HEAD against it.
    await sleep(1100);
    const old = await startApp(wt, started);
    apps.push(old);
    await sleep(1100);
    fs.writeFileSync(path.join(wt, "src", "reason.mjs"), "export const reason = (r) => r.trim();\n");
    commitAll(wt, "feat: the refund reason");
    runs.oldPid = old.child.pid;
    runCases();
    refusedBuild("stale", old.url);

    // The app restarted after the commit, but the results are still the
    // run against the old one.
    const beforeRestart = new Date().toISOString();
    await stopChild(old.child);
    await sleep(1100);
    const app = await startApp(wt, started);
    apps.push(app);
    runs.appPid = app.child.pid;
    refusedBuild("oldResults", app.url);

    // Results that don't say when they started.
    await sleep(50);
    runCases({ startedAt: null });
    refusedBuild("noStart", app.url);

    // A test retried: its first attempt ran against the old app, its retry
    // against this one (both passed).
    runCases({ attempts: [beforeRestart, new Date().toISOString()] });
    refusedBuild("oldAttempt", app.url);

    // The cases run again against the restarted app: it builds.
    runCases();
    runs.fresh = build(app.url);
    runs.freshData = runs.fresh.status === 0 ? JSON.parse(fs.readFileSync(path.join(evidence, "evidence.json"), "utf8")) : null;

    // Refusals with evidence.json there: each leaves it as it was.
    refusedBuild("missing", undefined);
    refusedBuild("noneWithResults", "none");
    refusedBuild("notLocal", app.url.replace("127.0.0.1", "app.test"));
    // A second process on the same port (on [::1]).
    const other = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${app.port}, "::1", () => console.log("up")).on("error", (e) => { console.log(e.code); process.exit(0); })`], {
      windowsHide: true,
    });
    started.push(other);
    runs.otherSaid = await new Promise((r) => other.stdout.once("data", (c) => r(String(c).trim())));
    runs.otherPid = other.pid;
    if (runs.otherSaid === "up") refusedBuild("two", app.url);
    await stopChild(other);
    // Nothing listening any more.
    await stopChild(app.child);
    refusedBuild("nothing", app.url);

    // A ticket with no acceptance results: none builds, with no
    // --acceptance, or with only another ticket's results there.
    runs.noneEvidence = path.join(tmp, "evidence-none");
    fs.mkdirSync(runs.noneEvidence);
    runs.noneNoAcceptance = build("none", { draft: ownerDraft, dir: runs.noneEvidence, acceptance: false });
    runCases({ tag: "@SAMPLE-3" });
    runs.noneOthers = build("none", { draft: ownerDraft, dir: runs.noneEvidence });
    // And a URL that isn't one is a usage error.
    runs.badUrl = build("not a url");
  });
  after(async () => {
    try {
      await Promise.all(started.map(stopChild));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    for (const a of apps) assert.equal(await listening(a.port), false, `port ${a.port} is still in use`);
  });

  // Refused for that one reason alone.
  const refused = (r, re) => {
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^Not written: 1 problem /m, r.stdout);
    assert.match(r.stdout, re);
  };

  test("an app started before the latest commit: refused, naming its process, nothing written", () => {
    refused(runs.stale, new RegExp(`the app at http://127\\.0\\.0\\.1:\\d+ \\(node(\\.exe)?, pid ${runs.oldPid}\\) was started before the latest commit \\(every commit counts, a commit of acceptance/ too\\); restart it from the worktree, then run the ticket's acceptance cases against it again, then build again`));
    assert.equal(runs.staleSame, true);
  });
  test("the app restarted after the commit, but the results are from the run against the old one: refused", () => {
    refused(runs.oldResults, new RegExp(`the results for "refunds/reason\\.spec\\.ts > ${TITLE}" .* started at .*, before the app at .* \\(node(\\.exe)?, pid ${runs.appPid}\\) started at .*: they ran against an app that has been restarted or replaced since: run the ticket's acceptance cases against it again, then build again`));
    assert.equal(runs.oldResultsSame, true);
  });
  test("a test whose first attempt ran against the old app, and its retry against the new one: refused", () => {
    refused(runs.oldAttempt, /the results for "refunds\/reason\.spec\.ts > a refund records its reason" \(.*chromium\) started at .*, before the app/);
    assert.equal(runs.oldAttemptSame, true);
  });
  test("results that don't say when they started: refused", () => {
    refused(runs.noStart, /don't say when the test started/);
    assert.equal(runs.noStartSame, true);
  });
  test("the app started after the commit and before the cases ran: it builds", () => {
    assert.equal(runs.fresh.status, 0, runs.fresh.stdout + runs.fresh.stderr);
    assert.deepEqual(validateEvidence(runs.freshData), []);
    assert.equal(runs.freshData.commit, git(wt, "rev-parse", "HEAD"));
    assert.equal(runs.freshData.checklist[0].evidence[0].step, STEP);
  });
  test("no --app-url: refused, saying to pass it (or none)", () => {
    refused(runs.missing, /no app given: pass --app-url .* or --app-url none for a ticket with no acceptance results/);
    assert.equal(runs.missingSame, true);
  });
  test("--app-url none while the ticket has acceptance results: refused", () => {
    refused(runs.noneWithResults, /--app-url none is only for a ticket with no acceptance results, but .* has 1 for SAMPLE-12/);
    assert.equal(runs.noneWithResultsSame, true);
  });
  test("an app that isn't on this machine: refused", () => {
    refused(runs.notLocal, /--app-url must be the ticket's app on this machine \(localhost, 127\.0\.0\.1 or \[::1\]\), not app\.test: the build checks/);
    assert.equal(runs.notLocalSame, true);
  });
  test("two processes listening on the app's port: refused, naming both", (t) => {
    if (runs.otherSaid !== "up") return t.skip(`can't listen on [::1] here (${runs.otherSaid})`);
    refused(runs.two, new RegExp(`more than one process is listening on port \\d+ \\(.*pid (${runs.appPid}|${runs.otherPid}); .*pid (${runs.appPid}|${runs.otherPid})\\)`));
    assert.equal(runs.twoSame, true);
  });
  test("nothing listening: refused", () => {
    refused(runs.nothing, /nothing is listening on port \d+ \(http:\/\/127\.0\.0\.1:\d+\): start the ticket's app from the worktree/);
    assert.equal(runs.nothingSame, true);
  });
  test("--app-url none for a ticket with no acceptance results: it builds, with or without other tickets' results", () => {
    assert.equal(runs.noneNoAcceptance.status, 0, runs.noneNoAcceptance.stdout + runs.noneNoAcceptance.stderr);
    assert.equal(runs.noneOthers.status, 0, runs.noneOthers.stdout + runs.noneOthers.stderr);
  });
  test("an --app-url that isn't an http(s) URL or none: a usage error", () => {
    assert.equal(runs.badUrl.status, 2);
    assert.match(runs.badUrl.stderr, /--app-url must be an http\(s\) URL or none, not "not a url"/);
  });
});
