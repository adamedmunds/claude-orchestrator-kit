// node --test tests/
// Sorting a library run's failures (scripts/classify-library.mjs, design §6).
// The row rules and the counts are tested with hand-made results (fast);
// then the command runs for real with Playwright on the sample app: a branch
// that breaks one case, a case broken on the base too, a case that fails
// every other run, a case already set aside as @flaky and the ticket's own
// failing case. Needs Playwright (see findPlaywright in setup-helpers.mjs).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { classifyCase, countRun, locationFilter, readCases } from "../plugins/orchestrator-kit/scripts/classify-library.mjs";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { commitAll, findPlaywright, fixtureRepo, git, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const FULL = JSON.parse(fs.readFileSync(path.join(kit, "tests", "fixtures", "evidence", "full.json"), "utf8"));
// The library section is valid evidence: the full example with it swapped in.
const validLibrary = (library) => validateEvidence({ ...structuredClone(FULL), library });

const r = (passed, runs = 3) => ({ passed, runs });

describe("which row a re-run case goes in", () => {
  test("fails every branch run, passes every base run: this ticket broke it", () => {
    assert.equal(classifyCase(r(0), r(3)), "brokeIt");
    assert.equal(classifyCase(r(0, 5), r(5, 5)), "brokeIt");
  });
  test("fails every run on both sides: already broken", () => assert.equal(classifyCase(r(0), r(0)), "alreadyBroken"));
  test("passes sometimes on the branch: unreliable, whatever the base did", () => {
    for (const base of [r(0), r(1), r(3)]) assert.equal(classifyCase(r(1), base), "unreliable");
    assert.equal(classifyCase(r(2), r(3)), "unreliable");
  });
  test("fails every branch run but passes only sometimes on the base: unreliable", () => {
    assert.equal(classifyCase(r(0), r(1)), "unreliable");
    assert.equal(classifyCase(r(0), r(2)), "unreliable");
  });
  test("passes every re-run (it failed once in the main run): unreliable", () => {
    assert.equal(classifyCase(r(3), r(3)), "unreliable");
    assert.equal(classifyCase(r(3), r(0)), "unreliable");
  });
  test("no base to compare against: broke it, whatever the branch did", () => {
    for (const branch of [r(0), r(2), r(3)]) assert.equal(classifyCase(branch, null), "brokeIt");
  });
});

// A hand-made Playwright JSON report: specs as [file, describes, title, tags, statuses].
function report(specs) {
  const files = new Map();
  specs.forEach(([file, describes, title, tags, statuses], i) => {
    if (!files.has(file)) files.set(file, { title: file, file, line: 0, column: 0, specs: [], suites: [] });
    let suite = files.get(file);
    for (const d of describes) {
      let child = suite.suites.find((s) => s.title === d);
      if (!child) suite.suites.push((child = { title: d, file, line: 1, column: 0, specs: [], suites: [] }));
      suite = child;
    }
    suite.specs.push({
      title,
      tags,
      file,
      line: 10 + i,
      column: 1,
      tests: statuses.map((status) => ({ projectName: "chromium", status, results: [{ status: status === "expected" ? "passed" : "failed" }] })),
    });
  });
  return { config: {}, suites: [...files.values()], errors: [], stats: { startTime: "2026-11-30T10:00:00.000Z" } };
}

