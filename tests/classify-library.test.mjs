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
import { classifyCase, classifyLibrary, countRun, locationFilter, partialRun, readCases, rerun, sameApp } from "../plugins/orchestrator-kit/scripts/classify-library.mjs";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { commitAll, findPlaywright, fixture, fixtureRepo, git, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const FULL = JSON.parse(fs.readFileSync(path.join(kit, "tests", "fixtures", "evidence", "full.json"), "utf8"));
// The library section is valid evidence: the full example with it swapped in.
const validLibrary = (library) => validateEvidence({ ...structuredClone(FULL), library });

const r = (passed, runs = 3) => ({ passed, runs });
// The command line Playwright records for `npm run acceptance`.
const WHOLE_RUN = ["/usr/bin/node", "/repo/node_modules/@playwright/test/cli.js", "test", "--config", "acceptance/playwright.config.ts"];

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
function report(specs, worktree = null) {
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
      tests: statuses.map((status) => ({
        projectName: "chromium",
        expectedStatus: status === "skipped" ? "skipped" : "passed",
        status,
        results: [{ status: { expected: "passed", skipped: "skipped" }[status] ?? "failed" }],
      })),
    });
  });
  // The kit's config in `worktree`, as Playwright records it.
  const configFile = worktree ? path.join(worktree, "acceptance", "playwright.config.ts") : undefined;
  return { config: { argv: WHOLE_RUN, configFile }, suites: [...files.values()], errors: [], stats: { startTime: "2026-11-30T10:00:00.000Z" } };
}

