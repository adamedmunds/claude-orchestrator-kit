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
//    so that stops the check (exit 1), and so do changed test files whose
//    tests are all skipped or to-do (nothing ran, nothing is proven).
// 3. Runs the same files in a temporary worktree at the merge base, with the
//    branch's versions of them and of every other file it added or changed
//    in a test/, tests/ or __tests__/ folder (fixtures, helpers), and nothing
//    else of the branch, and sorts each test into a bucket:
//      failed-on-base         an assertion failed: the test proves the change
//      could-not-run-on-base  anything else stopped it first: the code it
//                             tests isn't there (an import or export is
//                             missing, a TypeError, even one an
//                             assert.throws or toThrow caught), the file
//                             didn't load, a hook failed, the test wasn't in
//                             the report: proves less
//      passed-on-base         passes without the change: fine for a
//                             refactor, a warning for a feature
//
// The temporary worktrees use the ticket worktree's node_modules through a
// link (a junction on Windows). On Windows `git worktree remove --force`
// follows a junction and empties what it points at, so: each temporary
// worktree is locked (git won't remove it without being told twice) with a
// reason saying so; the check removes the link itself before unlocking and
// removing the worktree, when it ends, whether it worked or not, and when it
// is interrupted (Ctrl+C); and a run killed outright leaves an owner file
// that the next run reads to clear its leftovers the same way. Tools the
// tests run may still write caches into the real node_modules through the
// link (vitest's .vite, say), as they would in the ticket worktree.
//
// How tests are run, one file at a time, each with a JSON report:
//   --runner node-test   Node's own test runner (node --test), with the
//                        kit's JSON reporter (node-test-json-reporter.mjs)
//   --command '<template>'  any runner that writes jest's JSON report shape
//                        (jest, vitest). {file} is replaced by the test file
//                        and {report} by where the report goes, already
//                        quoted (through environment variables, so nothing in
//                        a file name reaches the shell): don't put quotes
//                        around them.
//     vitest: 'npx vitest run {file} --reporter=json --outputFile={report}'
//     jest:   'npx jest {file} --json --outputFile={report}'
//
// Prints the evidence file's testsFailBefore section (reference/
// evidence-format.md) as JSON, or writes it to --out. With no new or changed
// test files, the section has `tests: []`, and stderr says so.
//
// Exit codes: 0 the check ran (whatever the buckets), 1 it couldn't (git
// failed, a test failed on the branch, no changed test ran on the branch, a
// report is missing or unreadable), 2 usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { branchPoint, changedFiles, emit, git, GitError, parseArgs } from "./branch-lib.mjs";
import { baseBucket, excerptOf, isTestFile, isTestSupportFile, readReport, ReportError, resultsForFile } from "./test-report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPORTER = path.join(here, "node-test-json-reporter.mjs");
const USAGE = `Usage: orchestrator-kit-prove-tests --worktree <dir> --base <ref> --runner node-test [--files a,b] [--out <file>]
       orchestrator-kit-prove-tests --worktree <dir> --base <ref> --command '<template with {file} and {report}>' [--files a,b] [--out <file>]`;
const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const TMP_PREFIX = "orch-kit-prove-";
const OWNER = "owner.json";
const LOCK_REASON = "orchestrator-kit prove-tests: remove the node_modules link first, never git worktree remove --force through it";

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
// A placeholder inside a quoted part of the template ("file: {file}") would
// end up outside the quotes it is filled in with: refused.
function placeholderInQuotes(template) {
  let quote = null;
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (quote === null && (template.startsWith("{file}", i) || template.startsWith("{report}", i))) continue;
    if (quote !== null && (template.startsWith("{file}", i) || template.startsWith("{report}", i))) return true;
    if (c === '"' || c === "'" || c === "`") quote = quote === null ? c : quote === c ? null : quote;
  }
  return false;
}
if (opts.command && placeholderInQuotes(opts.command))
  usage("--command: don't put {file} or {report} inside quotes; they are filled in already quoted.");
const listed = opts.files === undefined ? null : opts.files.split(",").map((f) => f.trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);
if (listed && !listed.length) usage("--files needs at least one file.");
if (listed?.some((f) => path.isAbsolute(f) || f.split("/").includes(".."))) usage("--files takes paths relative to the repo root, without '..'.");

// What the evidence shows as the command run (no machine-specific paths).
const commandShown = opts.command
  ? opts.command.replaceAll("{file}", "<file>").replaceAll("{report}", "<report>")
  : "node --test --test-reporter=<orchestrator-kit>/scripts/node-test-json-reporter.mjs --test-reporter-destination=<report> <file>";

