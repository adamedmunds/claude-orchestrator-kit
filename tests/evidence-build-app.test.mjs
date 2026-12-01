// node --test tests/
// `orchestrator-kit-evidence build --app-url`: the build refuses results
// from an app that may not run HEAD's code (scripts/app-check.mjs, and "The
// app" in scripts/evidence-build.mjs). Real times and real servers: an app
// started and restarted around commits, and the acceptance results written
// as the kit's helper writes them, at the moment a run would write them.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { headMovedAt, listenersOn } from "../plugins/orchestrator-kit/scripts/app-check.mjs";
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
// An app: listens on HOST (127.0.0.1 unless given) and PORT (a free one
// unless given), and says where.
const SERVE = `import http from "node:http";
const host = process.env.HOST || "127.0.0.1";
const s = http.createServer((q, r) => r.end("ok"));
s.on("error", (e) => { console.log("error " + e.code); process.exit(1); });
s.listen(Number(process.env.PORT || 0), host, () => console.log("listening on " + s.address().port));
`;
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What the helper records for a server that answered at `a` (an app from
// startApp), as it records it when the test runs: the process listening on
// that address exactly, else the only one listening on the port, else all.
function answeredAt(a) {
  const found = listenersOn(a.port);
  assert.ok(found.listeners, JSON.stringify(found));
  const exact = found.listeners.filter((l) => l.addresses.includes(a.address));
  const pick = exact.length ? exact : found.listeners;
  const proc = (l) => ({ pid: l.pid, name: l.name, started: l.started.toISOString() });
  const who = pick.length === 1 ? { process: proc(pick[0]) } : { processes: pick.map(proc) };
  return { address: a.address, host: a.address, port: a.port, seen: "page", local: true, ...who };
}

// Starts the app in `wt`; `started` collects every child, for after().
function startApp(wt, started, { host = "127.0.0.1", port = 0 } = {}) {
  const script = path.join(path.dirname(wt), "serve.mjs");
  if (!fs.existsSync(script)) fs.writeFileSync(script, SERVE);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: wt, env: { ...process.env, HOST: host, PORT: String(port) }, windowsHide: true });
    started.push(child);
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the app in ${wt} didn't start: ${out}`));
    }, 15000);
    child.stdout.on("data", (c) => {
      out += c;
      const m = /listening on (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        const p = Number(m[1]);
        // `address`: where a client reaches it (an app on :: at 127.0.0.1).
        const address = host === "::" ? "127.0.0.1" : host;
        resolve({ url: address === "::1" ? `http://[::1]:${p}` : `http://${address}:${p}`, port: p, host, address, child });
      } else if (/error/.test(out)) {
        clearTimeout(timer);
        reject(new Error(out.trim()));
      }
    });
    child.on("exit", () => reject(new Error(`the app in ${wt} exited: ${out}`)));
  });
}
async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await gone;
  }
}
const listening = (port, host = "127.0.0.1") =>
  new Promise((resolve) => {
    const s = net.connect(port, host);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
// Every file under `dir`, .git included, dated long ago.
function ageFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) ageFiles(full);
    else if (e.isFile()) fs.utimesSync(full, LONG_AGO, LONG_AGO);
  }
}
// git with GIT_COMMITTER_DATE set to long ago.
function gitLongAgo(dir, ...args) {
  const r = spawnSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_COMMITTER_DATE: LONG_AGO.toISOString(), GIT_AUTHOR_DATE: LONG_AGO.toISOString() },
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// A ticket worktree in `tmp`, with its draft files and evidence folder, and
// the helpers to run its cases and build. `runs` collects what happened.
function ticket(tmp, runs) {
  const wt = path.join(tmp, "wt");
  const resultsDir = path.join(wt, "acceptance", ".results");
  const evidence = path.join(tmp, "evidence");
  const draftFile = path.join(tmp, "draft.json");
  const ownerDraft = path.join(tmp, "owner-draft.json");
  fs.mkdirSync(wt);
  fixtureRepo(wt, { commit: false });
  fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(wt, "acceptance"), { recursive: true });
  fs.mkdirSync(path.join(wt, "acceptance", "refunds"));
  fs.writeFileSync(path.join(wt, "acceptance", SPEC), "// the ticket's acceptance case\n");
  commitAll(wt, "sample app and its acceptance library");
  git(wt, "checkout", "-q", "-b", "sample-12-refund-reason");
  fs.writeFileSync(path.join(wt, "acceptance", SPEC), "// the ticket's acceptance case, checking the reason\n");
  fs.writeFileSync(path.join(wt, "src", "reason.mjs"), "export const reason = (r) => r.trim();\n");
  commitAll(wt, "feat: the refund reason");
  fs.mkdirSync(evidence);
  fs.writeFileSync(draftFile, JSON.stringify(WEB_DRAFT, null, 2));
  fs.writeFileSync(ownerDraft, JSON.stringify(OWNER_DRAFT, null, 2));

  // The ticket's cases run now against `app`: the results folder holds just
  // this run's results (a run empties it first), stamped with HEAD and the
  // app as the helper does. `tag` is the test's tag; startedAt null leaves
  // the start time out; `attempts` (a start time for each) writes the
  // test's retries too, every attempt passing; `apps` are the apps that
  // answered (the base URL's `app` alone unless given); `record` replaces
  // the app record (null leaves it out).
  const runCases = ({ app, apps = [app], tag = `@${TICKET}`, startedAt = new Date().toISOString(), attempts = [startedAt], record } = {}) => {
    const appRecord = record !== undefined ? record : { baseURL: app.url, servers: apps.map(answeredAt) };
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
        ...(appRecord === null ? {} : { app: appRecord }),
        steps: [{ label: STEP, startMs: 0, endMs: 40, status: "passed" }],
      };
      fs.writeFileSync(path.join(out, "acceptance-results.json"), `${JSON.stringify(r, null, 2)}\n`);
    });
    fs.writeFileSync(path.join(resultsDir, "report.json"), "{}");
  };
  // `orchestrator-kit-evidence build`, with --app-url `url` (left out when
  // undefined; a list gives it once for each); `acceptance: false` leaves
  // --acceptance out; `library` adds --library; `env` is added to the
  // environment.
  const build = (url, { draft = draftFile, dir = evidence, acceptance = true, library, env, services = [] } = {}) =>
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
        ...(url === undefined ? [] : [url].flat().flatMap((u) => ["--app-url", u])),
        ...services.flatMap((u) => ["--service-url", u]),
        ...(acceptance ? ["--acceptance", resultsDir] : []),
        ...(library ? ["--library", library] : []),
      ],
      tmp,
      env,
    );
  // A build that must be refused: runs[name] is its output, and
  // runs[name + "Same"] whether the evidence folder was left as it was.
  const refusedBuild = (name, url, opts) => {
    const dir = opts?.dir ?? evidence;
    const before = snapshot(dir);
    runs[name] = build(url, opts);
    const now = snapshot(dir);
    runs[`${name}Same`] = JSON.stringify(Object.keys(now)) === JSON.stringify(Object.keys(before)) && Object.entries(before).every(([f, b]) => now[f].equals(b));
  };
  return { wt, resultsDir, evidence, draftFile, ownerDraft, runCases, build, refusedBuild, tmp };
}