describe("counting the main run", () => {
  const rep = report([
    ["refunds/a.spec.ts", [], "passes", [], ["expected"]],
    ["refunds/a.spec.ts", [], "breaks", [], ["unexpected"]],
    ["refunds/a.spec.ts", ["export"], "breaks", [], ["expected"]],
    ["refunds/b.spec.ts", [], "own case", ["SAMPLE-7"], ["unexpected"]],
    ["refunds/b.spec.ts", [], "own passing case", ["SAMPLE-7"], ["expected"]],
    ["refunds/b.spec.ts", [], "set aside, failing", ["flaky"], ["unexpected"]],
    ["refunds/b.spec.ts", [], "own case tagged @flaky", ["flaky", "SAMPLE-7"], ["unexpected"]],
    ["refunds/b.spec.ts", [], "skipped", [], ["skipped"]],
    ["refunds/b.spec.ts", [], "passed on a retry", [], ["flaky"]],
  ]);
  const cases = readCases(rep);
  const counts = countRun(cases, "SAMPLE-7");

  test("total, passed and failed leave out cases tagged @flaky; skipped cases count only in total", () => {
    assert.equal(counts.total, 8);
    assert.equal(counts.passed, 3);
    assert.equal(counts.failed, 4);
  });
  test("setAside counts the @flaky cases, but never the ticket's own", () => assert.equal(counts.setAside, 1));
  test("the ticket's own failures (even one tagged @flaky) are counted in ticketFailed and aren't re-run", () => {
    assert.equal(counts.ticketFailed, 2);
    assert.ok(!counts.outside.some((c) => c.test.startsWith("own case")));
  });
  test("the check for the base app is a case that passed and isn't the ticket's own", () => {
    assert.equal(counts.control.test, "passes");
    const onlyOwn = countRun(readCases(report([["a.spec.ts", [], "own", ["SAMPLE-7"], ["expected"]], ["a.spec.ts", [], "x", [], ["unexpected"]]])), "SAMPLE-7");
    assert.equal(onlyOwn.control, null);
  });
  test("every other failure is re-run, a pass after a retry included; two cases with one title stay apart", () => {
    assert.deepEqual(counts.outside.map((c) => [c.file, c.test]), [
      ["acceptance/refunds/a.spec.ts", "breaks"],
      ["acceptance/refunds/b.spec.ts", "passed on a retry"],
    ]);
    assert.ok(cases.some((c) => c.test === "export > breaks"));
  });
  test("the ticket's tag matches whatever its case", () => assert.equal(countRun(cases, "sample-7").ticketFailed, 2));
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

describe("a case re-run several times", () => {
  const tmp = tempDir("orch-kit-classify-rerun-");
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const one = (statuses) => report([["a.spec.ts", [], "breaks", [], statuses]]);
  const [breaks] = readCases(one(["unexpected"]));
  // Re-runs "breaks" 3 times; `results` are what Playwright says of each, for
  // a case it never got to.
  const rerunWith = (side, results) => {
    const rep = one(["skipped", "skipped", "skipped"]);
    for (const t of rep.suites[0].specs[0].tests) Object.assign(t, { expectedStatus: "passed", results });
    const exec = (args, { env }) => (fs.writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(rep)), { status: 1, stdout: "", stderr: "" });
    return rerun({ worktree: tmp, cases: [breaks], url: "http://127.0.0.1:1", runs: 3, scratch: tmp, side, cli: "cli.js", exec });
  };
  test("a setup step failed before it each time: it failed each time", async () => {
    assert.deepEqual([...(await rerunWith("setup", [{ status: "skipped" }])).values()], [r(0)]);
  });
  test("its spec skipped some of the re-runs: it is judged by the others", async () => {
    const rep = one(["skipped", "unexpected", "expected"]);
    const exec = (args, { env }) => (fs.writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(rep)), { status: 1, stdout: "", stderr: "" });
    const res = await rerun({ worktree: tmp, cases: [breaks], url: "http://127.0.0.1:1", runs: 3, scratch: tmp, side: "some", cli: "cli.js", exec });
    assert.deepEqual([...res.values()], [r(1, 2)]);
  });
  test("the re-run was stopped before it ran, or while it ran: it couldn't be re-run", async () => {
    await assert.rejects(rerunWith("unstarted", []), /couldn't re-run "breaks"/);
    await assert.rejects(rerunWith("interrupted", [{ status: "interrupted" }]), /couldn't re-run "breaks"/);
  });
});

describe("which URLs are the same app", () => {
  test("case, a trailing slash and the loopback name don't make another app", () => {
    for (const [a, b] of [
      ["http://127.0.0.1:3100", "http://127.0.0.1:3100/"],
      ["http://LOCALHOST:3100", "http://127.0.0.1:3100"],
      ["http://[::1]:3100/", "http://localhost:3100"],
      ["http://localhost", "http://127.0.0.1:80"],
    ])
      assert.ok(sameApp(a, b), `${a} ${b}`);
  });
  test("another port, host or path is another app", () => {
    for (const [a, b] of [
      ["http://127.0.0.1:3100", "http://127.0.0.1:3101"],
      ["http://app.test:3100", "http://127.0.0.1:3100"],
      ["http://127.0.0.1:3100/a", "http://127.0.0.1:3100/b"],
    ])
      assert.ok(!sameApp(a, b), `${a} ${b}`);
  });
});

describe("a report from part of the library is refused", () => {
  const run = (...args) => partialRun({ config: { argv: [...WHOLE_RUN, ...args] } });
  test("the whole library, however it was shown or how many workers ran it", () => {
    for (const args of [[], ["--reporter=list"], ["--reporter", "list"], ["-j", "2"], ["--workers=4", "--headed", "--quiet"], ["--config=acceptance/playwright.config.ts"], ["--output", "x", "--trace", "on", "--timeout", "5000"]])
      assert.deepEqual(run(...args), [], args.join(" "));
  });
  test("a filter, a part of the library, a shard or a cut-short run", () => {
    for (const [args, re] of [
      [["--grep", "@T-1"], /run with --grep @T-1/],
      [["-g", "refund"], /run with -g refund/],
      [["--grep=@T-1"], /run with --grep=@T-1/],
      [["--grep-invert", "slow"], /run with --grep-invert slow/],
      [["acceptance/refunds"], /run on acceptance\/refunds only/],
      [["refunds/x.spec.ts:3"], /run on refunds\/x\.spec\.ts:3 only/],
      [["--project=chromium"], /run with --project=chromium/],
      [["--shard=1/2"], /run with --shard=1\/2/],
      [["--last-failed"], /run with --last-failed/],
      [["--only-changed"], /run with --only-changed/],
      [["--only-changed=HEAD"], /run with --only-changed=HEAD/],
      [["--repeat-each", "2"], /run with --repeat-each 2/],
      [["-x"], /run with -x/],
      [["--max-failures=1"], /run with --max-failures=1/],
      [["--test-list", "list.txt"], /run with --test-list list\.txt/],
    ]) {
      const why = run(...args);
      assert.equal(why.length, 1, `${args.join(" ")}: ${why}`);
      assert.match(why[0], re);
    }
  });
  test("set in the config: a shard, grepInvert or maxFailures", () => {
    assert.match(partialRun({ config: { argv: WHOLE_RUN, shard: { current: 1, total: 3 } } }).join(), /shard 1 of 3/);
    assert.match(partialRun({ config: { argv: WHOLE_RUN, grepInvert: {} } }).join(), /grepInvert/);
    assert.match(partialRun({ config: { argv: WHOLE_RUN, maxFailures: 2 } }).join(), /stops after 2 failures/);
  });
  test("a report that doesn't record its command line can't be shown to be whole", () => {
    assert.match(partialRun({ config: {} }).join(), /doesn't record the command/);
    assert.match(partialRun({}).join(), /doesn't record the command/);
  });
});

describe("the base app is checked before anything is sorted", () => {
  const tmp = tempDir("orch-kit-classify-base-");
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  fixtureRepo(tmp);
  const rep = report([
    ["a.spec.ts", [], "passes", [], ["expected"]],
    ["a.spec.ts", [], "breaks", [], ["unexpected"]],
    ["a.spec.ts", [], "new behaviour", ["SAMPLE-7"], ["expected"]],
  ]);
  const base = { worktree: tmp, report: rep, ticket: "SAMPLE-7", branchUrl: "http://127.0.0.1:1", baseUrl: "http://127.0.0.1:2", baseCommit: "main" };
  // The library lists exactly the report's tests, from tmp's kit config.
  const classify = (opts) => {
    const r = { ...(opts.report ?? rep) };
    r.config = { ...r.config, configFile: path.join(tmp, "acceptance", "playwright.config.ts") };
    return classifyLibrary({ ...base, lister: () => readCases(opts.report ?? rep), ...opts, report: r });
  };
  // Stands in for Playwright. `baseApp` is what is really at the base URL:
  // "base" (passes "passes", fails "new behaviour"), "branch" (a copy of the
  // branch's app: passes both) or "other" (passes nothing). "breaks" always
  // fails.
  const runner = (baseApp, log) => ({ cases, url, runs, side }) => {
    log.push([side, url, cases.map((c) => c.test)]);
    const app = url === base.baseUrl ? baseApp : "branch";
    const passes = (t) => (t.startsWith("passes") && app !== "other") || (t === "new behaviour" && app === "branch");
    return new Map(cases.map((c) => [c.key, { passed: passes(c.test) ? runs : 0, runs }]));
  };
  const sides = (log) => log.map(([side, , t]) => [side, t]);
  test("a base that doesn't answer: refused before any re-run", async () => {
    const log = [];
    await assert.rejects(classify({ rerunner: runner("base", log), probe: async (u) => u !== base.baseUrl }), /nothing answers at http:\/\/127\.0\.0\.1:2 \(the base app\)/);
    assert.deepEqual(log, []);
  });
  test("a base that fails a check the branch passes: refused, nothing sorted", async () => {
    const log = [];
    await assert.rejects(classify({ rerunner: runner("other", log), probe: async () => true }), /doesn't pass "passes".*is it running the base/);
    assert.deepEqual(sides(log), [["control", ["passes"]]]);
  });
  test("the branch's own URL as the base: refused", async () => {
    const log = [];
    await assert.rejects(classify({ baseUrl: "http://localhost:1/", rerunner: runner("base", log), probe: async () => true }), /the base URL is the branch's URL/);
    assert.deepEqual(log, []);
  });
  test("a real base: passes the shared check, fails the ticket's own, then the failure is re-run on both sides", async () => {
    const log = [];
    const { library, compared, why } = await classify({ rerunner: runner("base", log), probe: async () => true });
    assert.deepEqual(sides(log), [["control", ["passes"]], ["reverse", ["new behaviour"]], ["branch", ["breaks"]], ["base", ["breaks"]]]);
    assert.deepEqual([compared, why], [true, null]);
    assert.equal(library.alreadyBroken.length, 1);
    assert.equal(library.baseCommit, git(tmp, "rev-parse", "main"));
  });
  test("a copy of the branch's app as the base (it passes the ticket's own case too): not compared, broke it", async () => {
    const log = [];
    const { library, compared, why } = await classify({ rerunner: runner("branch", log), probe: async () => true });
    assert.deepEqual(sides(log), [["control", ["passes"]], ["reverse", ["new behaviour"]], ["branch", ["breaks"]]]);
    assert.equal(compared, false);
    assert.match(why, /couldn't confirm the app at http:\/\/127\.0\.0\.1:2 is the base: every one of this ticket's own cases .*"new behaviour"/);
    assert.deepEqual(library.brokeIt.map((c) => [c.test, c.base]), [["breaks", null]]);
    assert.equal(library.baseCommit, null);
  });
  test("one of the ticket's own cases failing on the base is enough, even when another passes there", async () => {
    const log = [];
    const two = report([...rep.suites[0].specs.map((sp) => [sp.file, [], sp.title, sp.tags, sp.tests.map((t) => t.status)]), ["a.spec.ts", [], "passes, the ticket's own", ["SAMPLE-7"], ["expected"]]]);
    const { compared } = await classify({ report: two, rerunner: runner("base", log), probe: async () => true });
    assert.deepEqual(sides(log)[1], ["reverse", ["new behaviour", "passes, the ticket's own"]]);
    assert.equal(compared, true);
  });
  test("no shared case that passed to check with (even a base answering 404 to everything): not compared, broke it", async () => {
    const log = [];
    const only = report([["a.spec.ts", [], "breaks", [], ["unexpected"]], ["a.spec.ts", [], "new behaviour", ["SAMPLE-7"], ["expected"]]]);
    const { library, compared, why } = await classify({ report: only, rerunner: runner("other", log), probe: async () => true });
    assert.deepEqual(sides(log), [["branch", ["breaks"]]]);
    assert.equal(compared, false);
    assert.match(why, /couldn't confirm .* no case outside this ticket's own passed/);
    assert.deepEqual(library.brokeIt.map((c) => [c.test, c.base]), [["breaks", null]]);
  });
  test("none of the ticket's own cases passed: not compared, broke it", async () => {
    const log = [];
    const noOwn = report([["a.spec.ts", [], "passes", [], ["expected"]], ["a.spec.ts", [], "breaks", [], ["unexpected"]]]);
    const { library, compared, why } = await classify({ report: noOwn, rerunner: runner("base", log), probe: async () => true });
    assert.deepEqual(sides(log), [["control", ["passes"]], ["branch", ["breaks"]]]);
    assert.equal(compared, false);
    assert.match(why, /none of this ticket's own cases passed/);
    assert.deepEqual(library.brokeIt.map((c) => c.base), [null]);
  });
  test("nothing outside the ticket failed: counts only, a valid library section, nothing re-run", async () => {
    const log = [];
    const quiet = report([["a.spec.ts", [], "passes", [], ["expected"]], ["a.spec.ts", [], "own", ["SAMPLE-7"], ["unexpected"]]]);
    const { library } = await classify({ report: quiet, rerunner: runner("base", log), probe: async () => true });
    assert.deepEqual(log, []);
    assert.deepEqual(validLibrary(library), []);
    assert.equal(library.commit, git(tmp, "rev-parse", "HEAD"));
    assert.equal(library.baseCommit, null);
    assert.equal(library.ranAt, "2026-11-30T10:00:00.000Z");
    assert.deepEqual([library.total, library.passed, library.failed, library.ticketFailed, library.setAside], [2, 1, 1, 1, 0]);
  });
  test("a test the library has that the report doesn't: refused, naming it", async () => {
    const log = [];
    const fewer = report([["a.spec.ts", [], "breaks", [], ["unexpected"]]]);
    await assert.rejects(classify({ report: fewer, lister: () => readCases(rep), rerunner: runner("base", log), probe: async () => true }), /2 of the library's tests aren't in it \("passes" \(acceptance\/a\.spec\.ts, chromium\), "new behaviour"/);
    assert.deepEqual(log, []);
  });
  test("a report from one of the library's projects only: refused, naming the other project's tests", async () => {
    const log = [];
    const bothProjects = () =>
      readCases(rep).flatMap((c) => [c, { ...c, project: "firefox", key: c.key.replace('["chromium"', '["firefox"') }]);
    await assert.rejects(classify({ lister: bothProjects, rerunner: runner("base", log), probe: async () => true }), /3 of the library's tests aren't in it \("passes" \(acceptance\/a\.spec\.ts, firefox\)/);
    assert.deepEqual(log, []);
  });
  test("a run stopped before some of its tests ran, or while one was running: refused, naming them", async () => {
    for (const results of [[], [{ status: "interrupted" }]]) {
      const log = [];
      const stopped = structuredClone(rep);
      Object.assign(stopped.suites[0].specs[0].tests[0], { status: "skipped", results });
      await assert.rejects(classify({ report: stopped, rerunner: runner("base", log), probe: async () => true }), /it was stopped before 1 of its tests had run \("passes"\)/);
      assert.deepEqual(log, []);
    }
  });
  test("a run in which no test ran because a spec didn't load: refused, saying why; a library with no specs yet isn't", async () => {
    const none = (message) => ({ ...report([]), errors: [{ message }] });
    await assert.rejects(classify({ report: none("Error: Cannot find module './nope'\n  at x"), probe: async () => true }), /none of its tests ran: Error: Cannot find module '\.\/nope'\)/);
    const { library } = await classify({ report: none("Error: No tests found"), probe: async () => true });
    assert.deepEqual([library.total, library.failed], [0, 0]);
  });
  test("a report from part of the library: refused before anything runs", async () => {
    const log = [];
    const filtered = { ...rep, config: { argv: [...WHOLE_RUN, "--grep", "@SAMPLE-7"] } };
    await assert.rejects(classify({ report: filtered, rerunner: runner("base", log), probe: async () => true }), /isn't from one run of the whole library \(it was run with --grep @SAMPLE-7\)/);
    assert.deepEqual(log, []);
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
      ["--worktree", repo, "--report", reportFile, "--ticket", "X-1", "--branch-url", "http://127.0.0.1:3100", "--base-url", "http://LOCALHOST:3100/", "--base-commit", "main"],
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
  test("a report from another config file is refused", () => {
    const other = report([["refunds/a.spec.ts", [], "passes", [], ["expected"]]]);
    other.config.configFile = path.join(repo, "acceptance", "narrow.config.ts");
    fs.writeFileSync(reportFile, JSON.stringify(other));
    const res = runScript("classify-library.mjs", args(), tmp);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /isn't the whole library as committed \(it was run with the config .*narrow\.config\.ts, not the kit's acceptance\/playwright\.config\.ts\)/);
    assert.equal(res.stdout, "");
  });
  test("uncommitted changes under acceptance/ are refused", () => {
    fs.writeFileSync(reportFile, JSON.stringify(report([["refunds/a.spec.ts", [], "passes", [], ["expected"]]], repo)));
    fs.mkdirSync(path.join(repo, "acceptance"), { recursive: true });
    fs.writeFileSync(path.join(repo, "acceptance", "new.spec.ts"), "");
    try {
      const res = runScript("classify-library.mjs", args(), tmp);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /acceptance\/ has uncommitted changes \(\?\? acceptance\/new\.spec\.ts\)/);
    } finally {
      fs.rmSync(path.join(repo, "acceptance"), { recursive: true, force: true });
    }
  });
  test("without Playwright installed the library can't be listed: exit 1", () => {
    fs.writeFileSync(reportFile, JSON.stringify(report([["refunds/a.spec.ts", [], "breaks", [], ["unexpected"]]], repo)));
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

test.skip("skipped where it's declared", async () => {});

test("skipped as it runs", async () => {
  test.skip(true, "not here");
});

test("set aside earlier", { tag: "@flaky" }, async ({ page }) => {
  log("set aside earlier");
  await page.goto("/");
  throw new Error("set aside");
});

test("the new heading", { tag: "@SAMPLE-7" }, async ({ page }) => {
  log("the new heading");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Refunds so far" })).toBeVisible({ timeout: 1500 });
});

test("the ticket's own case", { tag: "@SAMPLE-7" }, async ({ page }) => {
  log("the ticket's own case");
  await page.goto("/");
  await ac(page, "AC 1: the reason field is there", async () => {
    await expect(page.getByLabel("Reason")).toBeVisible({ timeout: 500 });
  });
});
`;

// Starts an app server (the sample app's server.mjs in `dir`, or `args`) on
// a free port: { url, port, child }. Each child goes in `started` as soon as
// it is spawned, so after() stops it even when starting failed.
const WRONG_APP = `require("node:http").createServer((q, s) => { s.writeHead(404, { "content-type": "text/html" }); s.end("<h1>Some other app</h1>"); })
  .listen(0, "127.0.0.1", function () { console.log("listening on http://127.0.0.1:" + this.address().port); });`;
function startApp(dir, started, args = ["server.mjs"]) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, PORT: "0" } });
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

describe("the test's app helper", () => {
  test("when one app fails to start, the one that started is still tracked and stopped", async () => {
    const empty = tempDir("orch-kit-classify-noapp-");
    const started = [];
    let app;
    try {
      await assert.rejects(Promise.all([startApp(fixture, started).then((a) => (app = a)), startApp(empty, started)]), /exited/);
      while (!app) await new Promise((r) => setTimeout(r, 50)); // the good one is still starting
      assert.equal(started.length, 2);
    } finally {
      await Promise.all(started.map(stopChild));
      fs.rmSync(empty, { recursive: true, force: true, maxRetries: 3 });
    }
    assert.ok(started.every((c) => c.exitCode !== null || c.signalCode !== null));
    assert.equal(await listening(app.port), false);
  });
});

describe("the command, run with Playwright on the sample app", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-classify-pw-");
  const repo = path.join(tmp, "repo");
  const wt = path.join(tmp, "wt");
  const logFile = path.join(tmp, "runs.log");
  const flakyDir = path.join(tmp, "flaky");
  const env = { LIB_LOG: logFile, FLAKY_DIR: flakyDir, ACCEPTANCE_BANNER_MS: "0" };
  const started = [];
  let branchApp, baseApp, wrongApp, branchCopy, main, mainReport, videos, run, dead, wrong, same, slot, copy, filtered, narrow, grepped, deleted, logAt, base;
  const lines = (from = 0, to = undefined) =>
    fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .slice(from, to)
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

    [branchApp, baseApp, wrongApp, branchCopy] = await Promise.all([
      startApp(wt, started),
      startApp(repo, started),
      startApp(tmp, started, ["-e", WRONG_APP]),
      startApp(wt, started), // a second copy of the branch's app
    ]);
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
    const classify = (baseUrl, ...more) => {
      const res = runScript("classify-library.mjs", [...args, "--base-url", baseUrl, "--base-commit", "main", ...more], wt, env);
      logAt.push(lines().length);
      return res;
    };
    logAt = [lines().length];
    run = classify(baseApp.url);
    dead = classify("http://127.0.0.1:9");
    wrong = classify(wrongApp.url);
    same = classify(branchApp.url.replace("127.0.0.1", "localhost") + "/");
    slot = classify(baseApp.url, "--migration-slot");
    copy = classify(branchCopy.url);
    // The ticket's cases on their own, into a report and folder of their own.
    const filteredReport = path.join(tmp, "filtered-report.json");
    spawnSync(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts", "--grep", "@SAMPLE-7", "--output", path.join(tmp, "filtered-output")], {
      cwd: wt,
      encoding: "utf8",
      env: { ...rest, ...env, ACCEPTANCE_BASE_URL: branchApp.url, PLAYWRIGHT_JSON_OUTPUT_FILE: filteredReport },
    });
    logAt.push(lines().length);
    const classifyReport = (file) =>
      runScript("classify-library.mjs", [...args.map((a) => (a === path.join(results, "report.json") ? file : a)), "--base-url", baseApp.url, "--base-commit", "main"], wt, env);
    filtered = classifyReport(filteredReport);
    logAt.push(lines().length);

    // Runs whose command line looks whole, into reports and folders of their
    // own: one with a config of its own that filters, removed afterwards...
    const NARROW = 'grep: /the page loads|@SAMPLE-7/,\n  testDir: ".",';
    const kitConfig = path.join(wt, "acceptance", "playwright.config.ts");
    const playwright = (config, report) =>
      spawnSync(process.execPath, [pw.cli, "test", "--config", config, "--output", `${report}-output`], {
        cwd: wt,
        encoding: "utf8",
        env: { ...rest, ...env, ACCEPTANCE_BASE_URL: branchApp.url, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
      });
    const narrowConfig = path.join(wt, "acceptance", "narrow.config.ts");
    fs.writeFileSync(narrowConfig, fs.readFileSync(kitConfig, "utf8").replace('testDir: ".",', NARROW));
    playwright("acceptance/narrow.config.ts", path.join(tmp, "narrow.json"));
    fs.rmSync(narrowConfig);
    narrow = classifyReport(path.join(tmp, "narrow.json"));
    // ...one with the filter put in the kit's own config and taken out again...
    const kitText = fs.readFileSync(kitConfig, "utf8");
    fs.writeFileSync(kitConfig, kitText.replace('testDir: ".",', NARROW));
    playwright("acceptance/playwright.config.ts", path.join(tmp, "grepped.json"));
    fs.writeFileSync(kitConfig, kitText);
    grepped = classifyReport(path.join(tmp, "grepped.json"));
    // ...and the whole run's report with one test taken out by hand.
    const cut = JSON.parse(mainReport);
    for (const suite of cut.suites) suite.specs = suite.specs.filter((sp) => sp.title !== "refunds can be exported");
    fs.writeFileSync(path.join(tmp, "cut.json"), JSON.stringify(cut));
    deleted = classifyReport(path.join(tmp, "cut.json"));
  });
  after(async () => {
    try {
      await Promise.all(started.map(stopChild));
    } finally {
      // The link to the shared Playwright install goes first, on its own:
      // `git worktree remove --force` on Windows follows a junction and
      // empties the folder it points at.
      unlinkJunction(path.join(wt, "node_modules"));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    for (const app of [branchApp, baseApp, wrongApp, branchCopy]) if (app) assert.equal(await listening(app.port), false, `port ${app.port} is still in use`);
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
  test("counts: the @flaky case left out and counted as set aside, the ticket's own failure counted, the two skipped cases only in total", () => {
    const l = lib();
    assert.deepEqual([l.total, l.passed, l.failed, l.ticketFailed, l.setAside], [9, 3, 4, 1, 1]);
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
    const ran = lines(0).slice(0, logAt[1]);
    const count = (title, url) => ran.filter(([t, u]) => t === title && (!url || u === url)).length;
    for (const t of ["issued refunds are listed", "refunds can be exported", "fails every other run"]) {
      assert.equal(count(t, branchApp.url), 4, t); // the main run and 3 re-runs
      assert.equal(count(t, baseApp.url), 3, t);
    }
    assert.equal(count("the ticket's own case"), 1);
    assert.equal(count("set aside earlier"), 1);
    assert.equal(count("the page loads", branchApp.url), 1);
    assert.equal(count("the page loads", baseApp.url), 1); // the base passes what the branch passes...
    assert.equal(count("the new heading", branchApp.url), 1);
    assert.equal(count("the new heading", baseApp.url), 1); // ...and fails what the ticket added
    assert.equal(count("export > refunds can be exported"), 1);
  });
  test("a base app that doesn't answer: exit 1, nothing re-run, nothing written", () => {
    assert.equal(dead.status, 1, dead.stderr);
    assert.match(dead.stderr, /nothing answers at http:\/\/127\.0\.0\.1:9 \(the base app\)/);
    assert.equal(dead.stdout, "");
    assert.equal(logAt[2], logAt[1]);
  });
  test("an app that answers but isn't the base (a passing check fails there): exit 1 after that one check", () => {
    assert.equal(wrong.status, 1, wrong.stderr);
    assert.match(wrong.stderr, /doesn't pass "the page loads".*is it running the base/);
    assert.equal(wrong.stdout, "");
    assert.deepEqual(lines(logAt[2]).slice(0, logAt[3] - logAt[2]), [["the page loads", wrongApp.url]]);
  });
  test("the branch's app given as the base (another spelling of it): a usage error", () => {
    assert.equal(same.status, 2, same.stderr);
    assert.match(same.stderr, /--base-url is the same app as --branch-url/);
    assert.equal(logAt[4], logAt[3]);
  });
  test("the main run's report and videos are still there, unchanged", () => {
    const results = path.join(wt, "acceptance", ".results");
    assert.ok(fs.readFileSync(path.join(results, "report.json")).equals(mainReport));
    for (const v of videos) assert.ok(fs.existsSync(path.join(results, "test-output", v)), v);
    assert.equal(git(wt, "status", "--porcelain"), "");
  });
  test("a second copy of the branch's app as the base: not compared, every outside failure broke it, and it says why", () => {
    assert.equal(copy.status, 0, copy.stderr);
    const l = JSON.parse(copy.stdout);
    assert.deepEqual(validLibrary(l), []);
    assert.equal(l.baseCommit, null);
    assert.deepEqual(l.brokeIt.map((c) => [c.test, c.base]).sort(), [
      ["fails every other run", null],
      ["issued refunds are listed", null],
      ["refunds can be exported", null],
    ]);
    assert.match(copy.stderr, /Couldn't compare against main \(couldn't confirm the app at http:\/\/127\.0\.0\.1:\d+ is the base: every one of this ticket's own cases .*"the new heading"/);
    // Only the two checks ran against it; the failures weren't re-run there.
    assert.deepEqual(lines(logAt[5], logAt[6]).filter(([, u]) => u === branchCopy.url), [["the page loads", branchCopy.url], ["the new heading", branchCopy.url]]);
  });
  test("a report from a filtered run (--grep @SAMPLE-7): refused, nothing run", () => {
    assert.equal(filtered.status, 1, filtered.stderr);
    assert.match(filtered.stderr, /isn't from one run of the whole library \(it was run with --grep @SAMPLE-7\)/);
    assert.equal(filtered.stdout, "");
    assert.equal(logAt[8], logAt[7]);
  });
  test("a run with a config file of its own that filters (since removed): refused", () => {
    assert.equal(narrow.status, 1, narrow.stderr);
    assert.match(narrow.stderr, /isn't the whole library as committed \(it was run with the config .*narrow\.config\.ts, not the kit's acceptance\/playwright\.config\.ts\)/);
    assert.equal(narrow.stdout, "");
  });
  test("a run with a filter put in the kit's config and taken out again (the same command line): refused, naming what's missing", () => {
    assert.equal(grepped.status, 1, grepped.stderr);
    assert.match(grepped.stderr, /of the library's tests aren't in it \(.*"issued refunds are listed" \(acceptance\/refunds\/library\.spec\.ts, chromium\)/);
    assert.equal(grepped.stdout, "");
  });
  test("a report with a test taken out by hand: refused, naming it", () => {
    assert.equal(deleted.status, 1, deleted.stderr);
    assert.match(deleted.stderr, /1 of the library's tests aren't in it \("refunds can be exported" \(acceptance\/refunds\/library\.spec\.ts, chromium\)\)/);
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
    assert.match(slot.stderr, /Only the owner can mark one "not this ticket": the orchestrator shows them each failure and why it couldn't be compared, and records their answer/);
    assert.deepEqual(lines(logAt[4], logAt[5]).filter(([, u]) => u === baseApp.url), []);
  });
});

// Cases that never ran in the main run, because something before them failed:
// a beforeAll, or an earlier case of their serial group. Playwright really
// writes these reports: what it says of a case it never reached, and of one
// its spec skips, isn't guessed at here. No case opens a page, so it's quick.
// SETUP and FIRST say when a file's beforeAll fails: "once" (the first time
// it runs), "always", or "branch" (against the ticket's app only).
const UNREACHED_LIBRARY = {
  "helpers.ts": `import * as fs from "node:fs";
import { request } from "@playwright/test";
export const answer = async () => (await (await request.newContext()).get(process.env.ACCEPTANCE_BASE_URL!)).text();
export async function setUp(name: "SETUP" | "FIRST") {
  const when = process.env[name];
  if (when === "always" || (when === "branch" && (await answer()) === "branch")) throw new Error("no test data");
  if (when !== "once") return;
  try {
    fs.writeFileSync(process.env.ONCE!, "", { flag: "wx" });
  } catch {
    return;
  }
  throw new Error("no test data yet");
}
`,
  "shared.spec.ts": `import { test, expect } from "@playwright/test";
import { answer } from "./helpers";
test("the app answers", async () => expect(await answer()).toMatch(/^(base|branch)$/));
test("the ticket's change", { tag: "@SAMPLE-7" }, async () => expect(await answer()).toBe("branch"));
`,
  "payments.spec.ts": `import { test } from "@playwright/test";
import { setUp } from "./helpers";
test.beforeAll(() => setUp("SETUP"));
test("opens the form", async () => {});
test("pays by card", async () => {
  test.skip(!process.env.CARD_KEY, "needs a key");
});
test("pays by voucher", async () => {});
`,
  "bank.spec.ts": `import { test } from "@playwright/test";
import { setUp } from "./helpers";
test.beforeAll(() => setUp("FIRST"));
test("pays by bank", async () => {
  test.skip(!process.env.BANK_KEY, "needs a key");
});
`,
  "steps.spec.ts": `import { test } from "@playwright/test";
test.describe.configure({ mode: "serial" });
test("the ticket's step", { tag: "@SAMPLE-7" }, async () => {
  if (process.env.STEP_BROKEN) throw new Error("no step");
});
test("the step after it", async () => {});
`,
};

describe("cases that never ran because something before them failed, with Playwright", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-classify-unreached-");
  const wt = path.join(tmp, "wt");
  const started = [];
  const runs = {};
  let branchApp, baseApp;

  before(async () => {
    fs.mkdirSync(wt);
    fixtureRepo(wt, { commit: false });
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(wt, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(wt, "acceptance", "pay"));
    for (const [name, text] of Object.entries(UNREACHED_LIBRARY)) fs.writeFileSync(path.join(wt, "acceptance", "pay", name), text);
    fs.writeFileSync(path.join(wt, ".gitignore"), "node_modules\n");
    commitAll(wt, "sample app and its acceptance library");
    fs.symlinkSync(pw.nodeModules, path.join(wt, "node_modules"), "junction");
    const says = (word) => ["-e", `require("node:http").createServer((q, s) => s.end("${word}")).listen(0, "127.0.0.1", function () { console.log("listening on http://127.0.0.1:" + this.address().port); })`];
    [branchApp, baseApp] = await Promise.all([startApp(tmp, started, says("branch")), startApp(tmp, started, says("base"))]);

    // One run of the whole library with `env`, then its failures sorted.
    const { NODE_TEST_CONTEXT, ...rest } = process.env;
    const compared = ["--base-url", baseApp.url, "--base-commit", "main"];
    const library = (name, env, against = compared) => {
      const report = path.join(tmp, `${name}.json`);
      const all = { CARD_KEY: "", BANK_KEY: "", ONCE: path.join(tmp, `${name}.once`), ...env };
      const main = spawnSync(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts", "--output", path.join(tmp, `${name}-output`)], {
        cwd: wt,
        encoding: "utf8",
        env: { ...rest, ...all, ACCEPTANCE_BASE_URL: branchApp.url, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
      });
      assert.equal(main.status, 1, main.stdout + main.stderr);
      runs[name] = runScript("classify-library.mjs", ["--worktree", wt, "--report", report, "--ticket", "SAMPLE-7", "--branch-url", branchApp.url, ...against], wt, all);
    };
    library("once", { SETUP: "once" });
    library("onceNoBase", { SETUP: "once" }, ["--base-url", "none"]);
    library("always", { SETUP: "always" });
    library("step", { STEP_BROKEN: "1" });
    library("stepNoBase", { STEP_BROKEN: "1" }, ["--base-url", "none"]);
    library("stepSlot", { STEP_BROKEN: "1" }, [...compared, "--migration-slot"]);
    library("failedThenSkipped", { FIRST: "once" });
    library("skippedOnBase", { FIRST: "branch" });
  });
  after(async () => {
    await Promise.all(started.map(stopChild));
    unlinkJunction(path.join(wt, "node_modules"));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });

  // The counts, the three lists by title, and whether it was compared.
  const sorted = (name) => {
    const { status, stdout, stderr } = runs[name];
    assert.equal(status, 0, stderr);
    const l = JSON.parse(stdout);
    assert.deepEqual(validLibrary(l), []);
    const { total, passed, failed, ticketFailed } = l;
    const lists = Object.fromEntries(["brokeIt", "alreadyBroken", "unreliable"].map((k) => [k, l[k].map((c) => c.test)]));
    assert.equal(failed, ticketFailed + Object.values(lists).flat().length, "failed isn't what was sorted");
    return { total, passed, failed, ticketFailed, ...lists };
  };
  // The library has 8 cases, and "pays by bank" always skips itself.
  const none = { brokeIt: [], alreadyBroken: [], unreliable: [] };

  test("the setup step fails once: the case after it that passes every re-run counts as passed, and the one that skips itself as skipped", () =>
    assert.deepEqual(sorted("once"), { total: 8, passed: 5, failed: 1, ticketFailed: 0, ...none, unreliable: ["opens the form"] }));
  test("...and with no base to compare with", () =>
    assert.deepEqual(sorted("onceNoBase"), { total: 8, passed: 5, failed: 1, ticketFailed: 0, ...none, brokeIt: ["opens the form"] }));
  test("the setup step always fails, on the base too: every case behind it was already broken, the one that would skip itself included", () =>
    assert.deepEqual(sorted("always"), { total: 8, passed: 4, failed: 3, ticketFailed: 0, ...none, alreadyBroken: ["opens the form", "pays by card", "pays by voucher"] }));
  test("the ticket's own case fails in a serial group: another ticket's case after it, which passes every re-run, counts as passed", () => {
    for (const name of ["step", "stepNoBase", "stepSlot"]) assert.deepEqual(sorted(name), { total: 8, passed: 5, failed: 1, ticketFailed: 1, ...none }, name);
    assert.doesNotMatch(runs.step.stderr, /the step after it/);
  });
  test("a case that failed in the main run and skips itself when re-run can't be judged: refused, saying its spec skipped it", () => {
    const { status, stdout, stderr } = runs.failedThenSkipped;
    assert.deepEqual([status, stdout], [1, ""], stderr);
    assert.ok(stderr.includes(`"pays by bank" (acceptance/pay/bank.spec.ts): its spec skipped it every time it was re-run against ${branchApp.url}`), stderr);
  });
  test("so can't one that fails on the branch and skips itself on the base", () => {
    const { status, stdout, stderr } = runs.skippedOnBase;
    assert.deepEqual([status, stdout], [1, ""], stderr);
    assert.ok(stderr.includes(`"pays by bank" (acceptance/pay/bank.spec.ts): its spec skipped it every time it was re-run against ${baseApp.url}`), stderr);
  });
});