// --- running one file --------------------------------------------------------
// The runner must report to its own file, not to a test run this check was
// started from.
const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
// The template's {file} and {report} become environment variables the shell
// expands once, inside double quotes: a file name's %, $, & or quotes never
// become shell syntax.
const envRef = (name) => (process.platform === "win32" ? `"%${name}%"` : `"$${name}"`);
const fromTemplate = (template) => template.replaceAll("{file}", envRef("OKIT_FILE")).replaceAll("{report}", envRef("OKIT_REPORT"));

// Runs test file `rel` in `dir` and returns its entry from the JSON report
// (null when the report has no entry for it: no tests in it).
function runFile(dir, rel, report) {
  fs.rmSync(report, { force: true });
  const common = { cwd: dir, encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 };
  const r = opts.command
    ? spawnSync(fromTemplate(opts.command), { ...common, shell: true, env: { ...childEnv, OKIT_FILE: rel, OKIT_REPORT: report } })
    : spawnSync(process.execPath, ["--test", `--test-reporter=${pathToFileURL(REPORTER).href}`, `--test-reporter-destination=${report}`, rel], { ...common, env: childEnv });
  const output = () =>
    `${r.stdout ?? ""}\n${r.stderr ?? ""}`
      .trim()
      .split(/\r?\n/)
      .slice(-15)
      .join("\n");
  if (r.error) throw new CheckError(`running ${rel} failed: ${r.error.code === "ETIMEDOUT" ? `it took over ${RUN_TIMEOUT_MS / 60000} minutes` : r.error.message}\n${output()}`);
  if (!fs.existsSync(report)) throw new CheckError(`running ${rel} wrote no JSON report (exit ${r.status}). Its output ended:\n${output()}`);
  try {
    const results = readReport(fs.readFileSync(report, "utf8"));
    const entry = resultsForFile(results, rel);
    // A report about other files only: the runner didn't run this one.
    if (!entry && results.length) throw new CheckError(`the JSON report from running ${rel} is about other files (${results.map((f) => f.name).join(", ")}), not ${rel}.`);
    return entry;
  } catch (e) {
    if (e instanceof ReportError) throw new CheckError(`the JSON report from running ${rel} can't be read: ${e.message}`);
    throw e;
  }
}

// --- temporary worktrees -----------------------------------------------------
const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// A detached, locked worktree of `commit` at `dir`, with the ticket
// worktree's node_modules linked in. Hooks are off: nothing of the repo's
// runs on the checkout. `made` gets the folder as soon as git has it, so a
// failure from here on still cleans it up.
function addWorktree(root, commit, dir, hooksOff, made) {
  git(["-c", `core.hooksPath=${hooksOff}`, "worktree", "add", "--detach", "--lock", "--reason", LOCK_REASON, "--quiet", dir, commit], root);
  made.push(dir);
  const modules = path.join(root, "node_modules");
  if (!fs.existsSync(modules)) return;
  const link = path.join(dir, "node_modules");
  if (exists(link)) throw new CheckError(`the commit ${commit.slice(0, 7)} has a node_modules folder in git, so the ticket worktree's node_modules can't be linked in.`);
  try {
    fs.symlinkSync(modules, link, process.platform === "win32" ? "junction" : "dir");
  } catch (e) {
    throw new CheckError(`couldn't link node_modules into the temporary worktree: ${e.message}`);
  }
}

// Removes a temporary worktree: the node_modules link first (so nothing
// that deletes the folder can follow it into the real node_modules), then
// unlocks and removes the worktree. Returns a problem in words, or null.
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
    if (exists(link)) return `couldn't remove the node_modules link in ${dir}, so the worktree was left locked (remove the link, then the worktree)`;
  }
  git(["worktree", "unlock", dir], root, { allowFail: true });
  const r = git(["worktree", "remove", "--force", dir], root, { allowFail: true });
  if (r.status !== 0 && exists(dir)) return `git couldn't remove the temporary worktree ${dir}: ${String(r.stderr).trim()}`;
  return null;
}

// Whether process `pid` is still running.
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Clears what an earlier run that was killed left behind: this repo's
// worktrees that are a run's own (head or base in an orch-kit-prove-*
// folder holding its owner file, locked with this check's reason) and
// whose owner isn't running any more, link first.
function sweep(root) {
  const listing = git(["worktree", "list", "--porcelain"], root, { allowFail: true }).stdout ?? "";
  const dirs = listing
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .filter((lines) => lines.includes(`locked ${LOCK_REASON}`))
    .map((lines) => lines.find((l) => l.startsWith("worktree ")))
    .filter(Boolean)
    .map((l) => path.resolve(l.slice("worktree ".length)))
    .filter((d) => ["head", "base"].includes(path.basename(d)) && path.basename(path.dirname(d)).startsWith(TMP_PREFIX));
  const owners = new Set();
  for (const dir of dirs) {
    const parent = path.dirname(dir);
    let owner = null;
    try {
      owner = JSON.parse(fs.readFileSync(path.join(parent, OWNER), "utf8"));
    } catch {
      continue; // not one of ours after all
    }
    if (owner.host !== os.hostname()) continue; // another machine sharing the folder: its pid means nothing here
    if (owner.pid !== process.pid && alive(owner.pid)) continue; // another run, still going
    const p = removeWorktree(root, dir);
    if (p) say(`warning: an earlier run's leftovers: ${p}`);
    else {
      say(`Removed a temporary worktree an earlier, interrupted run left: ${dir}`);
      owners.add(parent);
    }
  }
  git(["worktree", "prune"], root, { allowFail: true });
  for (const parent of owners) if (!fs.readdirSync(parent).some((n) => n === "head" || n === "base")) fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
}

