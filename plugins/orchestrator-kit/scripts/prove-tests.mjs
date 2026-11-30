#!/usr/bin/env node
// The tests-fail-before check: do the ticket's new and changed tests fail
// without the ticket's change? A test that passes either way proves nothing
// about the change.
//
//   orchestrator-kit-prove-tests --worktree <dir> --base <ref> --runner node-test [--files a,b] [--out <file>]
//   orchestrator-kit-prove-tests --worktree <dir> --base <ref> --command '<template>' [--files a,b] [--out <file>]
//
// 1. Finds the test files the branch added or changed since it left <ref>
//    (the merge base of <ref> and HEAD, committed changes only: HEAD is what
//    the evidence covers): *.test.* and *.spec.* files, and files in a test/,
//    tests/ or __tests__/ folder (.js .mjs .cjs .ts .mts .cts .jsx .tsx),
//    never anything in acceptance/ (the acceptance library isn't unit
//    tests). --files a,b names the files instead (repo-relative paths).
// 2. Runs them at HEAD, in a temporary worktree, to list their tests and
//    check they pass there: a test that fails on the branch proves nothing,
//    so that stops the check (exit 1).
// 3. Runs the same files, the branch's versions of them and nothing else of
//    the branch, in a temporary worktree at the merge base, and sorts each
//    test into a bucket:
//      failed-on-base         an assertion failed: the test proves the change
//      could-not-run-on-base  any other error first (the code it tests isn't
//                             there, an import or export is missing, a
//                             TypeError, the file didn't load, the test
//                             wasn't in the report): proves less
//      passed-on-base         passes without the change: fine for a
//                             refactor, a warning for a feature
//
// Both temporary worktrees use the ticket worktree's node_modules through a
// link (a junction on Windows), removed before the worktree is, so removing
// it never reaches the real node_modules. They are removed when the check
// ends, whether it worked or not.
//
// How tests are run, one file at a time, each with a JSON report:
//   --runner node-test   Node's own test runner (node --test), with the
//                        kit's JSON reporter (node-test-json-reporter.mjs)
//   --command '<template>'  any runner that writes jest's JSON report shape
//                        (jest, vitest). {file} is replaced by the test file
//                        and {report} by where the report goes, both quoted
//                        for the shell (don't quote them yourself):
//     vitest: 'npx vitest run {file} --reporter=json --outputFile={report}'
//     jest:   'npx jest {file} --json --outputFile={report}'
//
// Prints the evidence file's testsFailBefore section (reference/
// evidence-format.md) as JSON, or writes it to --out. With no new or changed
// test files, the section has `tests: []`, and stderr says so.
//
// Exit codes: 0 the check ran (whatever the buckets), 1 it couldn't (git
// failed, a test failed on the branch, a report is missing or unreadable),
// 2 usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { branchPoint, changedFiles, emit, git, GitError, parseArgs } from "./branch-lib.mjs";
import { baseBucket, excerptOf, isTestFile, readReport, ReportError, resultsForFile } from "./test-report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPORTER = path.join(here, "node-test-json-reporter.mjs");
const USAGE = `Usage: orchestrator-kit-prove-tests --worktree <dir> --base <ref> --runner node-test [--files a,b] [--out <file>]
       orchestrator-kit-prove-tests --worktree <dir> --base <ref> --command '<template with {file} and {report}>' [--files a,b] [--out <file>]`;
const RUN_TIMEOUT_MS = 20 * 60 * 1000;

class CheckError extends Error {}
const say = (msg) => process.stderr.write(`${msg}\n`);

function usage(msg) {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
}