// Refused for that one reason alone (or `n` reasons), with nothing written.
function refused(runs, name, re, n = 1) {
  const r = runs[name];
  assert.ok(r, `${name} didn't run`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^Not written: ${n} problems? `, "m"), r.stdout);
  assert.match(r.stdout, re);
  assert.equal(runs[`${name}Same`], true, `${name} changed the evidence folder`);
}
const built = (r) => assert.equal(r.status, 0, r.stdout + r.stderr);

// Stops every app in after(), and checks their ports are free.
function cleanup(tmp, started, apps) {
  after(async () => {
    try {
      await Promise.all(started.map(stopChild));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    for (const a of apps) assert.equal(await listening(a.port, a.host), false, `port ${a.port} is still in use`);
  });
}

describe("the build and the app the results ran against", () => {
  const tmp = tempDir("orch-kit-build-app-");
  const started = [];
  const apps = [];
  const runs = {};
  let t;
  cleanup(tmp, started, apps);

  before(async () => {
    t = ticket(tmp, runs);
    // The app is started, then a commit lands: it still runs the old code.
    // The cases run at the new HEAD against it.
    await sleep(1100);
    const old = await startApp(t.wt, started);
    apps.push(old);
    await sleep(1100);
    fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
    commitAll(t.wt, "fix: keep the reason short");
    runs.oldPid = old.child.pid;
    t.runCases({ app: old });
    t.refusedBuild("stale", old.url);

    // The app restarted after the commit, but the results are still the
    // run against the old one.
    const beforeRestart = new Date().toISOString();
    await stopChild(old.child);
    await sleep(1100);
    const app = await startApp(t.wt, started, { port: old.port });
    apps.push(app);
    runs.appPid = app.child.pid;
    t.refusedBuild("oldResults", app.url);

    // Results that don't say when they started.
    await sleep(50);
    t.runCases({ app, startedAt: null });
    t.refusedBuild("noStart", app.url);

    // A test retried: its first attempt ran against the old app, its retry
    // against this one (both passed).
    t.runCases({ app, attempts: [beforeRestart, new Date().toISOString()] });
    t.refusedBuild("oldAttempt", app.url);

    // Results from a helper that doesn't record the app, and results that
    // ran against another URL for the same app.
    t.runCases({ app, record: null });
    t.refusedBuild("noRecord", app.url);
    t.runCases({ app, record: { baseURL: app.url, servers: [] } });
    t.refusedBuild("noServers", app.url);
    const answered = answeredAt(app);
    t.runCases({ app, record: { baseURL: `http://localhost:${app.port}`, servers: [answered] } });
    t.refusedBuild("otherBase", app.url);
    // Records that don't name one process for a server: several listened
    // there, none is recorded (an older helper), or the lookup failed.
    const { process: me, ...where } = answered;
    t.runCases({ app, record: { baseURL: app.url, servers: [{ ...where, processes: [me, { pid: 4, name: "System", started: null }] }] } });
    t.refusedBuild("severalListened", app.url);
    t.runCases({ app, record: { baseURL: app.url, servers: [where] } });
    t.refusedBuild("noProcess", app.url);
    t.runCases({ app, record: { baseURL: app.url, servers: [{ ...where, error: "can't list the processes listening on port 1: no lsof" }] } });
    t.refusedBuild("lookupFailed", app.url);
    // Only servers that aren't on this machine answered.
    t.runCases({ app, record: { baseURL: app.url, servers: [{ address: "93.184.215.14", host: "example.com", port: 443, seen: "page", local: false }] } });
    t.refusedBuild("remoteOnly", app.url);
    // A server on this machine with the right process, plus one that isn't:
    // the one that isn't is left out.
    t.runCases({ app, record: { baseURL: app.url, servers: [answered, { address: "93.184.215.14", host: "example.com", port: 443, seen: "page", local: false }] } });
    runs.withRemote = t.build(app.url);
    // A process that isn't the one listening now (same pid, another start).
    t.runCases({ app, record: { baseURL: app.url, servers: [{ ...answered, process: { ...me, started: "2020-01-01T00:00:00.000Z" } }] } });
    t.refusedBuild("otherStart", app.url);

    // The cases run again against the restarted app: it builds. (On macOS
    // and Linux the app's start is read to the second, so a result counts
    // as after it only from the next second: the builds above leave more
    // than a second between the restart and this run.)
    t.runCases({ app });
    runs.fresh = t.build(app.url);
    runs.freshData = runs.fresh.status === 0 ? JSON.parse(fs.readFileSync(path.join(t.evidence, "evidence.json"), "utf8")) : null;

    // Refusals with evidence.json there: each leaves it as it was.
    t.refusedBuild("missing", undefined);
    t.refusedBuild("noneWithResults", "none");
    runs.noneAndUrl = t.build(["none", app.url]);
    t.refusedBuild("notLocal", app.url.replace("127.0.0.1", "app.test"));
    // A listener lookup that fails: no PowerShell (Windows), or no lsof or
    // ss (elsewhere), on the PATH; only git.
    const bin = path.join(tmp, "bin");
    let pathDir;
    if (process.platform === "win32") pathDir = path.dirname(spawnSync("where", ["git"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0]);
    else {
      fs.mkdirSync(bin);
      fs.symlinkSync(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(), path.join(bin, "git"));
      pathDir = bin;
    }
    t.refusedBuild("noLookup", app.url, { env: { PATH: pathDir, Path: pathDir } });
    // A second process on the same port (on [::1]).
    const other = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${app.port}, "::1", () => console.log("up")).on("error", (e) => { console.log(e.code); process.exit(0); })`], {
      windowsHide: true,
    });
    started.push(other);
    runs.otherSaid = await new Promise((r) => other.stdout.once("data", (c) => r(String(c).trim())));
    runs.otherPid = other.pid;
    if (runs.otherSaid === "up") t.refusedBuild("two", app.url);
    await stopChild(other);
    // Nothing listening any more.
    await stopChild(app.child);
    t.refusedBuild("nothing", app.url);

    // A ticket with no acceptance results: none builds, with no
    // --acceptance, or with only another ticket's results there.
    runs.noneEvidence = path.join(tmp, "evidence-none");
    fs.mkdirSync(runs.noneEvidence);
    runs.noneNoAcceptance = t.build("none", { draft: t.ownerDraft, dir: runs.noneEvidence, acceptance: false });
    t.runCases({ app, tag: "@SAMPLE-3", record: null });
    runs.noneOthers = t.build("none", { draft: t.ownerDraft, dir: runs.noneEvidence });
    // And a URL that isn't one is a usage error.
    runs.badUrl = t.build("not a url");
  });

  test("an app started before the latest commit: refused, naming its process, nothing written", () =>
    refused(
      runs,
      "stale",
      new RegExp(
        `the app at http://127\\.0\\.0\\.1:\\d+ \\(node(\\.exe)?, pid ${runs.oldPid}\\) was started before HEAD's log was last written \\(a commit, or git housekeeping such as gc; every commit counts, a commit of acceptance/ too\\); restart it from the worktree, then run the ticket's acceptance cases against it again, or the whole library and classify it again when the build includes --library, then build again`,
      ),
    ));
  test("the app restarted after the commit, but the results are from the run against the old one: refused, for when they ran and for who answered", () => {
    refused(
      runs,
      "oldResults",
      new RegExp(
        `the results for "refunds/reason\\.spec\\.ts > ${TITLE}" .* started at .*, before the app at .* \\(node(\\.exe)?, pid ${runs.appPid}\\) started at .*: they ran against an app that has been restarted or replaced since: run the ticket's acceptance cases against it again`,
      ),
      2,
    );
    assert.match(
      runs.oldResults.stdout,
      new RegExp(`were answered at 127\\.0\\.0\\.1:(\\d+) by node(\\.exe)?, pid ${runs.oldPid}, started at .*, but the process listening on port \\1 now is node(\\.exe)?, pid ${runs.appPid}, started at`),
    );
  });
  test("a record naming several processes on a port, none, or a failed lookup: refused", () => {
    refused(runs, "severalListened", /were answered at 127\.0\.0\.1:\d+, where more than one process listened when the test ran \(node(\.exe)?, pid \d+, started at .*; System, pid 4\), so it isn't clear which answered/);
    refused(runs, "noProcess", /don't record which process answered them at 127\.0\.0\.1:\d+ \(update the repo's acceptance\/_kit\/ from the kit, then re-run\)/);
    refused(runs, "lookupFailed", /can't tell which process answered the results for .* at 127\.0\.0\.1:\d+ \(can't list the processes listening on port 1: no lsof\)/);
  });
  test("results answered only by servers not on this machine: refused", () => refused(runs, "remoteOnly", /none of the servers that answered the results for .* is on this machine \(example\.com:443\)/));
  test("a server not on this machine beside the app: left out, it builds", () => built(runs.withRemote));
  test("the process on the port has the recorded pid but another start time (the pid was reused): refused", () =>
    refused(runs, "otherStart", /started at 2020-01-01T00:00:00\.000Z, but the process listening on port \d+ now is/));
  test("--app-url none with another --app-url: a usage error", () => {
    assert.equal(runs.noneAndUrl.status, 2);
    assert.match(runs.noneAndUrl.stderr, /--app-url none can't be given with another --app-url/);
  });
  test("a test whose first attempt ran against the old app, and its retry against the new one: refused", () =>
    refused(runs, "oldAttempt", /the results for "refunds\/reason\.spec\.ts > a refund records its reason" \(.*chromium\) started at .*, before the app/));
  test("results that don't say when they started: refused", () => refused(runs, "noStart", /don't say when the test started/));
  test("results that don't record the app they ran against: refused, saying to update the helper", () =>
    refused(runs, "noRecord", /don't record which app they ran against \(update the repo's acceptance\/_kit\/ from the kit, then re-run\)/));
  test("results whose record names no server: refused", () => refused(runs, "noServers", /don't record which app they ran against/));
  test("results that ran against another URL: refused", () => refused(runs, "otherBase", /ran against http:\/\/localhost:\d+, not --app-url http:\/\/127\.0\.0\.1:\d+/));
  test("the app started after the commit and before the cases ran: it builds", () => {
    built(runs.fresh);
    assert.deepEqual(validateEvidence(runs.freshData), []);
    assert.equal(runs.freshData.commit, git(t.wt, "rev-parse", "HEAD"));
    assert.equal(runs.freshData.checklist[0].evidence[0].step, STEP);
  });
  test("no --app-url: refused, saying to pass it (or none)", () =>
    refused(runs, "missing", /no app given: pass --app-url .* or --app-url none for a ticket with no acceptance results/));
  test("--app-url none while the ticket has acceptance results: refused", () =>
    refused(runs, "noneWithResults", /--app-url none is only for a ticket with no acceptance results, but .* has 1 for SAMPLE-12/));
  test("an app that isn't on this machine: refused", () =>
    refused(runs, "notLocal", /--app-url must be the ticket's app on this machine \(localhost, 127\.0\.0\.1 or \[::1\]\), not app\.test: the build checks/));
  test("the processes listening can't be listed: refused", () => refused(runs, "noLookup", /can't tell which process is listening on port \d+ \(/));
  test("two processes listening on the app's port: refused, naming both", (tt) => {
    if (runs.otherSaid !== "up") return tt.skip(`can't listen on [::1] here (${runs.otherSaid})`);
    refused(runs, "two", new RegExp(`more than one process is listening on port \\d+ \\(.*pid (${runs.appPid}|${runs.otherPid}); .*pid (${runs.appPid}|${runs.otherPid})\\)`));
  });
  test("nothing listening: refused", () => refused(runs, "nothing", /nothing is listening on port \d+ \(http:\/\/127\.0\.0\.1:\d+\): start the ticket's app from the worktree/));
  test("--app-url none for a ticket with no acceptance results: it builds, with or without other tickets' results", () => {
    built(runs.noneNoAcceptance);
    built(runs.noneOthers);
  });
  test("an --app-url that isn't an http(s) URL or none: a usage error", () => {
    assert.equal(runs.badUrl.status, 2);
    assert.match(runs.badUrl.stderr, /--app-url must be an http\(s\) URL or none, not "not a url"/);
  });
});

describe("code put back without moving HEAD, after the app started", () => {
  const tmp = tempDir("orch-kit-build-app-restore-");
  const started = [];
  const apps = [];
  const runs = {};
  cleanup(tmp, started, apps);

  before(async () => {
    const t = ticket(tmp, runs);
    const appFile = path.join(t.wt, "src", "app.mjs");
    // The app started on an uncommitted change, which is then thrown away.
    await sleep(1100);
    fs.appendFileSync(appFile, "// never committed\n");
    const a = await startApp(t.wt, started);
    apps.push(a);
    git(t.wt, "restore", ".");
    runs.restoreStatus = git(t.wt, "status", "--porcelain");
    t.runCases({ app: a });
    t.refusedBuild("restore", a.url);
    await stopChild(a.child);

    // The app started on the base's code, which is then put back to HEAD's.
    git(t.wt, "restore", "--source=HEAD~1", "--", "src");
    const b = await startApp(t.wt, started);
    apps.push(b);
    git(t.wt, "restore", "--", "src");
    t.runCases({ app: b });
    t.refusedBuild("older", b.url);
    await stopChild(b.child);

    // Restarted after the files were put back; then the verifier rewrites a
    // file of acceptance/ (here, with what HEAD has): that isn't app code.
    await sleep(1100);
    const c = await startApp(t.wt, started);
    apps.push(c);
    await sleep(1100);
    const spec = path.join(t.wt, "acceptance", SPEC);
    fs.writeFileSync(spec, "// being edited\n");
    git(t.wt, "restore", "--", `acceptance/${SPEC}`);
    t.runCases({ app: c });
    runs.acceptanceOnly = t.build(c.url);
  });

  test("an uncommitted change the app started on, thrown away with git restore: refused, naming the file", () => {
    assert.equal(runs.restoreStatus, "");
    refused(runs, "restore", /files git tracks were written after the app at .* started at .*: src\/app\.mjs\. Restart it from the worktree, then run the ticket's acceptance cases against it again.*If the app itself writes one of these as it runs .*verification guide/);
  });
  test("an app started on an older commit's files, put back to HEAD's: refused, naming them", () => refused(runs, "older", /files git tracks were written after .*src\/reason\.mjs/));
  test("files under acceptance/ written after the app started don't count", () => built(runs.acceptanceOnly));
});

// The old app on 127.0.0.1, the new one on the same port on [::1] (as a dev
// server binding "localhost" can), or on :: (every address: 127.0.0.1 still
// goes to the old app, which is bound to it exactly).
for (const [host, where] of [
  ["::1", "[::1]"],
  ["::", "::, every address"],
])
  describe(`one port, the old app on 127.0.0.1 and the new one on ${where}`, () => {
    const tmp = tempDir("orch-kit-build-app-dual-");
    const started = [];
    const apps = [];
    const runs = {};
    cleanup(tmp, started, apps);

    before(async () => {
      const t = ticket(tmp, runs);
      await sleep(1100);
      const old = await startApp(t.wt, started);
      apps.push(old);
      runs.oldPid = old.child.pid;
      await sleep(1100);
      fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
      commitAll(t.wt, "fix: keep the reason short");
      await sleep(1100);
      // The app restarted after the commit, while the old one still runs.
      let fresh;
      try {
        fresh = await startApp(t.wt, started, { host, port: old.port });
      } catch (e) {
        runs.noV6 = e.message;
        return;
      }
      apps.push(fresh);
      runs.freshPid = fresh.child.pid;
      await sleep(1100);
      // The cases go to 127.0.0.1, where the old app answers them.
      t.runCases({ app: old });
      runs.recorded = JSON.parse(
        fs.readFileSync(path.join(t.resultsDir, "test-output", "refunds-reason-a-refund-records-its-reason-chromium", "acceptance-results.json"), "utf8"),
      ).app.servers[0].process?.pid;
      // The old app stopped: one process listens, started after the commit.
      await stopChild(old.child);
      t.refusedBuild("dual", old.url);
    });

    test("the results record the old app, bound to 127.0.0.1 exactly, as the one that answered", (tt) => {
      if (runs.noV6) return tt.skip(`can't listen on ${host} here (${runs.noV6})`);
      assert.equal(runs.recorded, runs.oldPid);
    });
    test("built after the old app stopped, against the new one: refused, naming both", (tt) => {
      if (runs.noV6) return tt.skip(`can't listen on ${host} here (${runs.noV6})`);
      refused(
        runs,
        "dual",
        new RegExp(`were answered at 127\\.0\\.0\\.1:(\\d+) by node(\\.exe)?, pid ${runs.oldPid}, started at .*, but the process listening on port \\1 now is node(\\.exe)?, pid ${runs.freshPid}`),
      );
    });
  });

// An app on another port answered too: reached by an absolute URL, or by a
// redirect from the app at the base URL.
describe("an app on another port", () => {
  const tmp = tempDir("orch-kit-build-app-port-");
  const started = [];
  const apps = [];
  const runs = {};
  cleanup(tmp, started, apps);

  before(async () => {
    const t = ticket(tmp, runs);
    await sleep(1100);
    const oldBackend = await startApp(t.wt, started);
    apps.push(oldBackend);
    runs.oldBackendPort = oldBackend.port;
    await sleep(1100);
    fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
    commitAll(t.wt, "fix: keep the reason short");
    await sleep(1100);
    const app = await startApp(t.wt, started);
    apps.push(app);
    await sleep(1100);
    // The fresh app at the base URL and the old one on another port.
    t.runCases({ app, apps: [app, oldBackend] });
    t.refusedBuild("otherPort", app.url);
    t.refusedBuild("staleSecond", [app.url, oldBackend.url]);
    // The other app restarted after the commit too, and the cases run
    // again: with both URLs it builds; with only the first, refused.
    await stopChild(oldBackend.child);
    await sleep(1100);
    const backend = await startApp(t.wt, started, { port: oldBackend.port });
    apps.push(backend);
    await sleep(1100);
    t.runCases({ app, apps: [app, backend] });
    runs.both = t.build([app.url, backend.url]);
    t.refusedBuild("onlyFirst", app.url);

    // Results that started after the first app but before the second was
    // restarted, answered by the first alone.
    const beforeSecond = new Date().toISOString();
    await stopChild(backend.child);
    await sleep(1100);
    const backend2 = await startApp(t.wt, started, { port: backend.port });
    apps.push(backend2);
    await sleep(1100);
    t.runCases({ app, apps: [app], startedAt: beforeSecond });
    t.refusedBuild("beforeSecond", [app.url, backend2.url]);

    // A tracked file put back after the first app started, then the second
    // restarted: the file counts against the first.
    fs.appendFileSync(path.join(t.wt, "src", "app.mjs"), "// for a moment\n");
    git(t.wt, "restore", "--", "src/app.mjs");
    await stopChild(backend2.child);
    await sleep(1100);
    const backend3 = await startApp(t.wt, started, { port: backend.port });
    apps.push(backend3);
    await sleep(1100);
    t.runCases({ app, apps: [app, backend3] });
    t.refusedBuild("fileBetween", [app.url, backend3.url]);
    runs.appPort = app.port;
  });

  test("results answered on a port that's no --app-url's: refused, naming it", () =>
    refused(runs, "otherPort", new RegExp(`were answered at 127\\.0\\.0\\.1:${runs.oldBackendPort} by node(\\.exe)?, pid \\d+, started at .*, and port ${runs.oldBackendPort} isn't any --app-url's`)));
  test("given as a second --app-url, that app is checked like the first: started before the commit, refused", () =>
    refused(runs, "staleSecond", new RegExp(`the app at http://127\\.0\\.0\\.1:${runs.oldBackendPort} .* was started before HEAD's log was last written`)));
  test("both apps restarted after the commit and both given: it builds", () => built(runs.both));
  test("both restarted, but only the first given: refused", () => refused(runs, "onlyFirst", /isn't any --app-url's/));
  test("results that started before the second app was restarted: refused, naming the second", () =>
    refused(runs, "beforeSecond", new RegExp(`started at .*, before the app at http://127\\.0\\.0\\.1:${runs.oldBackendPort} `)));
  test("a tracked file written after the first app started, before the second: refused, naming the first", () =>
    refused(runs, "fileBetween", new RegExp(`files git tracks were written after the app at http://127\\.0\\.0\\.1:${runs.appPort} .*src/app\\.mjs`)));
});

// A service of a shared local stack (a Supabase gateway, say), started long
// before the ticket's commits and never restarted for them.
describe("a service of the shared local stack (--service-url)", () => {
  const tmp = tempDir("orch-kit-build-app-service-");
  const started = [];
  const apps = [];
  const runs = {};
  cleanup(tmp, started, apps);

  before(async () => {
    const t = ticket(tmp, runs);
    await sleep(1100);
    const service = await startApp(t.wt, started);
    apps.push(service);
    runs.servicePort = service.port;
    await sleep(1100);
    fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
    commitAll(t.wt, "fix: keep the reason short");
    await sleep(1100);
    const app = await startApp(t.wt, started);
    apps.push(app);
    await sleep(1100);
    // The app's page fetches from the service.
    t.runCases({ app, apps: [app, service] });
    t.refusedBuild("notGiven", app.url);
    runs.given = t.build(app.url, { services: [service.url] });
    // Whoever answered on the service's port, it isn't checked: several
    // processes recorded there still build.
    const answered = [answeredAt(app), answeredAt(service)];
    const { process: svc, ...where } = answered[1];
    t.runCases({ app, record: { baseURL: app.url, servers: [answered[0], { ...where, processes: [svc, { pid: 4, name: "System", started: null }] }] } });
    runs.serviceUnclear = t.build(app.url, { services: [service.url] });
    // The ticket's app given as a service: a usage error.
    runs.clash = t.build(app.url, { services: [`http://localhost:${app.port}/rest/v1`] });
    runs.badService = t.build(app.url, { services: ["not a url"] });
    // The build itself refuses one port given as both (reverify passes them
    // through it).
    t.runCases({ app, apps: [app, service] });
    const { planBuild } = await import("../plugins/orchestrator-kit/scripts/evidence-build.mjs");
    runs.planClash = planBuild({
      draft: JSON.parse(fs.readFileSync(t.draftFile, "utf8")),
      worktree: t.wt,
      evidenceDir: t.evidence,
      acceptanceDir: t.resultsDir,
      appUrl: [app.url],
      serviceUrl: [app.url],
    }).problems;
  });

  test("results that reached a service not given: refused, saying to pass it with --service-url", () =>
    refused(runs, "notGiven", new RegExp(`port ${runs.servicePort} isn't any --app-url's or --service-url's .*pass its URL with --service-url`)));
  test("given with --service-url: it builds, though the service started before the commit and before files were written", () => built(runs.given));
  test("the process on a service's port isn't checked", () => built(runs.serviceUnclear));
  test("one port as both --app-url and --service-url, or a --service-url that isn't a URL: a usage error", () => {
    assert.equal(runs.clash.status, 2, runs.clash.stdout + runs.clash.stderr);
    assert.match(runs.clash.stderr, /--app-url http:\/\/127\.0\.0\.1:\d+ and --service-url http:\/\/localhost:\d+\/rest\/v1 name the same port: a service of the shared stack isn't the ticket's app/);
    assert.equal(runs.badService.status, 2);
    assert.match(runs.badService.stderr, /--service-url must be an http\(s\) or ws\(s\) URL, not "not a url"/);
  });
  test("...and the build refuses it too", () => assert.ok(runs.planClash.some((p) => /is given as both --app-url .* and --service-url/.test(p)), runs.planClash.join("\n")));
});

describe("the whole library, run at HEAD", () => {
  const tmp = tempDir("orch-kit-build-app-library-");
  const started = [];
  const apps = [];
  const runs = {};
  cleanup(tmp, started, apps);

  before(async () => {
    const t = ticket(tmp, runs);
    const library = (ranAt) => {
      const f = path.join(tmp, `library-${Date.now()}.json`);
      fs.writeFileSync(
        f,
        JSON.stringify({ commit: git(t.wt, "rev-parse", "HEAD"), baseCommit: null, ranAt, total: 1, passed: 1, failed: 0, ticketFailed: 0, brokeIt: [], alreadyBroken: [], unreliable: [], setAside: 0 }),
      );
      return f;
    };
    // The library ran at HEAD against an app started before the commit;
    // the app was restarted and only the ticket's cases re-run.
    await sleep(1100);
    const stale = await startApp(t.wt, started);
    apps.push(stale);
    await sleep(1100);
    fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
    commitAll(t.wt, "fix: keep the reason short");
    const staleLibrary = library(new Date().toISOString());
    await stopChild(stale.child);
    await sleep(1100);
    const app = await startApp(t.wt, started, { port: stale.port });
    apps.push(app);
    await sleep(1100);
    t.runCases({ app });
    t.refusedBuild("staleLibrary", app.url, { library: staleLibrary });
    // The library run again against the restarted app: it builds.
    runs.freshLibrary = t.build(app.url, { library: library(new Date().toISOString()) });
    // A library run at HEAD, with --app-url none.
    runs.noneEvidence = path.join(tmp, "evidence-none");
    fs.mkdirSync(runs.noneEvidence);
    t.refusedBuild("noneLibrary", "none", { draft: t.ownerDraft, dir: runs.noneEvidence, acceptance: false, library: library(new Date().toISOString()) });
  });

  test("a library run at HEAD that began before the app started: refused", () =>
    refused(runs, "staleLibrary", /the whole library ran at HEAD from .*, before the app at .* started at .*: it ran against an app that has been restarted or replaced since: run the whole library against it again and classify it/));
  test("a library run at HEAD after the app started: it builds", () => built(runs.freshLibrary));
  test("--app-url none with a library run at HEAD: refused (it ran against an app)", () =>
    refused(runs, "noneLibrary", /--app-url none is only for a build with no app checks, but the whole library ran at HEAD/));
});

describe("when HEAD last moved, beyond the reflog's own time", () => {
  const tmp = tempDir("orch-kit-build-app-moved-");
  const started = [];
  const apps = [];
  const runs = {};
  cleanup(tmp, started, apps);

  before(async () => {
    const t = ticket(tmp, runs);
    await sleep(1100);
    const app = await startApp(t.wt, started);
    apps.push(app);
    await sleep(1100);
    // A commit after the app started, whose reflog entry says 2020.
    fs.writeFileSync(path.join(t.wt, "src", "reason.mjs"), "export const reason = (r) => r.trim().slice(0, 200);\n");
    gitLongAgo(t.wt, "add", "-A");
    gitLongAgo(t.wt, "commit", "-q", "-m", "fix: committed long ago, it says");
    runs.reflog = gitLongAgo(t.wt, "reflog", "-1", "--format=%gd", "--date=unix", "HEAD");
    runs.appPid = app.child.pid;
    t.runCases({ app });
    t.refusedBuild("backdated", app.url);
  });

  test("a commit after the app started, its reflog time (and commit date) back-dated: refused as an app started before it", () => {
    assert.match(runs.reflog, new RegExp(`@\\{${LONG_AGO.getTime() / 1000}\\}`));
    refused(runs, "backdated", new RegExp(`\\(node(\\.exe)?, pid ${runs.appPid}\\) was started before HEAD's log was last written`));
  });
  test("the worktree's branch moved from the main checkout (update-ref): HEAD moved then, though its own reflog didn't", () => {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    fixtureRepo(repo, { commit: false });
    gitLongAgo(repo, "add", "-A");
    gitLongAgo(repo, "commit", "-q", "-m", "base");
    const wt = path.join(tmp, "linked");
    gitLongAgo(repo, "worktree", "add", "-q", "-b", "sample-12-x", wt);
    gitLongAgo(repo, "commit", "-q", "--allow-empty", "-m", "on main");
    ageFiles(repo);
    assert.equal(headMovedAt(wt), LONG_AGO.getTime() / 1000);
    gitLongAgo(repo, "update-ref", "refs/heads/sample-12-x", "main");
    const moved = headMovedAt(wt);
    assert.ok(Math.abs(moved - Date.now() / 1000) < 120, `HEAD moved at ${moved}`);
  });
});