describe("counting the main run", () => {
  const rep = report([
    ["refunds/a.spec.ts", [], "passes", [], ["expected"]],
    ["refunds/a.spec.ts", [], "breaks", [], ["unexpected"]],
    ["refunds/a.spec.ts", ["export"], "breaks", [], ["expected"]],
    ["refunds/b.spec.ts", [], "own case", ["SAMPLE-7"], ["unexpected"]],
    ["refunds/b.spec.ts", [], "own passing case", ["SAMPLE-7"], ["expected"]],
    ["refunds/b.spec.ts", [], "set aside, failing", ["flaky"], ["unexpected"]],
    ["refunds/b.spec.ts", [], "set aside, passing", ["flaky", "SAMPLE-7"], ["expected"]],
    ["refunds/b.spec.ts", [], "skipped", [], ["skipped"]],
    ["refunds/b.spec.ts", [], "passed on a retry", [], ["flaky"]],
  ]);
  const cases = readCases(rep);
  const counts = countRun(cases, "SAMPLE-7");

  test("total, passed and failed leave out cases tagged @flaky; skipped cases count only in total", () => {
    assert.equal(counts.total, 7);
    assert.equal(counts.passed, 3);
    assert.equal(counts.failed, 3);
  });
  test("setAside counts the @flaky cases, passing or failing", () => assert.equal(counts.setAside, 2));
  test("the ticket's own failure is counted in ticketFailed and isn't re-run", () => {
    assert.equal(counts.ticketFailed, 1);
    assert.ok(!counts.outside.some((c) => c.test === "own case"));
  });
  test("every other failure is re-run, a pass after a retry included; two cases with one title stay apart", () => {
    assert.deepEqual(counts.outside.map((c) => [c.file, c.test]), [
      ["acceptance/refunds/a.spec.ts", "breaks"],
      ["acceptance/refunds/b.spec.ts", "passed on a retry"],
    ]);
    assert.ok(cases.some((c) => c.test === "export > breaks"));
  });
  test("the ticket's tag matches whatever its case", () => assert.equal(countRun(cases, "sample-7").ticketFailed, 1));
  test("the filter picks the case's file (as a pattern, escaped and anchored) and line", () => {
    const c = counts.outside[0];
    assert.equal(locationFilter(c), "(^|[\\\\/])refunds[\\\\/]a\\.spec\\.ts$:11");
    const file = locationFilter(c).replace(/:\d+$/, "");
    assert.match("C:\\repo\\acceptance\\refunds\\a.spec.ts", new RegExp(file));
    assert.match("/repo/acceptance/refunds/a.spec.ts", new RegExp(file));
    assert.doesNotMatch("/repo/acceptance/xrefunds/a.spec.ts", new RegExp(file));
    assert.doesNotMatch("/repo/acceptance/refunds/aXspec.ts", new RegExp(file));
    assert.doesNotMatch("/repo/acceptance/refunds/a.spec.ts.bak", new RegExp(file));
  });
});

describe("the command, without running Playwright", () => {
  const tmp = tempDir("orch-kit-classify-");
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  fixtureRepo(repo);
  const reportFile = path.join(tmp, "report.json");
  const args = (extra = []) => ["--worktree", repo, "--report", reportFile, "--ticket", "SAMPLE-7", "--branch-url", "http://127.0.0.1:1", "--base-url", "none", ...extra];

  test("--help prints the usage on stdout and exits 0", () => {
    const res = runScript("classify-library.mjs", ["--help"], tmp);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /^Usage: orchestrator-kit-classify-library/);
  });
  test("usage errors exit 2", () => {
    for (const bad of [
      [],
      args().filter((a) => a !== "--ticket" && a !== "SAMPLE-7"),
      args(["--runs", "0"]),
      args(["--nope"]),
      ["--worktree", repo, "--report", reportFile, "--ticket", "X-1", "--branch-url", "localhost:3000", "--base-url", "none"],
      ["--worktree", repo, "--report", reportFile, "--ticket", "X-1", "--branch-url", "http://a", "--base-url", "http://b"],
    ]) {
      const res = runScript("classify-library.mjs", bad, tmp);
      assert.equal(res.status, 2, `${bad.join(" ")}\n${res.stderr}`);
      assert.match(res.stderr, /Usage:/);
    }
  });
  test("a missing or unreadable report exits 1 and writes nothing", () => {
    const out = path.join(tmp, "library.json");
    let res = runScript("classify-library.mjs", args(["--out", out]), tmp);
    assert.equal(res.status, 1, res.stderr);
    fs.writeFileSync(reportFile, "{ not json");
    res = runScript("classify-library.mjs", args(["--out", out]), tmp);
    assert.equal(res.status, 1, res.stderr);
    fs.writeFileSync(reportFile, "{}");
    res = runScript("classify-library.mjs", args(["--out", out]), tmp);
    assert.equal(res.status, 1, res.stderr);
    assert.ok(!fs.existsSync(out));
  });
  test("with nothing to re-run it doesn't need Playwright: counts only, a valid library section", () => {
    fs.writeFileSync(
      reportFile,
      JSON.stringify(
        report([
          ["refunds/a.spec.ts", [], "passes", [], ["expected"]],
          ["refunds/a.spec.ts", [], "own", ["SAMPLE-7"], ["unexpected"]],
        ]),
      ),
    );
    const res = runScript("classify-library.mjs", args(), tmp);
    assert.equal(res.status, 0, res.stderr);
    const lib = JSON.parse(res.stdout);
    assert.deepEqual(validLibrary(lib), []);
    assert.equal(lib.commit, git(repo, "rev-parse", "HEAD"));
    assert.equal(lib.baseCommit, null);
    assert.equal(lib.ranAt, "2026-11-30T10:00:00.000Z");
    assert.deepEqual([lib.total, lib.passed, lib.failed, lib.ticketFailed, lib.setAside], [2, 1, 1, 1, 0]);
  });
  test("a failure to re-run without Playwright installed exits 1", () => {
    fs.writeFileSync(reportFile, JSON.stringify(report([["refunds/a.spec.ts", [], "breaks", [], ["unexpected"]]])));
    const res = runScript("classify-library.mjs", args(), tmp);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /@playwright\/test isn't installed/);
  });
});

