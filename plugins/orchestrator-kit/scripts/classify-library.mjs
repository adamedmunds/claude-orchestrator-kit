#!/usr/bin/env node
// Sorts the failures of a whole acceptance-library run (design §6) and writes
// the `library` section of evidence.json (reference/evidence-format.md).
//
//   orchestrator-kit-classify-library --worktree <dir> --report <report.json>
//       --ticket <KEY> --branch-url <url> --base-url <url|none>
//       [--base-commit <sha or ref>] [--runs 3] [--migration-slot] [--out <file>]
//
// The verifier runs the whole library first (`npm run acceptance` in the
// ticket worktree, which writes acceptance/.results/report.json), and starts
// the ticket's app and the base's app (the base from a base worktree, as the
// repo's verification guide says). This command never starts or stops apps.
//
// From the report it counts the run, leaving out cases already tagged
// @flaky: `total`, `passed`, `failed`, and `ticketFailed` (failures of the
// ticket's own cases, tagged @<KEY>: they show as checklist FAILs and aren't
// re-run). `setAside` is how many cases are tagged @flaky; a case tagged
// with the ticket's key is never set aside, @flaky or not.
//
// A base app that is down, or the branch's app given as the base, would make
// every failure look already broken. So --base-url must differ from
// --branch-url (a usage error otherwise), both apps must answer HTTP, and one
// case that passed in the main run (not the ticket's own) is first run once
// against the base: if it fails there, nothing is sorted and it exits 1.
//
// Every other failure is re-run --runs times against the ticket's app
// (--branch-url) and --runs times against the base's app (--base-url), with
// the specs from the ticket worktree both times: only ACCEPTANCE_BASE_URL
// differs. Each case is picked by its file and line, and its result read back
// by its full title path, so two tests with the same name can't be mixed up.
// The re-runs write to a temporary folder, never to acceptance/.results/, so
// the main run's report and videos stay as they were.
//
//   fails every branch run, passes every base run   -> brokeIt (this ticket broke it)
//   fails every branch run and every base run       -> alreadyBroken
//   anything else (passed sometimes, on either side,
//   or passed every re-run after failing once)      -> unreliable
//
// With --base-url none or --migration-slot (a ticket holding the migration
// slot, whose base runs would use a database that already has its
// migration), nothing runs against the base: every outside failure goes in
// brokeIt with base: null, and the command says it couldn't compare.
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

export const USAGE = `Usage: orchestrator-kit-classify-library --worktree <dir> --report <playwright report.json>
         --ticket <KEY> --branch-url <url> --base-url <url|none>
         [--base-commit <sha or ref>] [--runs 3] [--migration-slot] [--out <file>]`;

export const CONFIG = "acceptance/playwright.config.ts";
// Where the config's specs live (its testDir): the report's file paths are
// relative to it.
const SPEC_ROOT = "acceptance";

export class CouldNotRun extends Error {}

// --- reading a Playwright JSON report ----------------------------------------