// --- arguments ---------------------------------------------------------------
const argv = process.argv.slice(2);
if (argv.some((a) => a === "--help" || a === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
const parsed = parseArgs(argv, ["--worktree", "--base", "--runner", "--command", "--files", "--out"]);
if (parsed.error) usage(parsed.error);
const { opts, rest } = parsed;
if (rest.length) usage(`Unexpected argument "${rest[0]}".`);
if (!opts.worktree) usage("--worktree <dir> is required.");
if (!opts.base) usage("--base <ref> is required.");
if (!!opts.runner === !!opts.command) usage("Give one of --runner node-test or --command '<template>'.");
if (opts.runner && opts.runner !== "node-test") usage(`--runner must be node-test, not "${opts.runner}" (use --command for vitest or jest).`);
if (opts.command && !(opts.command.includes("{file}") && opts.command.includes("{report}")))
  usage("--command must contain {file} (the test file) and {report} (where the JSON report goes).");
const listed = opts.files === undefined ? null : opts.files.split(",").map((f) => f.trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);
if (listed && !listed.length) usage("--files needs at least one file.");
if (listed?.some((f) => path.isAbsolute(f) || f.split("/").includes(".."))) usage("--files takes paths relative to the repo root, without '..'.");

// What the evidence shows as the command run (no machine-specific paths).
const commandShown = opts.command
  ? opts.command.replaceAll("{file}", "<file>").replaceAll("{report}", "<report>")
  : "node --test --test-reporter=<orchestrator-kit>/scripts/node-test-json-reporter.mjs --test-reporter-destination=<report> <file>";

// --- running one file --------------------------------------------------------
const quote = (s) => (process.platform === "win32" ? `"${s}"` : `'${String(s).replace(/'/g, "'\\''")}'`);
// The runner must report to its own file, not to a test run this check was
// started from.
const { NODE_TEST_CONTEXT, ...childEnv } = process.env;

// Runs test file `rel` in `dir` and returns its entry from the JSON report
// (null when the report has no entry for it: no tests in it).
function runFile(dir, rel, report) {
  fs.rmSync(report, { force: true });
  const r = opts.command
    ? spawnSync(opts.command.replaceAll("{file}", quote(rel)).replaceAll("{report}", quote(report)), {
        cwd: dir,
        shell: true,
        encoding: "utf8",
        env: childEnv,
        timeout: RUN_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
      })
    : spawnSync(process.execPath, ["--test", `--test-reporter=${pathToFileURL(REPORTER).href}`, `--test-reporter-destination=${report}`, rel], {
        cwd: dir,
        encoding: "utf8",
        env: childEnv,
        timeout: RUN_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
      });
  const output = () =>
    `${r.stdout ?? ""}\n${r.stderr ?? ""}`
      .trim()
      .split(/\r?\n/)
      .slice(-15)
      .join("\n");
  if (r.error) throw new CheckError(`running ${rel} failed: ${r.error.code === "ETIMEDOUT" ? `it took over ${RUN_TIMEOUT_MS / 60000} minutes` : r.error.message}\n${output()}`);
  if (!fs.existsSync(report)) throw new CheckError(`running ${rel} wrote no JSON report (exit ${r.status}). Its output ended:\n${output()}`);
  try {
    return resultsForFile(readReport(fs.readFileSync(report, "utf8")), rel);
  } catch (e) {
    if (e instanceof ReportError) throw new CheckError(`the JSON report from running ${rel} can't be read: ${e.message}`);
    throw e;
  }
}

// --- temporary worktrees -----------------------------------------------------
// A detached worktree of `commit` at `dir`, with the ticket worktree's
// node_modules linked in. Hooks are off: nothing of the repo's runs on the
// checkout.
function addWorktree(root, commit, dir, hooksOff) {
  git(["-c", `core.hooksPath=${hooksOff}`, "worktree", "add", "--detach", "--quiet", dir, commit], root);
  const modules = path.join(root, "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
}

// Removes a temporary worktree: the node_modules link first (so nothing
// that deletes the folder can follow it into the real node_modules), then
// the worktree. Returns a problem in words, or null.
function removeWorktree(root, dir) {
  const link = path.join(dir, "node_modules");
  let isLink = false;
  try {
    isLink = fs.lstatSync(link).isSymbolicLink();
  } catch {}
  if (isLink) {
    try {
      fs.unlinkSync(link);
    } catch {
      try {
        fs.rmdirSync(link); // some Windows versions remove a junction only this way
      } catch {}
    }
    let still = true;
    try {
      fs.lstatSync(link);
    } catch {
      still = false;
    }
    if (still) return `couldn't remove the node_modules link in ${dir}, so the folder was left alone (remove the link, then the folder)`;
  }
  git(["worktree", "remove", "--force", dir], root, { allowFail: true });
  return null;
}

// --- the check ---------------------------------------------------------------
function main() {
  const { root, head, base } = branchPoint(path.resolve(opts.worktree), opts.base);
  const section = { commit: head, baseCommit: base, command: commandShown, tests: [] };

  let files;
  if (listed) {
    files = listed;
    for (const f of files)
      if (git(["cat-file", "-e", `${head}:${f}`], root, { allowFail: true }).status !== 0) throw new CheckError(`${f} isn't a file at HEAD (${head.slice(0, 7)}).`);
  } else {
    files = changedFiles(root, base, head)
      .filter((f) => f.status !== "D" && isTestFile(f.path))
      .map((f) => f.path);
  }
  if (!files.length) {
    say(`No test files were added or changed since ${opts.base} (merge base ${base.slice(0, 7)}): nothing to prove, tests is empty.`);
    return section;
  }
  say(`Test files added or changed: ${files.join(", ")}`);

  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-prove-")));
  const headDir = path.join(tmp, "head");
  const baseDir = path.join(tmp, "base");
  const hooksOff = path.join(tmp, "no-hooks");
  fs.mkdirSync(hooksOff);
  const made = [];
  const problems = [];
  try {
    // Branch first: the tests and that they pass.
    addWorktree(root, head, headDir, hooksOff);
    made.push(headDir);
    const branch = [];
    const failing = [];
    for (const [i, rel] of files.entries()) {
      const entry = runFile(headDir, rel, path.join(tmp, `head-${i}.json`));
      if (!entry || (!entry.tests.length && entry.status !== "failed")) {
        say(`${rel}: no tests ran from it on the branch.`);
        continue;
      }
      if (entry.status === "failed" && !entry.tests.some((t) => t.status === "failed"))
        failing.push(`${rel}: the file failed to run: ${excerptOf(clean(entry.message, headDir)) || "no message"}`);
      for (const t of entry.tests) {
        if (t.status === "failed") failing.push(`${rel}: "${t.titlePath.join(" > ")}": ${excerptOf(clean(t.messages.join("\n"), headDir))}`);
        else if (t.status === "passed") branch.push({ file: rel, test: t });
        else say(`${rel}: "${t.titlePath.join(" > ")}" is ${t.status} on the branch, so it proves nothing and is left out.`);
      }
    }
    if (failing.length) throw new CheckError(`These fail on the branch (at ${head.slice(0, 7)}), so they can't show anything about the change. Fix them first:\n${failing.map((f) => `  - ${f}`).join("\n")}`);

    // Then the base, with the branch's versions of the test files.
    addWorktree(root, base, baseDir, hooksOff);
    made.push(baseDir);
    for (const rel of files) {
      const to = path.join(baseDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(headDir, ...rel.split("/")), to);
    }
    const onBase = new Map();
    for (const [i, rel] of files.entries())
      if (branch.some((b) => b.file === rel)) onBase.set(rel, runFile(baseDir, rel, path.join(tmp, `base-${i}.json`)));

    // Sort each branch test by how it did on the base. A title can repeat
    // in a file: the nth on the branch is matched with the nth on the base.
    const seen = new Map();
    for (const { file, test } of branch) {
      const key = JSON.stringify([file, test.titlePath]);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      const entry = onBase.get(file);
      const baseTest = entry?.tests.filter((t) => JSON.stringify(t.titlePath) === JSON.stringify(test.titlePath))[n] ?? null;
      const { bucket, excerpt } = baseBucket(cleanTest(baseTest, baseDir), cleanTest(entry, baseDir));
      section.tests.push({ file, name: test.titlePath.join(" > "), bucket, excerpt });
    }
  } finally {
    for (const dir of made.reverse()) {
      const p = removeWorktree(root, dir);
      if (p) problems.push(p);
    }
    git(["worktree", "prune"], root, { allowFail: true });
    if (!problems.length) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    for (const p of problems) say(`warning: ${p}`);
  }

  const count = (b) => section.tests.filter((t) => t.bucket === b).length;
  say(
    `${section.tests.length} test${section.tests.length === 1 ? "" : "s"}: ${count("failed-on-base")} failed on the base, ${count("could-not-run-on-base")} couldn't run on the base, ${count("passed-on-base")} passed on the base.`,
  );
  return section;
}

// A report entry (a test or a file) with its error text cleaned.
const cleanTest = (entry, dir) =>
  entry && { ...entry, message: clean(entry.message, dir), messages: entry.messages?.map((m) => clean(m, dir)) };

// Error text with the temporary worktree's paths made repo-relative.
function clean(text, dir) {
  let s = String(text ?? "");
  const forms = [dir, dir.replace(/\\/g, "/"), pathToFileURL(dir).href];
  for (const f of forms) s = s.split(`${f}/`).join("").split(`${f}\\`).join("").split(f).join(".");
  return s;
}

try {
  emit(main(), opts.out);
  process.exit(0);
} catch (e) {
  if (e instanceof CheckError || e instanceof GitError) {
    console.error(`The tests-fail-before check couldn't run: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
