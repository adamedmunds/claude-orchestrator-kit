#!/usr/bin/env node
// Sorts the failures of a whole acceptance-library run (design §6) and writes
// the `library` section of evidence.json (reference/evidence-format.md).
//
//   orchestrator-kit-classify-library --worktree <dir> --report <report.json>
//       --ticket <KEY> --branch-url <url> --base-url <url|none>
//       [--base-commit <sha or ref>] [--runs 3] [--migration-slot] [--out <file>]
//
// `orchestrator-kit-reverify --whole-library` runs the library and sorts it
// with classifyLibrary below. On its own, this command sorts a run that is
// there already (`npm run acceptance` in the ticket worktree writes
// acceptance/.results/report.json), with the ticket's app and the base's app
// running (the base from a base worktree, as the repo's verification guide
// says). It never starts or stops apps.
//
// From the report it counts the run, leaving out cases already tagged
// @flaky: `total`, `passed`, `failed`, and `ticketFailed` (failures of the
// ticket's own cases, tagged @<KEY>: they show as checklist FAILs and aren't
// re-run). `setAside` is how many cases are tagged @flaky; a case tagged
// with the ticket's key is never set aside, @flaky or not. A case its spec
// skips counts only in `total`.
//
// A case that never ran, because a beforeAll or an earlier case of its serial
// group failed, counts by its re-runs on the branch: passed when it passes
// every one, skipped when its spec skips it, and otherwise failed, and sorted
// like any failure. One of the ticket's own that never ran is a failure.
//
// The report must be from one run of the whole library: a run filtered with
// --grep, a file or folder, --project, --shard, --last-failed and the like
// leaves failures out, so it is refused (exit 1). Playwright records the
// command line in the report. The report isn't trusted to describe its own
// run, though: it must come from the kit's acceptance/playwright.config.ts
// in this worktree, acceptance/ must have nothing uncommitted, and every
// test that `playwright test --list` finds in the library now must be in it
// (a filter in a config file, a subset of projects, a test deleted from the
// report: each shows up as tests missing). A run that was stopped before some
// of its tests ran, or that ran none because a spec didn't load, is refused
// too.
//
// A base app that is down, isn't the base, or is a copy of the branch's app
// would make failures look already broken. So --base-url must differ from
// --branch-url (a usage error otherwise), both apps must answer HTTP, and two
// checks run once against the base first: a case that passed in the main
// run (not the ticket's own) must pass there (if not, nothing is sorted and
// it exits 1), and one of the ticket's own cases that passed must fail there
// (they check what the ticket added). When there's no case for either check,
// or all of the ticket's own pass on the base too, the base can't be told
// apart from the branch: it isn't compared against, and stderr says why.
//
// Every other failure, and every case that never ran, is re-run --runs times
// against the ticket's app (--branch-url); what still counts as failed, --runs
// times against the base's app (--base-url) too, with the specs from the
// ticket worktree both times: only ACCEPTANCE_BASE_URL differs. Each case is picked by its file and line, and its result read back
// by its full title path, so two tests with the same name can't be mixed up.
// The re-runs write to a temporary folder, never to acceptance/.results/, so
// the main run's report and videos stay as they were.
//
//   fails every branch run, passes every base run   -> brokeIt (this ticket broke it)
//   fails every branch run and every base run       -> alreadyBroken
//   anything else (passed sometimes, on either side,
//   or passed every re-run after failing once)      -> unreliable
//
// With --base-url none, --migration-slot (a ticket holding the migration
// slot, whose base runs would use a database that already has its
// migration), or a base that can't be told apart from the branch (above),
// nothing is compared against the base: every outside failure goes in
// brokeIt with base: null, and the command says why on stderr.
// --base-commit is the commit the base app runs (a SHA, or a ref such as
// origin/main, resolved in the worktree); it is recorded as `baseCommit`, and
// needed whenever the base runs.
//
// The JSON goes to --out (written whole, never half) or stdout. The cases to
// tag @flaky are listed on stderr: tagging is an edit to acceptance/, done by
// the verifier by hand.
//
// Exit 0 when it ran (whatever the rows say), 1 when it couldn't (report
// missing or unreadable, an app that doesn't answer, a base app that fails
// the check above, Playwright not installed or failing to start, a case it
// couldn't re-run), 2 for a usage error.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightEnv } from "./playwright-env.mjs";

