// node --test tests/
// Running the whole library before a PR with one command
// (`orchestrator-kit-reverify --whole-library`). The rules for which run can
// stand for the library at HEAD are tested with hand-made runs (fast); then
// the command runs for real on the sample app in a kit repo, with Playwright,
// the ticket's app and a base app, and the PR gate judges what it wrote.
// Needs Playwright (see findPlaywright in setup-helpers.mjs).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { check } from "../plugins/orchestrator-kit/hooks/command-rules.mjs";
import { loadConfig } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { killTree, parseArgs, runProblem } from "../plugins/orchestrator-kit/scripts/reverify.mjs";
import { commitAll, findPlaywright, fixtureRepo, git, plugin, runScript, script, snapshot, tempDir } from "./setup-helpers.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

describe("arguments for the whole library", () => {
  const base = ["--worktree", "w", "--evidence-dir", "e", "--app-url", "http://127.0.0.1:3100", "--runner", "node-test"];
  const whole = [...base, "--whole-library"];
  const refused = (args, re) => assert.match(parseArgs(args).error ?? "(taken)", re, args.join(" "));
  test("--whole-library, with nothing or something to compare failures with", () => {
    for (const more of [[], ["--use-last-run"], ["--base-url", "none"], ["--migration-slot"], ["--base-url", "http://127.0.0.1:3200", "--base-commit", "origin/main"], ["--workers", "2"]])
      assert.equal(parseArgs([...whole, ...more]).error, undefined, more.join(" "));
  });
  test("--library, and --app-url none, can't be given with it", () => {
    refused([...whole, "--library", "x.json"], /--library can't be given with --whole-library/);
    refused(["--worktree", "w", "--evidence-dir", "e", "--app-url", "none", "--runner", "node-test", "--whole-library"], /--whole-library needs the ticket's app/);
  });
  test("its options are refused without it, but --workers isn't", () => {
    for (const more of [["--use-last-run"], ["--base-url", "none"], ["--base-commit", "main"], ["--migration-slot"]]) refused([...base, ...more], new RegExp(`${more[0]} is only for --whole-library`));
    assert.equal(parseArgs([...base, "--workers", "3"]).opts.workers, 3);
  });
  test("--workers is a whole number, 1 or more", () => {
    for (const bad of ["0", "-1", "1.5", "50%", "x"]) refused([...base, "--workers", bad], /--workers must be a whole number, 1 or more/);
  });
  test("a base app needs its commit, a URL, and to be another app than the ticket's", () => {
    refused([...whole, "--base-url", "http://127.0.0.1:3200"], /--base-commit is required/);
    refused([...whole, "--base-commit", "main"], /give the app too, with --base-url/);
    refused([...whole, "--base-url", "localhost:3200", "--base-commit", "main"], /--base-url must be an http\(s\) URL or none/);
    refused([...whole, "--base-url", "http://localhost:3100/", "--base-commit", "main"], /--base-url is the same app as --app-url/);
  });
});

describe("which run can stand for the whole library at HEAD", () => {
  const url = "http://127.0.0.1:3100";
  const START = "2026-12-29T10:00:00.000Z";
  const at = { sha: A, url, appsStarted: Date.parse(START) - 1000 };
  const result = (extra = {}) => ({ title: "lists refunds", commit: A, dirty: false, app: { baseURL: url }, ...extra });
  const run = ({ argv = [], startTime = START, results = [result()], writtenMs = 1000 } = {}) => ({
    report: { config: { argv: ["node", "cli.js", "test", "--config", "acceptance/playwright.config.ts", ...argv] }, stats: { startTime } },
    reportMs: 2000,
    all: results.map((r) => ({ result: r, writtenMs })),
  });
  test("one whole run at HEAD, started after the app: it can (with --workers too, and with no results files)", () => {
    assert.equal(runProblem(run(), at), null);
    assert.equal(runProblem(run({ argv: ["--workers=2"] }), at), null);
    assert.equal(runProblem(run({ results: [] }), at), null);
  });
  test("any result from another commit, or with uncommitted changes: it can't", () => {
    assert.match(runProblem(run({ results: [result(), result({ commit: B })] }), at), /it ran at bbbbbbb, not at HEAD \(aaaaaaa\)/);
    assert.match(runProblem(run({ results: [result(), result({ dirty: true })] }), at), /it ran with uncommitted changes/);
  });
  test("started before the app, or not saying when: it can't, even when no result names its commit", () => {
    for (const results of [[], [result({ commit: undefined })]]) {
      assert.match(runProblem(run({ results }), { ...at, appsStarted: Date.parse(START) }), /it started at .*, before the ticket's app did/);
      assert.match(runProblem(run({ results, startTime: null }), at), /doesn't say when it started/);
    }
  });
  test("a filtered run, a run against another app, one mixed with a later run's results: it can't", () => {
    assert.match(runProblem(run({ argv: ["--grep", "@ABC-1"] }), at), /isn't a run of the whole library \(it was run with --grep @ABC-1\)/);
    assert.match(runProblem(run({ results: [result({ app: { baseURL: "http://127.0.0.1:3999" } })] }), at), /it ran against http:\/\/127\.0\.0\.1:3999, not http:\/\/127\.0\.0\.1:3100/);
    assert.match(runProblem(run({ writtenMs: 3000 }), at), /a later run started and didn't finish/);
  });
});

// --- the command, for real ---------------------------------------------------

const pw = findPlaywright();
const TICKET = "SAMPLE-12";
const BR = "feat/sample-12-approval";

// The library on main. Each case logs its title and the app it ran against.
// EXPORT_BROKEN breaks one case on every app; FLAKY_DIR makes another fail on
// every other run (it counts its runs there); HANG makes the first one wait.
const LIBRARY_SPEC = `import * as fs from "node:fs";
import * as path from "node:path";
import { test, expect } from "../_kit/ac";

const log = (title: string) => fs.appendFileSync(process.env.LIB_LOG!, title + "\\t" + process.env.ACCEPTANCE_BASE_URL + "\\n");
function claim(): number {
  for (let n = 1; ; n++) {
    try {
      fs.writeFileSync(path.join(process.env.FLAKY_DIR!, String(n)), "", { flag: "wx" });
      return n;
    } catch {}
  }
}

test("the page loads", async ({ page }) => {
  log("the page loads");
  if (process.env.HANG) {
    test.setTimeout(600000);
    await new Promise((r) => setTimeout(r, 540000));
  }
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Refunds", exact: true })).toBeVisible();
});

test("issued refunds are listed", async ({ page }) => {
  log("issued refunds are listed");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Issued refunds" })).toBeVisible({ timeout: 5000 });
});

test("refunds can be exported", async ({ page }) => {
  log("refunds can be exported");
  await page.goto("/");
  if (process.env.EXPORT_BROKEN) throw new Error("no export");
});

test("totals add up", async ({ page }) => {
  log("totals add up");
  await page.goto("/");
  if (process.env.FLAKY_DIR && claim() % 2 === 1) throw new Error("an odd run");
});
`;
const OWN_SPEC = `import { test, expect, ac } from "../_kit/ac";

test("the API refuses over 1000", { tag: "@${TICKET}" }, async ({ page, request }) => {
  await page.goto("/");
  await ac(page, "AC 1: an amount over 1000 is refused", async () => {
    const res = await request.post("/api/refunds", { data: { amount: "1000.01" } });
    expect((await res.json()).error).toBe("Refunds over 1000.00 need a manager's approval");
  });
});
`;
// A file whose cases share a setup step, which fails the first time it runs.
const SETUP_SPEC = `import * as fs from "node:fs";
import { test, expect } from "../_kit/ac";

test.beforeAll(() => {
  const ranBefore = fs.existsSync(process.env.SETUP_RAN!);
  fs.writeFileSync(process.env.SETUP_RAN!, "");
  expect(ranBefore, "the setup step ran before").toBe(true);
});

test("the form has an amount", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByLabel("Amount")).toBeVisible();
});

test("the form has a Refund button", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Refund", exact: true })).toBeVisible({ timeout: 5000 });
});
`;
// The ticket's own case, now after another it depends on, which OWN_BROKEN breaks.
const OWN_SERIAL_SPEC = OWN_SPEC.replace(
  /\n\ntest\(/,
  `

test.describe.configure({ mode: "serial" });

test("the API answers", { tag: "@${TICKET}" }, async ({ request }) => {
  if (process.env.OWN_BROKEN) throw new Error("no answer");
  expect((await request.get("/api/refunds")).ok()).toBe(true);
});

test(`,
);
const UNIT_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAmount } from "../src/refunds.mjs";

test("asks for a manager's approval over 1000", () => {
  assert.equal(parseAmount("1000.01").error, "Refunds over 1000.00 need a manager's approval");
});
`;
const DRAFT = {
  ticket: TICKET,
  title: "Refunds over 1000 need a manager's approval",
  base: "main",
  summary: { what: "Big refunds ask for a manager's approval.", why: "Support asked for it.", scope: "", outOfScope: "", tradeoffs: "" },
  checklist: [
    { id: "AC1", text: "POST /api/refunds with 1000.01 asks for approval", kind: "api", status: "PASS", evidence: [] },
    { id: "AC2", text: "Amounts over 1000 ask for approval", kind: "unit", status: "PASS", evidence: [{ type: "test", file: "test/limit.test.mjs", name: "asks for a manager's approval over 1000" }] },
  ],
  review: { rounds: 1, fixed: [], notes: [] },
};
const BRIEF = "# SAMPLE-12\n\n## Done checklist\n\n- AC1 (api): POST /api/refunds with 1000.01 asks for approval\n- AC2 (unit): Amounts over 1000 ask for approval\n";
const FILE = "acceptance/refunds/library.spec.ts";
const SETUP_FILE = "acceptance/refunds/setup.spec.ts";

function startApp(dir, started) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: "0" } });
    started.push(child);
    let out = "";
    const timer = setTimeout(() => (child.kill(), reject(new Error(`the app in ${dir} didn't start: ${out}`))), 60000);
    child.stdout.on("data", (c) => {
      out += c;
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], child });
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

describe("the whole library, run with Playwright on the sample app", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-reverify-library-");
  const repo = path.join(tmp, "repo");
  const wt = path.join(repo, ".claude", "worktrees", "sample-12");
  const notes = path.join(repo, "docs", "agents", "runs", "sample-12-approval");
  const evidence = path.join(notes, "evidence");
  const configFile = path.join(repo, ".claude", "orchestrator-kit.json");
  const logFile = path.join(tmp, "library.log");
  const flakyDir = path.join(tmp, "flaky");
  const env = { ACCEPTANCE_BANNER_MS: "0", LIB_LOG: logFile, SETUP_RAN: path.join(tmp, "setup-ran") };
  const broken = { EXPORT_BROKEN: "1", FLAKY_DIR: flakyDir };
  const report = path.join(wt, "acceptance", ".results", "report.json");
  const started = [];
  const sha = {};
  const runs = {};
  let app, baseApp;

  const read = (dir = evidence, name = "evidence.json") => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const edit = (dir, name, fn) => {
    const d = read(dir, name);
    fn(d);
    fs.writeFileSync(path.join(dir, name), JSON.stringify(d, null, 2));
  };
  // The app, (re)started in a later second than the last commit.
  const restartApp = async () => {
    if (app) await stopChild(app.child);
    await sleep(1100);
    app = await startApp(wt, started);
    await sleep(1100); // ps gives whole seconds on macOS and Linux
  };
  const commit = async (message, rel, text) => {
    fs.writeFileSync(path.join(wt, rel), text);
    commitAll(wt, message);
    await restartApp();
    return git(wt, "rev-parse", "HEAD");
  };
  const args = (dir, more) => ["--worktree", wt, "--evidence-dir", dir, "--app-url", app.url, "--runner", "node-test", ...more];
  // Runs the command; the answer also has what it left in the evidence folder
  // before and after, and the library cases it ran, as [title, app URL].
  const lines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) : []);
  const reverify = (more, { dir = evidence, extraEnv = {} } = {}) => {
    const from = lines().length;
    const beforeRun = snapshot(dir);
    const reportBefore = fs.readFileSync(report);
    const r = runScript("reverify.mjs", args(dir, more), wt, { ...env, ...extraEnv });
    return { ...r, before: beforeRun, after: snapshot(dir), ran: lines().slice(from).map((l) => l.split("\t")), sameReport: fs.readFileSync(report).equals(reportBefore) };
  };
  const createPr = () => check(`gh pr create --base main --head ${BR} --title t --body-file b.md`, repo, false, loadConfig(repo), 0, repo, { openPr: () => null }) ?? { decision: "allow", reason: "" };
  const base = () => ["--base-url", baseApp.url, "--base-commit", "main"];

  // The verifier's part: running the ticket's own cases, its two checks and
  // the build. Each returns what ran last.
  const [tfb, cc] = ["tfb.json", "cc.json"].map((f) => path.join(tmp, f));
  const { NODE_TEST_CONTEXT, ...rest } = process.env;
  const runOwn = () => {
    const cli = path.join(tmp, "node_modules", "@playwright", "test", "cli.js");
    const r = spawnSync(process.execPath, [cli, "test", "--config", "acceptance/playwright.config.ts", "--grep", `@${TICKET}`], { cwd: wt, encoding: "utf8", env: { ...rest, ...env, ACCEPTANCE_BASE_URL: app.url } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  const runChecks = () => {
    for (const [name, a] of [
      ["prove-tests.mjs", ["--worktree", wt, "--base", "main", "--runner", "node-test", "--out", tfb]],
      ["changed-cases.mjs", ["--worktree", wt, "--base", "main", "--out", cc]],
    ]) {
      const r = runScript(name, a, wt);
      assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`);
    }
  };
  const build = (more = []) =>
    runScript(
      "evidence.mjs",
      ["build", "--draft", path.join(evidence, "draft.json"), "--worktree", wt, "--evidence-dir", evidence, "--app-url", app.url, "--acceptance", path.dirname(report), "--tests-fail-before", tfb, "--changed-cases", cc, ...more],
      wt,
    );

  before(async () => {
    for (const pkg of ["@playwright", "playwright", "playwright-core"]) fs.cpSync(path.join(pw.nodeModules, pkg), path.join(tmp, "node_modules", pkg), { recursive: true });
    fs.mkdirSync(flakyDir);
    fs.mkdirSync(repo);
    fixtureRepo(repo, { commit: false });
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(repo, "acceptance"), { recursive: true });
    fs.writeFileSync(path.join(repo, "acceptance", ".gitignore"), ".results/\n");
    fs.mkdirSync(path.join(repo, "acceptance", "refunds"));
    fs.writeFileSync(path.join(repo, ...FILE.split("/")), LIBRARY_SPEC);
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.copyFileSync(path.join(plugin, "templates", "orchestrator-kit.json"), configFile);
    fs.appendFileSync(path.join(repo, ".gitignore"), "\n.claude/worktrees/\ndocs/agents/\n");
    commitAll(repo, "sample app and its acceptance library");
    baseApp = await startApp(repo, started);

    // The ticket, built and verified at A: its evidence has no library run.
    git(repo, "worktree", "add", "-q", "-b", BR, wt);
    const src = path.join(wt, "src", "refunds.mjs");
    fs.writeFileSync(src, fs.readFileSync(src, "utf8").replace("need a manager", "need a manager's approval"));
    fs.writeFileSync(path.join(wt, "acceptance", "refunds", "limit.spec.ts"), OWN_SPEC);
    sha.A = await commit("ask for approval over 1000", "test/limit.test.mjs", UNIT_TEST);
    runOwn();
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(notes, "brief.md"), BRIEF);
    fs.writeFileSync(path.join(evidence, "draft.json"), JSON.stringify(DRAFT, null, 2));
    runChecks();
    const first = build();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    runs.gateBefore = createPr();
    // A ticket with no acceptance cases of its own.
    const noCases = path.join(tmp, "evidence-no-cases");
    fs.cpSync(evidence, noCases, { recursive: true });
    for (const f of ["evidence.json", "draft.json"])
      edit(noCases, f, (d) => {
        d.ticket = "SAMPLE-34";
        d.checklist = d.checklist.filter((i) => i.id !== "AC1");
      });

    // A, where everything passes.
    runs.filtered = reverify(["--whole-library", "--use-last-run"]); // the last run is the ticket's cases only
    runs.pass = reverify(["--whole-library", "--workers", "2"]);
    runs.passWorkers = JSON.parse(fs.readFileSync(report, "utf8")).config.argv;
    runs.passData = read();
    runs.passLibrary = read(evidence, "library.json");
    runs.passGate = createPr();
    runs.passDeadBase = reverify(["--whole-library", "--use-last-run", "--base-url", "http://127.0.0.1:9", "--base-commit", "main"]);
    runs.noCases = reverify(["--whole-library"], { dir: noCases });
    runs.noCasesData = read(noCases);
    const config = fs.readFileSync(configFile, "utf8");
    fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(config), acceptance: false }));
    runs.noLibrary = reverify(["--whole-library"]);
    fs.writeFileSync(configFile, config);
    await restartApp();
    runs.beforeApp = reverify(["--whole-library", "--use-last-run"]);

    // B, a harmless commit: the last run was at A.
    sha.B = await commit("docs: a note", "README.md", "# sample app\n\nA note.\n");
    runs.olderCommit = reverify(["--whole-library", "--use-last-run"]);
    runs.ownOnly = reverify([]);
    runs.olderGate = createPr();

    // C breaks a page; two more cases fail for other reasons.
    const page = fs.readFileSync(path.join(wt, "src", "app.mjs"), "utf8");
    sha.C = await commit("rename the heading", "src/app.mjs", page.replace("<h2>Issued refunds</h2>", "<h2>Refunds so far</h2>"));
    runs.urlC = app.url;
    runs.noBase = reverify(["--whole-library"], { extraEnv: broken });
    runs.noBaseGate = createPr();
    runs.deadBase = reverify(["--whole-library", "--use-last-run", "--base-url", "http://127.0.0.1:9", "--base-commit", "main"], { extraEnv: broken });
    const copy = (name) => {
      fs.cpSync(evidence, path.join(tmp, name), { recursive: true });
      return path.join(tmp, name);
    };
    runs.baseNone = reverify(["--whole-library", "--use-last-run", "--base-url", "none"], { dir: copy("evidence-none"), extraEnv: broken });
    runs.slot = reverify(["--whole-library", "--use-last-run", "--migration-slot"], { dir: copy("evidence-slot"), extraEnv: broken });
    runs.sorted = reverify(["--whole-library", "--use-last-run", ...base()], { extraEnv: broken });
    runs.sortedData = read();
    runs.sortedLibrary = read(evidence, "library.json");

    // The same, with a loader and other settings in NODE_OPTIONS. One of them
    // logs every Node process started: its arguments and its NODE_OPTIONS.
    // The loader does nothing: only who gets it matters here.
    const loader = path.join(wt, "node_modules", "ts-node");
    fs.mkdirSync(loader, { recursive: true });
    fs.writeFileSync(path.join(loader, "register.js"), "");
    const nodeLog = path.join(tmp, "node.log");
    const recorder = path.join(tmp, "record.cjs");
    fs.writeFileSync(recorder, 'require("fs").appendFileSync(process.env.NODE_LOG, JSON.stringify({ args: [...process.execArgv, ...process.argv.slice(1)], options: process.env.NODE_OPTIONS }) + "\\n");\n');
    runs.kept = `--max-old-space-size=3000 --require "${recorder.replace(/\\/g, "/")}"`;
    runs.given = `${runs.kept} -r ts-node/register`;
    const loaderFlaky = path.join(tmp, "flaky-loader");
    fs.mkdirSync(loaderFlaky);
    runs.loader = reverify(["--whole-library", ...base()], { dir: copy("evidence-loader"), extraEnv: { ...broken, FLAKY_DIR: loaderFlaky, NODE_LOG: nodeLog, NODE_OPTIONS: runs.given } });
    runs.loaderStarted = fs.readFileSync(nodeLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

    // Stopped while the library runs.
    const from = lines().length;
    runs.stopBefore = snapshot(evidence);
    const child = spawn(process.execPath, [script("reverify.mjs"), ...args(evidence, ["--whole-library", "--workers", "1"])], { cwd: wt, env: { ...rest, ...env, HANG: "1" }, windowsHide: true });
    started.push(child);
    const exited = new Promise((r) => child.once("exit", r));
    for (let i = 0; i < 2400 && lines().length === from && child.exitCode === null; i++) await sleep(100);
    runs.stopRan = lines().slice(from);
    if (process.platform === "win32") killTree({ pid: child.pid, exited: false });
    else child.kill("SIGTERM");
    await exited;
    runs.stopAfter = snapshot(evidence);
    runs.afterStop = reverify(["--whole-library", "--use-last-run", ...base()]);

    // D mends that page and breaks the form, which only a case behind a setup
    // step checks. That step fails once, in the library's run.
    fs.writeFileSync(path.join(wt, ...SETUP_FILE.split("/")), SETUP_SPEC);
    fs.writeFileSync(path.join(wt, "acceptance", "refunds", "limit.spec.ts"), OWN_SERIAL_SPEC);
    sha.D = await commit("rename the button", "src/app.mjs", page.replace(">Refund</button>", ">Send</button>"));
    runs.setup = reverify(["--whole-library", ...base()]);
    runs.setupData = read();
    // Then the ticket's own case is the one that is never reached.
    const unreached = copy("evidence-unreached");
    runs.ownUnreached = reverify(["--whole-library", "--base-url", "none"], { dir: unreached, extraEnv: { OWN_BROKEN: "1" } });
    runs.ownUnreachedData = read(unreached);

    // E mends the page and the form, and one case is unreliable. The verifier
    // tags it, with its fix ticket and reason in the draft, and the
    // orchestrator restarts the app and runs the library again at F.
    await commit("mend the button", "src/app.mjs", page);
    const flaky = { FLAKY_DIR: path.join(tmp, "flaky-again") };
    fs.mkdirSync(flaky.FLAKY_DIR);
    runs.unreliable = reverify(["--whole-library", ...base()], { extraEnv: flaky });
    sha.F = await commit("test(acceptance): set aside the totals case", FILE, LIBRARY_SPEC.replace('test("totals add up", async', 'test("totals add up", { tag: "@flaky" }, async'));
    runChecks();
    edit(evidence, "draft.json", (d) => (d.followUps = [{ title: `Fix totals add up (${FILE}): unreliable`, kind: "fix", status: "draft", key: null, url: null }]));
    const noReason = copy("evidence-no-reason");
    const { file, test: title, change } = JSON.parse(fs.readFileSync(cc, "utf8")).flagged[0];
    edit(evidence, "draft.json", (d) => (d.reasons = [{ file, test: title, change, reason: "It failed 1 run in 2 on main too: a fix ticket is drafted." }]));
    runs.tagged = reverify(["--whole-library"], { extraEnv: flaky });
    runs.taggedData = read();
    runs.taggedGate = createPr();
    runs.taggedNoReason = reverify(["--whole-library", "--use-last-run"], { dir: noReason, extraEnv: flaky });

    // The app is restarted with no new commit, then the draft changes.
    await restartApp();
    runs.restarted = reverify([]);
    edit(evidence, "draft.json", (d) => (d.checklist[1].text = "Amounts over 1000 ask for a manager's approval"));
    runs.newDraft = reverify(["--whole-library"]);
    runOwn();
    runs.buildWithLibrary = build(["--library", path.join(evidence, "library.json")]);
    runs.buildWithout = build();
    runs.wayOut = reverify(["--whole-library"]);
    runs.wayOutData = read();
  });
  after(async () => {
    await Promise.all(started.map(stopChild));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const exit = (r, status) => assert.equal(r.status, status, r.stdout + r.stderr);
  const untouched = (r) => assert.deepEqual(r.after, r.before, "the evidence folder changed");
  const has = (text, line) => assert.ok(text.split(/\r?\n/).includes(line), `no line ${JSON.stringify(line)} in:\n${text}`);

  test("every case passes: one command, with no base app, and the PR can open", () => {
    assert.equal(runs.gateBefore.decision, "deny");
    exit(runs.pass, 0);
    has(runs.pass.stdout, `Ready for a PR at ${sha.A.slice(0, 7)}.`);
    has(runs.pass.stdout, `The whole library at ${sha.A.slice(0, 7)}: 5 of 5 passed, 0 failed (0 of them this ticket's own), 0 set aside as @flaky.`);
    assert.deepEqual(validateEvidence(runs.passData), []);
    assert.deepEqual([runs.passData.commit, runs.passData.library.commit, runs.passData.library.total], [sha.A, sha.A, 5]);
    assert.deepEqual(runs.passGate, { decision: "allow", reason: "" });
  });
  test("...with the ticket's own results from the same run, which ran each case once", () => {
    assert.equal(runs.passData.checklist[0].evidence[0].type, "acceptance");
    assert.deepEqual(runs.pass.ran.map(([t]) => t).sort(), ["issued refunds are listed", "refunds can be exported", "the page loads", "totals add up"]);
  });
  test("...library.json is the section in the evidence; --workers reached Playwright", () => {
    assert.deepEqual(runs.passLibrary, runs.passData.library);
    assert.ok(runs.passWorkers.includes("--workers=2"), runs.passWorkers.join(" "));
  });
  test("every case passes and a base app that isn't running is given: it isn't needed", () => {
    exit(runs.passDeadBase, 0);
    assert.deepEqual(runs.passDeadBase.ran, []);
  });
  test("a ticket with no acceptance cases of its own: the library runs, and the evidence is ready", () => {
    exit(runs.noCases, 0);
    assert.equal(runs.noCases.ran.length, 4);
    assert.match(runs.noCases.stdout, /^Ready for a PR at /m);
    assert.equal(runs.noCasesData.library.total, 5);
  });
  test('a repo with "acceptance": false: refused before anything runs', () => {
    exit(runs.noLibrary, 1);
    assert.match(runs.noLibrary.stderr, /this repo has no acceptance library/);
    assert.deepEqual(runs.noLibrary.ran, []);
    untouched(runs.noLibrary);
  });

  const outside = ["issued refunds are listed", "refunds can be exported", "totals add up"];
  test("cases fail and nothing says what to compare with: exit 3, nothing written, each case named, and what to run next", () => {
    exit(runs.noBase, 3);
    untouched(runs.noBase);
    for (const t of outside) has(runs.noBase.stdout, `  - "${t}" (${FILE})`);
    assert.doesNotMatch(runs.noBase.stdout, /"the page loads"/);
    assert.match(runs.noBase.stdout, /start the base app, then run the same command again with:\n {2}--use-last-run --base-url '<the base app's URL>' --base-commit 'main'/);
    assert.equal(runs.noBase.ran.length, 4, "a case was re-run");
    assert.equal(runs.noBaseGate.decision, "deny");
  });
  test("then the base app doesn't answer: refused, nothing written, and the run is still there to use", () => {
    exit(runs.deadBase, 1);
    assert.match(runs.deadBase.stderr, /nothing answers at http:\/\/127\.0\.0\.1:9 \(the base app\)[\s\S]*The library's run is kept.*--use-last-run/);
    untouched(runs.deadBase);
  });
  test("then with the base app: it finishes from the same run, re-running only the failures and the two checks of the base", () => {
    exit(runs.sorted, 0);
    assert.ok(runs.sorted.sameReport, "the library ran again");
    const count = (t, url) => runs.sorted.ran.filter(([x, u]) => x === t && u === url).length;
    assert.deepEqual([count("the page loads", runs.urlC), count("the page loads", baseApp.url)], [0, 1]);
    for (const t of outside) assert.deepEqual([t, count(t, runs.urlC), count(t, baseApp.url)], [t, 3, 3]);
  });
  test("...and says of each failure what it does on the base, which to tag, and which need a fix ticket", () => {
    const { stdout } = runs.sorted;
    has(stdout, `The whole library at ${sha.C.slice(0, 7)}: 2 of 5 passed, 3 failed (0 of them this ticket's own), 0 set aside as @flaky.`);
    has(stdout, `  - "issued refunds are listed" (${FILE}): passes on main, so this ticket broke it`);
    has(stdout, `  - "refunds can be exported" (${FILE}): also fails on main, so it was already broken`);
    assert.match(stdout, /- "totals add up" \(.*\): unreliable: re-run, it passed [12] of 3 times here and [12] of 3 on main/);
    assert.match(stdout, /Tag @flaky \(1\):\n {2}- "totals add up" \(.*\)\nNeeds a fix ticket \(2\):\n {2}- "refunds can be exported" \(.*\)\n {2}- "totals add up"/);
    assert.match(stdout, /Not ready for a PR at \w{7}:\n {2}- this ticket broke "issued refunds are listed"/);
  });
  test("...and writes the sorted section to the evidence and library.json", () => {
    const l = runs.sortedData.library;
    assert.deepEqual(validateEvidence(runs.sortedData), []);
    assert.equal(l.commit, sha.C);
    assert.deepEqual([l.brokeIt, l.alreadyBroken, l.unreliable].map((k) => k.map((c) => c.test)), outside.map((t) => [t]));
    assert.deepEqual(runs.sortedLibrary, l);
  });
  test("a TypeScript loader in NODE_OPTIONS: no Playwright run gets it, every one gets the rest, and the unit tests get all of it", () => {
    exit(runs.loader, 0);
    assert.doesNotMatch(runs.loader.stderr, /tests-fail-before check didn't run/);
    const started = (arg) => runs.loaderStarted.filter((p) => p.args.includes(arg));
    const playwright = runs.loaderStarted.filter((p) => /[\\/](@playwright|playwright)[\\/]/.test(p.args.join(" ")));
    // The library's run, its listing, and the re-runs on both apps.
    assert.ok(started("--list").length && started("--repeat-each=3").length > 1 && playwright.some((p) => p.args.includes("test") && !p.args.includes("--reporter=json")));
    assert.deepEqual([...new Set(playwright.map((p) => p.options))], [runs.kept]);
    assert.ok(started("--test").length);
    assert.deepEqual([...new Set(started("--test").map((p) => p.options))], [runs.given]);
  });
  test("...and it says so once", () => {
    assert.equal(runs.loader.stderr.match(/ts-node/g)?.length, 1, runs.loader.stderr);
    assert.doesNotMatch(runs.sorted.stderr, /NODE_OPTIONS/);
  });
  test("--base-url none and --migration-slot: rebuilt, each failure counted as this ticket's, saying why it couldn't be compared", () => {
    for (const [r, why] of [[runs.baseNone, "no base app was given"], [runs.slot, "this ticket holds the migration slot"]]) {
      exit(r, 0);
      for (const t of outside) assert.ok(r.stdout.includes(`"${t}" (${FILE}): couldn't be compared with main (${why});`), r.stdout);
      assert.ok(r.ran.every(([, u]) => u === runs.urlC), "something ran against the base");
    }
  });

  const cantUse = (r, why) => {
    exit(r, 1);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /The library has to run again: run this again without --use-last-run/);
    assert.deepEqual(r.ran, []);
    untouched(r);
  };
  test("--use-last-run refuses a filtered run", () => cantUse(runs.filtered, /it isn't a run of the whole library \(it was run with --grep /));
  test("--use-last-run refuses a run made at an older commit", () => cantUse(runs.olderCommit, new RegExp(`it ran at ${sha.A.slice(0, 7)}, not at HEAD \\(${sha.B.slice(0, 7)}\\)`)));
  test("--use-last-run refuses a run from before the app started", () => cantUse(runs.beforeApp, /it started at .*, before the ticket's app did/));
  test("the PR gate refuses a branch whose library ran at an older commit", () => {
    exit(runs.ownOnly, 0);
    assert.equal(runs.olderGate.decision, "deny");
    assert.ok(runs.olderGate.reason.includes(`last ran at commit ${sha.A.slice(0, 7)}, not the latest commit`), runs.olderGate.reason);
  });

  test("stopped while the library runs: the earlier evidence is unchanged, and the run that was cut short can't be used", () => {
    assert.deepEqual(runs.stopRan.map((l) => l.split("\t")[0]), ["the page loads"], "it wasn't running the library when it was stopped");
    assert.deepEqual(runs.stopAfter, runs.stopBefore);
    exit(runs.afterStop, 1);
    assert.match(runs.afterStop.stderr, /can't be used/);
    untouched(runs.afterStop);
  });

  test("a setup step fails once, so the case after it never runs: that case is re-run and sorted too, and the ticket that broke it can't open a PR", () => {
    exit(runs.setup, 0);
    has(runs.setup.stdout, `  - "the form has a Refund button" (${SETUP_FILE}): passes on main, so this ticket broke it`);
    assert.doesNotMatch(runs.setup.stdout, /^Ready for a PR/m);
    const l = runs.setupData.library;
    assert.deepEqual([l.commit, l.total, l.passed, l.failed], [sha.D, 8, 6, 2]);
    assert.deepEqual([l.brokeIt, l.alreadyBroken, l.unreliable].map((k) => k.map((c) => c.test)), [["the form has a Refund button"], [], ["the form has an amount"]]);
  });
  test("one of the ticket's own cases never runs, because the one before it failed: its item fails, and both count as the ticket's failures", () => {
    exit(runs.ownUnreached, 0);
    const item = runs.ownUnreachedData.checklist.find((i) => i.id === "AC1");
    assert.deepEqual([item.status, item.checkedAt], ["FAIL", sha.D]);
    assert.match(item.note, /the acceptance test "the API refuses over 1000" .* didn't run/);
    assert.equal(runs.ownUnreachedData.library.ticketFailed, 2);
    has(runs.ownUnreached.stdout, '  - "the API refuses over 1000" (acceptance/refunds/limit.spec.ts)');
  });

  test("an unreliable case is tagged and committed, with its reason and fix ticket in the draft: the next whole run is ready for a PR", () => {
    exit(runs.unreliable, 0);
    assert.match(runs.unreliable.stdout, /Tag @flaky \(1\):\n {2}- "totals add up" /);
    exit(runs.tagged, 0);
    has(runs.tagged.stdout, `Ready for a PR at ${sha.F.slice(0, 7)}.`);
    has(runs.tagged.stdout, `The whole library at ${sha.F.slice(0, 7)}: 7 of 7 passed, 0 failed (0 of them this ticket's own), 1 set aside as @flaky.`);
    assert.deepEqual(runs.taggedData.followUps.map((f) => f.title), [`Fix totals add up (${FILE}): unreliable`]);
    assert.deepEqual(runs.taggedGate, { decision: "allow", reason: "" });
  });
  test("...and without the reason it isn't", () => {
    exit(runs.taggedNoReason, 0);
    assert.match(runs.taggedNoReason.stdout, /^Not ready for a PR at \w{7}:\n {2}- an existing acceptance check changed with no reason given: .*"totals add up"/m);
  });

  test("the app is restarted after the library ran at HEAD, and the draft changes: the build with that library refuses, and says how to go on", () => {
    exit(runs.newDraft, 1);
    assert.match(runs.newDraft.stderr, /the draft isn't what evidence\.json was built from .*the verifier builds the evidence from the new draft first/);
    exit(runs.buildWithLibrary, 1);
    assert.match(runs.buildWithLibrary.stdout, /the whole library ran at HEAD from .*, before the app .*: build without --library, then .*orchestrator-kit-reverify --whole-library/);
  });
  test("...which works: built without --library, --whole-library takes the evidence, and it is ready for a PR", () => {
    exit(runs.buildWithout, 0);
    exit(runs.wayOut, 0);
    assert.equal(runs.wayOutData.library.commit, sha.F);
    has(runs.wayOut.stdout, `Ready for a PR at ${sha.F.slice(0, 7)}.`);
  });
  test("a re-verify in that state, with no new draft, says only to run the whole library again", () => {
    exit(runs.restarted, 1);
    assert.match(runs.restarted.stderr, /the whole library ran at HEAD from .*the whole library has to run again \(orchestrator-kit-reverify --whole-library\)/);
    assert.doesNotMatch(runs.restarted.stderr, /without --library/);
  });
  test("the worktree is left clean", () => assert.equal(git(wt, "status", "--porcelain"), ""));
});