// ---------------------------------------------------------------------------

const pw = findPlaywright();

// Each test logs its title and the app it ran against, so the test can see
// what ran where. "fails every other run" counts its runs with a file per
// run (created exclusively, so parallel workers can't take the same number)
// and fails on odd ones: the main run is run 1.
const SPEC = `import * as fs from "node:fs";
import * as path from "node:path";
import { test, expect, ac } from "../_kit/ac";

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
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Refunds", exact: true })).toBeVisible();
});

test("issued refunds are listed", async ({ page }) => {
  log("issued refunds are listed");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Issued refunds" })).toBeVisible({ timeout: 1500 });
});

test("refunds can be exported", async ({ page }) => {
  log("refunds can be exported");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Export" })).toBeVisible({ timeout: 500 });
});

test.describe("export", () => {
  test("refunds can be exported", async ({ page }) => {
    log("export > refunds can be exported");
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Refund" })).toBeVisible();
  });
});

test("fails every other run", async ({ page }) => {
  log("fails every other run");
  await page.goto("/");
  if (claim() % 2 === 1) throw new Error("an odd run");
});

test("set aside earlier", { tag: "@flaky" }, async ({ page }) => {
  log("set aside earlier");
  await page.goto("/");
  throw new Error("set aside");
});

test("the ticket's own case", { tag: "@SAMPLE-7" }, async ({ page }) => {
  log("the ticket's own case");
  await page.goto("/");
  await ac(page, "AC 1: the reason field is there", async () => {
    await expect(page.getByLabel("Reason")).toBeVisible({ timeout: 500 });
  });
});
`;

// Starts the sample app in `dir` on a free port: { url, port, child }.
function startApp(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: "0" } });
    let out = "";
    const timer = setTimeout(() => reject(new Error(`the app in ${dir} didn't start: ${out}`)), 15000);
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
async function stopApp(app) {
  if (!app) return;
  if (app.child.exitCode === null) {
    const gone = new Promise((r) => app.child.once("exit", r));
    app.child.kill();
    await gone;
  }
}
// Removes a link (a junction on Windows) without touching what it points at.
function unlinkJunction(link) {
  try {
    fs.unlinkSync(link);
  } catch (e) {
    if (e.code !== "ENOENT") fs.rmdirSync(link);
  }
}
// Whether something still listens on `port`.
const listening = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