// A test's outcome in a report: "passed", "failed" or "skipped". A test that
// failed and then passed on a retry ("flaky" to Playwright) failed once, so
// it counts as failed.
function outcome(t) {
  if (t?.status === "expected") return "passed";
  if (t?.status === "skipped") return "skipped";
  return "failed";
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
const failedIn = (c) => c.runs.includes("failed");
const passedIn = (c) => !failedIn(c) && c.runs.includes("passed");

// The counts from the main run, the failures to re-run, and a passing case
// to check the base app with. Cases tagged @flaky before the run are left
// out of the counts (setAside counts them), except the ticket's own: a
// ticket can't set aside its own checks. The ticket's own failures are
// counted, not re-run.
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
    setAside: cases.length - counted.length,
    outside: failed.filter((c) => !own.includes(c)),
    // Not the ticket's own: those may check what only the branch has.
    control: counted.find((c) => passedIn(c) && !isOwn(c)) ?? null,
  };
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
// into a folder of its own under `scratch`. Returns Map(key -> { passed, runs }).
export function rerun({ worktree, cases, url, runs, scratch, side, cli = findPlaywright(worktree) }) {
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
    ...[...new Set(cases.map(locationFilter))],
  ];
  const r = spawnSync(process.execPath, args, {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ACCEPTANCE_BASE_URL: url, PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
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
  const missing = [];
  for (const c of cases) {
    const runsOf = (found.get(c.key)?.runs ?? []).filter((o) => o !== "skipped");
    if (runsOf.length === 0) missing.push(`"${c.test}" (${c.file})`);
    else results.set(c.key, { passed: runsOf.filter((o) => o === "passed").length, runs: runsOf.length });
  }
  if (missing.length) {
    const errors = (report.errors ?? []).map((e) => String(e?.message ?? e).split(/\r?\n/)[0]).filter(Boolean);
    throw new CouldNotRun(
      `couldn't re-run ${missing.join(", ")} against ${url}${errors.length ? `: ${errors.join("; ")}` : ""}\n${tail}`,
    );
  }
  return results;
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
// failures. Returns { library, toTag, compared, notes } and throws
// CouldNotRun. `rerunner` and `probe` stand in for rerun() and answers() in
// tests.
//
// A base app that is down, or isn't the base at all, would make every
// failure look already broken. So before the re-runs both apps must answer,
// and one case that passed in the main run (not the ticket's own) must pass
// against the base too.
export async function classifyLibrary({ worktree, report, ticket, branchUrl, baseUrl, baseCommit = null, runs = 3, migrationSlot = false, rerunner = rerun, probe = answers }) {
  const commit = git(["rev-parse", "HEAD"], worktree);
  if (!commit) throw new CouldNotRun(`${worktree} isn't a git worktree with a commit`);
  const cases = readCases(report);
  const counts = countRun(cases, ticket);
  const compare = !migrationSlot && baseUrl !== null;
  let base = null;
  if (compare && counts.outside.length) {
    if (!baseCommit) throw new CouldNotRun("--base-commit is needed to re-run against the base");
    base = git(["rev-parse", "--verify", "--quiet", `${baseCommit}^{commit}`], worktree);
    if (!base) throw new CouldNotRun(`--base-commit ${baseCommit} isn't a commit in ${worktree}`);
  }
  const library = {
    commit,
    baseCommit: base,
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
  const notes = [];
  if (counts.outside.length) {
    // Playwright first: it's local, and cheap to check.
    const cli = rerunner === rerun ? findPlaywright(worktree) : undefined;
    if (compare && sameApp(baseUrl, branchUrl)) throw new CouldNotRun(`the base URL is the branch's URL (${branchUrl}): start the base app on its own port`);
    for (const [what, url] of [["the ticket's app", branchUrl], ...(compare ? [["the base app", baseUrl]] : [])])
      if (!(await probe(url))) throw new CouldNotRun(`nothing answers at ${url} (${what}): start it, then run this again`);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-library-"));
    try {
      if (compare && counts.control) {
        const c = counts.control;
        const check = rerunner({ worktree, cases: [c], url: baseUrl, runs: 1, scratch, side: "control", cli }).get(c.key);
        if (check.passed < check.runs)
          throw new CouldNotRun(
            `the base app at ${baseUrl} doesn't pass "${c.test}" (${c.file}), a check that passes on the branch: is it running the base (${baseCommit})? Nothing was sorted.`,
          );
      } else if (compare)
        notes.push(`no case outside this ticket's own passed in the main run, so the base app at ${baseUrl} was only checked to answer, not to pass a check`);
      const branchRuns = rerunner({ worktree, cases: counts.outside, url: branchUrl, runs, scratch, side: "branch", cli });
      const baseRuns = compare ? rerunner({ worktree, cases: counts.outside, url: baseUrl, runs, scratch, side: "base", cli }) : null;
      for (const c of counts.outside) {
        const b = branchRuns.get(c.key);
        const o = baseRuns ? baseRuns.get(c.key) : null;
        library[classifyCase(b, o)].push({ file: c.file, test: c.test, branch: b, base: o, fixTicket: null });
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { library, toTag: library.unreliable, compared: compare, notes };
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
  const { library, toTag, compared, notes } = result;
  const text = `${JSON.stringify(library, null, 2)}\n`;
  if (opts.out) writeAtomic(opts.out, text);
  else process.stdout.write(text);

  const outside = library.brokeIt.length + library.alreadyBroken.length + library.unreliable.length;
  console.error(
    `Library at ${library.commit.slice(0, 7)}: ${library.passed} of ${library.total} passed, ${library.failed} failed (${library.ticketFailed} of them this ticket's own), ${library.setAside} set aside as @flaky.`,
  );
  if (!compared)
    console.error(
      `Couldn't compare against ${opts.baseCommit ?? "the base"} (${opts.migrationSlot ? "this ticket holds the migration slot" : "no base app"}): ${
        outside ? "every failure outside this ticket's own cases is counted as broken by this ticket" : "but nothing outside this ticket's own cases failed"
      }.`,
    );
  for (const k of ["brokeIt", "alreadyBroken", "unreliable"]) if (library[k].length) console.error(`${k}: ${library[k].map((c) => `"${c.test}" (${c.file})`).join(", ")}`);
  for (const n of notes) console.error(`Note: ${n}.`);
  if (toTag.length) {
    console.error("Tag these cases @flaky in acceptance/ (add the tag to each test's tag list), and draft a fix ticket for each:");
    for (const c of toTag) console.error(`  - ${c.file}: "${c.test}"`);
  }
  return 0;
}

const invoked = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main(process.argv.slice(2));