export const USAGE = `Usage: orchestrator-kit-classify-library --worktree <dir> --report <playwright report.json>
         --ticket <KEY> --branch-url <url> --base-url <url|none>
         [--base-commit <sha or ref>] [--runs 3] [--migration-slot] [--out <file>]`;

export const CONFIG = "acceptance/playwright.config.ts";
// Where the config's specs live (its testDir): the report's file paths are
// relative to it.
const SPEC_ROOT = "acceptance";

export class CouldNotRun extends Error {}
// The report isn't one whole run of the library as committed, so the library
// has to run again. `reason` says why, without the advice in the message.
export class NotWhole extends CouldNotRun {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

// --- reading a Playwright JSON report ----------------------------------------

// Whether the run was stopped before this test ran, or while it was running.
const cutShort = (t) => !t.results?.length || t.results.some((r) => r.status === "interrupted");

// A test's outcome in a report:
//   "passed"
//   "failed"     also one that failed, then passed on a retry ("flaky" to
//                Playwright): it failed once
//   "skipped"    its spec skips it
//   "unreached"  a beforeAll, or an earlier test of its serial group, failed,
//                so it never ran. Playwright gives it a "skipped" result too,
//                but only a test its spec skips is expected to be skipped
//   "cut short"  the run was stopped first
function outcome(t) {
  if (t?.status === "expected") return "passed";
  if (t?.status !== "skipped") return "failed";
  if (t.expectedStatus === "skipped") return "skipped";
  return cutShort(t) ? "cut short" : "unreached";
}

// Every test in a Playwright JSON report, one entry per test and project:
//   { key, file, test, titles, project, specFile, line, tags, runs: [outcome, ...] }
// `file` is the spec's path in the repo; `test` the title with any describe
// titles before it (joined with " > "); `key` tells two cases apart exactly
// (project, file and every title). A test run several times (--repeat-each)
// is one entry with several runs.
export function readCases(report) {
  if (!report || typeof report !== "object" || !Array.isArray(report.suites))
    throw new CouldNotRun("it isn't a Playwright JSON report (no suites)");
  const cases = new Map();
  const walk = (suite, titles, specFile) => {
    for (const spec of suite.specs ?? []) {
      const file = spec.file || specFile;
      const all = [...titles, spec.title];
      for (const t of spec.tests ?? []) {
        const project = t.projectName ?? "";
        const key = JSON.stringify([project, file, ...all]);
        let c = cases.get(key);
        if (!c) {
          c = {
            key,
            file: `${SPEC_ROOT}/${file}`,
            test: all.join(" > "),
            titles: all,
            project,
            specFile: file,
            line: spec.line,
            tags: (spec.tags ?? []).map((tag) => (tag.startsWith("@") ? tag : `@${tag}`)),
            runs: [],
          };
          cases.set(key, c);
        }
        c.runs.push(outcome(t));
      }
    }
    for (const child of suite.suites ?? []) walk(child, [...titles, child.title], child.file || specFile);
  };
  // The top-level suites are files: their title is the file's path, not a
  // describe block's.
  for (const fileSuite of report.suites) walk(fileSuite, [], fileSuite.file);
  return [...cases.values()];
}

const hasTag = (c, tag) => c.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
// Whether a case failed in a run, or never ran in it.
const failedIn = (c) => c.runs.some((o) => o === "failed" || o === "unreached");
const unreached = (c) => failedIn(c) && !c.runs.includes("failed");
const passedIn = (c) => !failedIn(c) && c.runs.includes("passed");

// The counts from the main run, the cases to re-run, and the cases that check
// the base app is the base. `failed` includes the cases that never ran: only
// their re-runs say how they count (classifyLibrary). Cases tagged @flaky
// before the run are left out of the counts (setAside counts them), except the
// ticket's own: a ticket can't set aside its own checks. The ticket's own
// failures are counted, not re-run.
export function countRun(cases, ticket) {
  const isOwn = (c) => hasTag(c, `@${ticket}`);
  const counted = cases.filter((c) => isOwn(c) || !hasTag(c, "@flaky"));
  const failed = counted.filter(failedIn);
  const own = failed.filter(isOwn);
  return {
    total: counted.length,
    passed: counted.filter(passedIn).length,
    failed: failed.length,
    ticketFailed: own.length,
    ownFailed: own,
    setAside: cases.length - counted.length,
    outside: failed.filter((c) => !own.includes(c)),
    // Passed, and not the ticket's own (those may check what only the
    // branch has): should pass on the base too.
    control: counted.find((c) => passedIn(c) && !isOwn(c)) ?? null,
    // The ticket's own that passed: what the ticket added, so at least one
    // should fail on the base.
    ownPassed: counted.filter((c) => passedIn(c) && isOwn(c)),
  };
}

// Command-line options that don't change which tests run or how often, and
// whether each takes a value.
const WHOLE_RUN_OPTIONS = {
  "--config": true,
  "-c": true,
  "--reporter": true,
  "--workers": true,
  "-j": true,
  "--output": true,
  "--trace": true,
  "--timeout": true,
  "--headed": false,
  "--quiet": false,
  "-q": false,
  "--forbid-only": false,
  "--fully-parallel": false,
  "--pass-with-no-tests": false,
};
// Options that pick tests (or cut the run short) and take a value, so the
// value isn't mistaken for a file argument.
const FILTER_OPTIONS_WITH_VALUE = ["--grep", "-g", "--grep-invert", "--project", "--shard", "--max-failures", "--repeat-each", "--retries", "--test-list", "--test-list-invert", "--global-timeout"];

// Why a report isn't from one run of the whole library, in plain words: []
// when it is. Read from the command line Playwright records in the report
// (config.argv) and its config. Fails closed: a report that doesn't record
// its command line can't be shown to be whole.
export function partialRun(report) {
  const c = report?.config ?? {};
  if (!Array.isArray(c.argv)) return ["the report doesn't record the command it was run with (a newer @playwright/test does), so it can't be shown to cover the whole library"];
  const at = c.argv.indexOf("test");
  if (at < 0) return [`it wasn't made by \`playwright test\` (${c.argv.slice(1).join(" ")})`];
  const why = [];
  const args = c.argv.slice(at + 1);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const name = a.startsWith("--") && a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (Object.hasOwn(WHOLE_RUN_OPTIONS, name)) {
      if (WHOLE_RUN_OPTIONS[name] && name === a) i++;
    } else if (a.startsWith("-")) {
      why.push(`it was run with ${a}${FILTER_OPTIONS_WITH_VALUE.includes(name) && name === a && i + 1 < args.length ? ` ${args[i + 1]}` : ""}`);
      if (FILTER_OPTIONS_WITH_VALUE.includes(name) && name === a) i++;
    } else why.push(`it was run on ${a} only`);
  }
  if (c.shard) why.push(`it was shard ${c.shard.current} of ${c.shard.total}`);
  if (c.grepInvert) why.push("its config leaves tests out (grepInvert)");
  if (c.maxFailures > 0) why.push(`its config stops after ${c.maxFailures} failure${c.maxFailures === 1 ? "" : "s"} (maxFailures)`);
  return why;
}