describe("the command, run with Playwright on the sample app", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-classify-pw-");
  const repo = path.join(tmp, "repo");
  const wt = path.join(tmp, "wt");
  const logFile = path.join(tmp, "runs.log");
  const flakyDir = path.join(tmp, "flaky");
  const env = { LIB_LOG: logFile, FLAKY_DIR: flakyDir, ACCEPTANCE_BANNER_MS: "0" };
  let branchApp, baseApp, main, mainReport, videos, run, slot, logAtSlot, base;
  const lines = (from = 0) =>
    fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .slice(from)
      .filter(Boolean)
      .map((l) => l.split("\t"));

  before(async () => {
    fs.mkdirSync(repo);
    fs.mkdirSync(flakyDir);
    fixtureRepo(repo, { commit: false });
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(repo, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(repo, "acceptance", "refunds"));
    fs.writeFileSync(path.join(repo, "acceptance", "refunds", "library.spec.ts"), SPEC);
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
    commitAll(repo, "sample app and its acceptance library");
    base = git(repo, "rev-parse", "HEAD");
    // The ticket: renames the "Issued refunds" heading, which an existing
    // case checks.
    git(repo, "worktree", "add", "-q", "-b", "sample-7", wt);
    const app = path.join(wt, "src", "app.mjs");
    fs.writeFileSync(app, fs.readFileSync(app, "utf8").replace("<h2>Issued refunds</h2>", "<h2>Refunds so far</h2>"));
    commitAll(wt, "rename the heading");
    fs.symlinkSync(pw.nodeModules, path.join(wt, "node_modules"), "junction");

    [branchApp, baseApp] = await Promise.all([startApp(wt), startApp(repo)]);
    const { NODE_TEST_CONTEXT, ...rest } = process.env;
    main = spawnSync(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts"], {
      cwd: wt,
      encoding: "utf8",
      env: { ...rest, ...env, ACCEPTANCE_BASE_URL: branchApp.url },
    });
    const results = path.join(wt, "acceptance", ".results");
    mainReport = fs.readFileSync(path.join(results, "report.json"));
    videos = fs.readdirSync(path.join(results, "test-output"), { recursive: true }).filter((f) => String(f).endsWith(".webm"));

    const args = ["--worktree", wt, "--report", path.join(results, "report.json"), "--ticket", "SAMPLE-7", "--branch-url", branchApp.url];
    run = runScript("classify-library.mjs", [...args, "--base-url", baseApp.url, "--base-commit", "main"], wt, env);
    logAtSlot = lines().length;
    slot = runScript("classify-library.mjs", [...args, "--base-url", baseApp.url, "--base-commit", "main", "--migration-slot"], wt, env);
  });
  after(async () => {
    await Promise.all([stopApp(branchApp), stopApp(baseApp)]);
    for (const app of [branchApp, baseApp]) if (app) assert.equal(await listening(app.port), false, `port ${app.port} is still in use`);
    // The link to the shared Playwright install goes first, on its own:
    // `git worktree remove --force` on Windows follows a junction and
    // empties the folder it points at.
    unlinkJunction(path.join(wt, "node_modules"));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    assert.ok(fs.existsSync(path.join(pw.nodeModules, "@playwright", "test", "package.json")), "the shared Playwright install was damaged");
  });

  const lib = () => JSON.parse(run.stdout);

  test("the main run failed (on purpose) and wrote its report and videos", () => {
    assert.equal(main.status, 1, main.stdout + main.stderr);
    assert.ok(videos.length >= 7, videos.join(", "));
  });
  test("it ran, and wrote a valid library section", () => {
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(validLibrary(lib()), []);
    assert.equal(lib().commit, git(wt, "rev-parse", "HEAD"));
    assert.equal(lib().baseCommit, base);
  });
  test("counts: the @flaky case left out and counted as set aside, the ticket's own failure counted", () => {
    const l = lib();
    assert.deepEqual([l.total, l.passed, l.failed, l.ticketFailed, l.setAside], [6, 2, 4, 1, 1]);
  });
  test("a case the branch broke (passes on the base) is brokeIt", () =>
    assert.deepEqual(lib().brokeIt, [
      { file: "acceptance/refunds/library.spec.ts", test: "issued refunds are listed", branch: r(0), base: r(3), fixTicket: null },
    ]));
  test("a case broken on the base too is alreadyBroken, and the passing case with the same title isn't mixed in", () =>
    assert.deepEqual(lib().alreadyBroken, [
      { file: "acceptance/refunds/library.spec.ts", test: "refunds can be exported", branch: r(0), base: r(0), fixTicket: null },
    ]));
  test("a case that fails on some runs is unreliable, and listed on stderr to tag @flaky", () => {
    const [u, ...more] = lib().unreliable;
    assert.equal(more.length, 0);
    assert.equal(u.test, "fails every other run");
    assert.ok(u.branch.passed > 0 && u.branch.passed < 3, JSON.stringify(u));
    assert.match(run.stderr, /@flaky[\s\S]*acceptance\/refunds\/library\.spec\.ts: "fails every other run"/);
  });
  test("each outside failure ran 3 times against each app, from the ticket's specs; the ticket's own case and the set-aside case weren't re-run", () => {
    const ran = lines(0).slice(0, logAtSlot);
    const count = (title, url) => ran.filter(([t, u]) => t === title && (!url || u === url)).length;
    for (const t of ["issued refunds are listed", "refunds can be exported", "fails every other run"]) {
      assert.equal(count(t, branchApp.url), 4, t); // the main run and 3 re-runs
      assert.equal(count(t, baseApp.url), 3, t);
    }
    assert.equal(count("the ticket's own case"), 1);
    assert.equal(count("set aside earlier"), 1);
    assert.equal(count("the page loads"), 1);
    assert.equal(count("export > refunds can be exported"), 1);
  });
  test("the main run's report and videos are still there, unchanged", () => {
    const results = path.join(wt, "acceptance", ".results");
    assert.ok(fs.readFileSync(path.join(results, "report.json")).equals(mainReport));
    for (const v of videos) assert.ok(fs.existsSync(path.join(results, "test-output", v)), v);
    assert.equal(git(wt, "status", "--porcelain"), "");
  });
  test("--migration-slot: no base runs, every outside failure in brokeIt with base null, and it says so", () => {
    assert.equal(slot.status, 0, slot.stderr);
    const l = JSON.parse(slot.stdout);
    assert.deepEqual(validLibrary(l), []);
    assert.equal(l.baseCommit, null);
    assert.deepEqual(l.brokeIt.map((c) => [c.test, c.base, c.branch.runs]).sort(), [
      ["fails every other run", null, 3],
      ["issued refunds are listed", null, 3],
      ["refunds can be exported", null, 3],
    ]);
    assert.deepEqual([l.alreadyBroken, l.unreliable], [[], []]);
    assert.equal(l.ticketFailed, 1);
    assert.match(slot.stderr, /Couldn't compare against main/);
    assert.deepEqual(lines(logAtSlot).filter(([, u]) => u === baseApp.url), []);
  });
});