// What to clean up, kept where a signal handler can reach it.
const live = { root: null, tmp: null, made: [] };
function cleanUp() {
  const problems = [];
  for (const dir of live.made.splice(0).reverse()) {
    const p = removeWorktree(live.root, dir);
    if (p) problems.push(p);
  }
  if (live.root) git(["worktree", "prune"], live.root, { allowFail: true });
  if (live.tmp && !problems.length) fs.rmSync(live.tmp, { recursive: true, force: true, maxRetries: 3 });
  live.tmp = null;
  for (const p of problems) say(`warning: ${p}`);
}
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])
  process.on(signal, () => {
    say(`Stopped (${signal}): removing the temporary worktrees.`);
    cleanUp();
    process.exit(code);
  });

// --- the check ---------------------------------------------------------------
function main() {
  const { root, head, base } = branchPoint(path.resolve(opts.worktree), opts.base);
  sweep(root);
  const section = { commit: head, baseCommit: base, command: commandShown, tests: [] };

  const changed = changedFiles(root, base, head).filter((f) => f.status !== "D");
  let files;
  if (listed) {
    files = listed;
    for (const f of files)
      if (git(["cat-file", "-e", `${head}:${f}`], root, { allowFail: true }).status !== 0) throw new CheckError(`${f} isn't a file at HEAD (${head.slice(0, 7)}).`);
  } else files = changed.filter((f) => isTestFile(f.path)).map((f) => f.path);
  if (!files.length) {
    say(`No test files were added or changed since ${opts.base} (merge base ${base.slice(0, 7)}): nothing to prove, tests is empty.`);
    return section;
  }
  say(`Test files added or changed: ${files.join(", ")}`);
  // Copied to the base with the test files: everything else the branch
  // added or changed in the test folders (fixtures, helpers).
  const support = changed.map((f) => f.path).filter((f) => isTestSupportFile(f) && !files.includes(f));

  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)));
  fs.writeFileSync(path.join(tmp, OWNER), JSON.stringify({ pid: process.pid, host: os.hostname(), repo: root }));
  Object.assign(live, { root, tmp, made: [] });
  const headDir = path.join(tmp, "head");
  const baseDir = path.join(tmp, "base");
  const hooksOff = path.join(tmp, "no-hooks");
  fs.mkdirSync(hooksOff);
  try {
    // Branch first: the tests and that they pass.
    addWorktree(root, head, headDir, hooksOff, live.made);
    const branch = [];
    const failing = [];
    let reported = 0;
    for (const [i, rel] of files.entries()) {
      const entry = runFile(headDir, rel, path.join(tmp, `head-${i}.json`));
      if (!entry || (!entry.tests.length && entry.status !== "failed")) {
        say(`${rel}: no tests ran from it on the branch.`);
        continue;
      }
      reported += entry.tests.length;
      if (entry.status === "failed" && !entry.tests.some((t) => t.status === "failed"))
        failing.push(`${rel}: the file failed to run: ${excerptOf(clean(entry.message, headDir)) || "no message"}`);
      for (const t of entry.tests) {
        if (t.status === "failed") failing.push(`${rel}: "${t.titlePath.join(" > ")}": ${excerptOf(clean(t.messages.join("\n"), headDir))}`);
        else if (t.status === "passed") branch.push({ file: rel, test: t });
        else say(`${rel}: "${t.titlePath.join(" > ")}" is ${t.status} on the branch, so it proves nothing and is left out.`);
      }
    }
    if (failing.length) throw new CheckError(`These fail on the branch (at ${head.slice(0, 7)}), so they can't show anything about the change. Fix them first:\n${failing.map((f) => `  - ${f}`).join("\n")}`);
    if (reported && !branch.length)
      throw new CheckError(`none of the ${reported} test${reported === 1 ? "" : "s"} in the changed test files ran on the branch (all skipped or to do), so nothing is proven. Make them run, or say why the ticket has no test.`);

    // Then the base, with the branch's versions of the test files and the
    // test folders' other changed files.
    addWorktree(root, base, baseDir, hooksOff, live.made);
    for (const rel of [...files, ...support]) {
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
    cleanUp();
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