// Which row a re-run case goes in. `branch` and `base` are { passed, runs };
// `base` is null when the base couldn't be compared against.
export function classifyCase(branch, base) {
  if (base === null) return "brokeIt";
  const allFail = (r) => r.passed === 0;
  const allPass = (r) => r.passed === r.runs;
  if (allFail(branch) && allPass(base)) return "brokeIt";
  if (allFail(branch) && allFail(base)) return "alreadyBroken";
  return "unreliable";
}

// --- re-running cases --------------------------------------------------------

// The Playwright test runner the worktree would use: its cli.js.
export function findPlaywright(worktree) {
  try {
    const entry = createRequire(path.join(worktree, "package.json")).resolve("@playwright/test");
    const cli = path.join(path.dirname(entry), "cli.js");
    if (fs.existsSync(cli)) return cli;
  } catch {}
  throw new CouldNotRun(`@playwright/test isn't installed in ${worktree} (install the project's dependencies there first)`);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The command-line filter that picks a case's file and line: the file as a
// regular expression (Playwright reads it as one) anchored at a folder
// boundary and at the end, so `a/x.spec.ts` doesn't also pick `ba/x.spec.ts`.
export function locationFilter(c) {
  const file = c.specFile.split("/").map(escapeRe).join("[\\\\/]");
  return `(^|[\\\\/])${file}$:${c.line}`;
}

// Runs `cases` `runs` times each against `url`, from the worktree's specs,
// into a folder of its own under `scratch`. Returns Map(key -> { passed, runs }),
// where `runs` leaves out the runs its spec skipped. A case its spec skipped
// every time can't be judged, so this throws, unless `maySkip` says that is an
// answer for that case: then its `runs` is 0.
// `workers` is passed to Playwright when given; `exec` runs node with the
// arguments given and returns { status, stdout, stderr, error } (or a promise
// of it).
const runNode = (args, options) => spawnSync(process.execPath, args, { ...options, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
export async function rerun({ worktree, cases, url, runs, scratch, side, maySkip = () => false, cli = findPlaywright(worktree), workers = null, exec = runNode }) {
  const out = path.join(scratch, side);
  fs.mkdirSync(out, { recursive: true });
  const reportFile = path.join(out, "report.json");
  const args = [
    cli,
    "test",
    "--config",
    CONFIG,
    "--reporter=json",
    `--output=${path.join(out, "test-output")}`,
    `--repeat-each=${runs}`,
    "--retries=0",
    ...(workers ? [`--workers=${workers}`] : []),
    ...[...new Set(cases.map(locationFilter))],
  ];
  const r = await exec(args, {
    cwd: worktree,
    env: playwrightEnv({ ...process.env, ACCEPTANCE_BASE_URL: url, PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile }),
  });
  const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`.trim().split(/\r?\n/).slice(-20).join("\n");
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  } catch {
    throw new CouldNotRun(`Playwright didn't write a report re-running against ${url} (exit ${r.status}):\n${tail}`);
  }
  const found = new Map(readCases(report).map((c) => [c.key, c]));
  const results = new Map();
  const missing = []; // no outcome at all
  const skipped = [];
  for (const c of cases) {
    const all = found.get(c.key)?.runs ?? [];
    const ran = all.filter((o) => o !== "skipped" && o !== "cut short");
    if (!ran.length && !all.includes("skipped")) missing.push(`"${c.test}" (${c.file})`);
    else if (!ran.length && !maySkip(c)) skipped.push(`"${c.test}" (${c.file})`);
    else results.set(c.key, { passed: ran.filter((o) => o === "passed").length, runs: ran.length });
  }
  if (missing.length) {
    const errors = (report.errors ?? []).map((e) => String(e?.message ?? e).split(/\r?\n/)[0]).filter(Boolean);
    throw new CouldNotRun(
      `couldn't re-run ${missing.join(", ")} against ${url}${errors.length ? `: ${errors.join("; ")}` : ""}\n${tail}`,
    );
  }
  if (skipped.length)
    throw new CouldNotRun(skipped.map((c) => `${c}: its spec skipped it every time it was re-run against ${url}, so it can't be judged`).join("; "));
  return results;
}

// Every test in the library at the worktree's checkout, as readCases keys:
// `playwright test --list` with the kit's config, into a folder of its own.
// The URL is only there so the config loads; nothing is contacted.
export function listLibrary({ worktree, url, cli = findPlaywright(worktree) }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-list-"));
  try {
    const reportFile = path.join(scratch, "list.json");
    const r = spawnSync(process.execPath, [cli, "test", "--list", "--config", CONFIG, "--reporter=json", `--output=${path.join(scratch, "out")}`], {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: playwrightEnv({ ...process.env, ACCEPTANCE_BASE_URL: url, PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile }),
    });
    let list;
    try {
      list = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    } catch {
      const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split(/\r?\n/).slice(-15).join("\n");
      throw new CouldNotRun(`couldn't list the library's tests with ${CONFIG} (exit ${r.status}):\n${tail}`);
    }
    return readCases(list);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Whether two paths name the same file (case-insensitively on Windows).
function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// The tests in a report that hadn't run, or were running, when the run was
// stopped, by title. Not the ones with a "skipped" result: their spec skips
// them, or a failure before them kept them from running (outcome() tells the
// two apart).
function neverRan(report) {
  const titles = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? [])
      if ((spec.tests ?? []).some(cutShort)) titles.push(spec.title);
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return titles;
}

// Why the report can't be the whole library as committed, or []: it must
// come from the kit's config in this worktree, every test in it must have
// run (Playwright runs none when a spec doesn't load, and then lists none
// either), acceptance/ must have nothing uncommitted, and every test the
// library lists at this checkout must be in it. This doesn't trust the report to describe its own run: a filter in a
// config file, or one added to the kit's config and taken out again, shows
// up as tests missing.
export function notTheWholeLibrary({ worktree, report, cases, listed }) {
  const configFile = report?.config?.configFile;
  const expected = path.join(worktree, ...CONFIG.split("/"));
  if (typeof configFile !== "string" || !samePath(configFile, expected))
    return [`it was run with ${configFile ? `the config ${configFile}` : "an unknown config"}, not the kit's ${CONFIG}`];
  // A library with no specs yet is whole, with nothing in it.
  const errors = (report.errors ?? []).map((e) => String(e?.message ?? e).split(/\r?\n/)[0]).filter((m) => m && !/\bNo tests found\b/.test(m));
  if (!cases.length && errors.length) return [`none of its tests ran: ${errors.join("; ")}`];
  const unrun = neverRan(report);
  if (unrun.length)
    return [
      `it was stopped before ${unrun.length} of its tests had run (${unrun
        .slice(0, 10)
        .map((t) => `"${t}"`)
        .join(", ")}${unrun.length > 10 ? ", ..." : ""})`,
    ];
  const status = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", SPEC_ROOT], { cwd: worktree, encoding: "utf8" });
  if (status.status !== 0) return [`can't read git status in ${worktree}`];
  if (status.stdout.trim())
    return [`${SPEC_ROOT}/ has uncommitted changes (${status.stdout.trim().split(/\r?\n/).slice(0, 5).map((l) => l.trim()).join(", ")}): commit them, then run the whole library again`];
  const inReport = new Set(cases.map((c) => c.key));
  const missing = listed().filter((c) => !inReport.has(c.key));
  if (missing.length)
    return [
      `${missing.length} of the library's tests aren't in it (${missing
        .slice(0, 10)
        .map((c) => `"${c.test}" (${c.file}${c.project ? `, ${c.project}` : ""})`)
        .join(", ")}${missing.length > 10 ? ", ..." : ""})`,
    ];
  return [];
}

// --- the whole job -----------------------------------------------------------

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// Whether anything answers HTTP at `url` (any status will do).
export async function answers(url) {
  try {
    await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
    return true;
  } catch {
    return false;
  }
}

// Two app URLs are the same app when they differ only in case, a trailing
// slash, or which name they give this machine (localhost, 127.0.0.1, ::1).
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);
export function sameApp(a, b) {
  const norm = (u) => {
    try {
      const url = new URL(String(u).toLowerCase());
      const host = LOOPBACK.has(url.hostname) ? "loopback" : url.hostname;
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      return `${url.protocol}//${host}:${port}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
      return String(u).toLowerCase().replace(/\/+$/, "");
    }
  };
  return norm(a) === norm(b);
}

// The `library` section for a main run's report, re-running its outside
// failures and the cases that never ran. One of those that passes every re-run
// on the branch is counted as passed, one its spec skips there as skipped, and
// neither is listed. Returns { library, ownFailed, toTag, compared, why } and
// throws CouldNotRun. `why` says why the base wasn't compared against (null
// when it was). `rerunner` and `probe` stand in for rerun() and answers() in
// tests.
//
// The report must be one run of the whole library (partialRun): a filtered
// run would leave failures out. When it isn't, this throws NotWhole.
//
// `baseGiven: false` says nobody has said yet what to compare against: when
// something outside failed, nothing is re-run and it returns { library: null,
// outside, ownFailed } (the failed cases, as readCases gives them).
//
// A base app that is down, isn't the base, or is another copy of the
// branch's app would make failures look already broken. So before the
// re-runs both apps must answer, and two checks run once against the base:
//   - a case that passed in the main run, not the ticket's own, must pass
//     there too (if it fails, this exits: something other than the base is
//     at that URL);
//   - of the ticket's own cases that passed (up to 5), at least one must fail
//     there: they check what the ticket added.
// When either check has no case to use, or every one of the ticket's own
// cases passes on the base too (a refactor, or a copy of the branch's app),
// the base can't be told apart, so it isn't compared against: every outside
// failure goes in brokeIt with base null, and `why` says so.
export async function classifyLibrary({ worktree, report, ticket, branchUrl, baseUrl, baseCommit = null, runs = 3, migrationSlot = false, baseGiven = true, rerunner = rerun, probe = answers, lister = listLibrary }) {
  const commit = git(["rev-parse", "HEAD"], worktree);
  if (!commit) throw new CouldNotRun(`${worktree} isn't a git worktree with a commit`);
  const partial = partialRun(report);
  if (partial.length)
    throw new NotWhole(`the report isn't from one run of the whole library (${partial.join("; ")}): run the whole library (npm run acceptance, with no filter), then classify its report`, partial.join("; "));
  const cases = readCases(report);
  const notWhole = notTheWholeLibrary({ worktree, report, cases, listed: () => lister({ worktree, url: branchUrl }) });
  if (notWhole.length)
    throw new NotWhole(
      `the report isn't the whole library as committed (${notWhole.join("; ")}): run the whole library (npm run acceptance, with no filter, and the kit's config as committed), then classify its report`,
      notWhole.join("; "),
    );
  const counts = countRun(cases, ticket);
  if (!baseGiven && counts.outside.length) return { library: null, outside: counts.outside, ownFailed: counts.ownFailed };
  let compare = !migrationSlot && baseUrl !== null;
  let why = migrationSlot ? "this ticket holds the migration slot" : baseUrl === null ? "no base app was given" : null;
  let base = null;
  if (compare && counts.outside.length) {
    if (!baseCommit) throw new CouldNotRun("--base-commit is needed to re-run against the base");
    base = git(["rev-parse", "--verify", "--quiet", `${baseCommit}^{commit}`], worktree);
    if (!base) throw new CouldNotRun(`--base-commit ${baseCommit} isn't a commit in ${worktree}`);
  }
  const library = {
    commit,
    baseCommit: null,
    ranAt: ranAt(report),
    total: counts.total,
    passed: counts.passed,
    failed: counts.failed,
    ticketFailed: counts.ticketFailed,
    brokeIt: [],
    alreadyBroken: [],
    unreliable: [],
    setAside: counts.setAside,
  };
  if (counts.outside.length) {
    // Playwright first: it's local, and cheap to check.
    const cli = rerunner === rerun ? findPlaywright(worktree) : undefined;
    if (compare && sameApp(baseUrl, branchUrl)) throw new CouldNotRun(`the base URL is the branch's URL (${branchUrl}): start the base app on its own port`);
    for (const [what, url] of [["the ticket's app", branchUrl], ...(compare ? [["the base app", baseUrl]] : [])])
      if (!(await probe(url))) throw new CouldNotRun(`nothing answers at ${url} (${what}): start it, then run this again`);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-library-"));
    const unconfirmed = (reason) => {
      compare = false;
      why = `couldn't confirm the app at ${baseUrl} is the base: ${reason}`;
    };
    try {
      if (compare) {
        const c = counts.control;
        if (!c) unconfirmed("no case outside this ticket's own passed in the main run, so none could show it passes what the branch passes");
        else {
          const check = (await rerunner({ worktree, cases: [c], url: baseUrl, runs: 1, scratch, side: "control", cli })).get(c.key);
          if (check.passed < check.runs)
            throw new CouldNotRun(
              `the base app at ${baseUrl} doesn't pass "${c.test}" (${c.file}), a check that passes on the branch: is it running the base (${baseCommit})? Nothing was sorted.`,
            );
        }
      }
      if (compare) {
        const own = counts.ownPassed.slice(0, 5);
        if (!own.length) unconfirmed("none of this ticket's own cases passed in the main run, so none could show it differs from the branch");
        else {
          const res = await rerunner({ worktree, cases: own, url: baseUrl, runs: 1, scratch, side: "reverse", cli });
          if (own.every((c) => res.get(c.key).passed === res.get(c.key).runs))
            unconfirmed(
              `every one of this ticket's own cases that passed on the branch passes there too (${own.map((c) => `"${c.test}"`).join(", ")}). That is expected of a refactor, and also of a copy of the branch's app`,
            );
        }
      }
      const branchRuns = await rerunner({ worktree, cases: counts.outside, url: branchUrl, runs, scratch, side: "branch", maySkip: unreached, cli });
      const failures = counts.outside.filter((c) => {
        const b = branchRuns.get(c.key);
        if (!unreached(c) || b.passed < b.runs) return true;
        library.failed--;
        if (b.runs) library.passed++;
        return false;
      });
      // Nothing may be left to compare, and re-running no cases would run the
      // whole library.
      const compared = compare && failures.length > 0;
      if (compared) library.baseCommit = base;
      const baseRuns = compared ? await rerunner({ worktree, cases: failures, url: baseUrl, runs, scratch, side: "base", cli }) : null;
      for (const c of failures) {
        const b = branchRuns.get(c.key);
        const o = baseRuns ? baseRuns.get(c.key) : null;
        library[classifyCase(b, o)].push({ file: c.file, test: c.test, branch: b, base: o, fixTicket: null });
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { library, ownFailed: counts.ownFailed, toTag: library.unreliable, compared: compare, why };
}

// When the main run started: the report's start time, as a UTC time.
function ranAt(report) {
  const t = Date.parse(report?.stats?.startTime);
  return new Date(Number.isNaN(t) ? Date.now() : t).toISOString();
}

// Writes `text` to `file` whole: a temporary file next to it, then a rename.
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// --- the command -------------------------------------------------------------

function parseArgs(argv) {
  const opts = { runs: 3, migrationSlot: false };
  const valued = { "--worktree": "worktree", "--report": "report", "--ticket": "ticket", "--branch-url": "branchUrl", "--base-url": "baseUrl", "--base-commit": "baseCommit", "--runs": "runs", "--out": "out" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--migration-slot") opts.migrationSlot = true;
    else if (valued[a]) {
      if (i + 1 >= argv.length || !argv[i + 1]) return { error: `${a} needs a value.` };
      opts[valued[a]] = argv[++i];
    } else return { error: `Unknown argument "${a}".` };
  }
  for (const k of ["worktree", "report", "ticket", "branchUrl", "baseUrl"])
    if (!opts[k]) return { error: `--${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required.` };
  opts.runs = Number(opts.runs);
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 20) return { error: "--runs must be a whole number from 1 to 20." };
  const isUrl = (u) => {
    try {
      return ["http:", "https:"].includes(new URL(u).protocol);
    } catch {
      return false;
    }
  };
  if (!isUrl(opts.branchUrl)) return { error: `--branch-url must be an http(s) URL, not "${opts.branchUrl}".` };
  if (opts.baseUrl === "none") opts.baseUrl = null;
  else if (!isUrl(opts.baseUrl)) return { error: `--base-url must be an http(s) URL or none, not "${opts.baseUrl}".` };
  if (opts.baseUrl !== null && !opts.migrationSlot && !opts.baseCommit)
    return { error: "--base-commit is required when the base is compared against (the commit the base app runs)." };
  if (opts.baseUrl !== null && sameApp(opts.baseUrl, opts.branchUrl))
    return { error: `--base-url is the same app as --branch-url (${opts.branchUrl}): the base app runs from a base worktree, on its own port.` };
  return { opts };
}

async function main(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return 0;
  }
  const { opts, error } = parseArgs(argv);
  if (error) {
    console.error(`${error}\n${USAGE}`);
    return 2;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(opts.report, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    console.error(`Couldn't read the report ${opts.report}: ${e.code ?? e.message}`);
    return 1;
  }
  let result;
  try {
    result = await classifyLibrary({ ...opts, worktree: path.resolve(opts.worktree), report });
  } catch (e) {
    if (!(e instanceof CouldNotRun)) throw e;
    console.error(`Couldn't sort the library's failures: ${e.message}`);
    return 1;
  }
  const { library, toTag, compared, why } = result;
  const text = `${JSON.stringify(library, null, 2)}\n`;
  if (opts.out) writeAtomic(opts.out, text);
  else process.stdout.write(text);

  const outside = library.brokeIt.length + library.alreadyBroken.length + library.unreliable.length;
  console.error(
    `Library at ${library.commit.slice(0, 7)}: ${library.passed} of ${library.total} passed, ${library.failed} failed (${library.ticketFailed} of them this ticket's own), ${library.setAside} set aside as @flaky.`,
  );
  if (!compared)
    console.error(
      `Couldn't compare against ${opts.baseCommit ?? "the base"} (${why}): ${
        outside
          ? "every failure outside this ticket's own cases is counted as broken by this ticket. Only the owner can mark one \"not this ticket\": the orchestrator shows them each failure and why it couldn't be compared, and records their answer"
          : "but nothing outside this ticket's own cases failed"
      }.`,
    );
  for (const k of ["brokeIt", "alreadyBroken", "unreliable"]) if (library[k].length) console.error(`${k}: ${library[k].map((c) => `"${c.test}" (${c.file})`).join(", ")}`);
  if (toTag.length) {
    console.error("Tag these cases @flaky in acceptance/ (add the tag to each test's tag list), and draft a fix ticket for each:");
    for (const c of toTag) console.error(`  - ${c.file}: "${c.test}"`);
  }
  return 0;
}

const invoked = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main(process.argv.slice(2));
