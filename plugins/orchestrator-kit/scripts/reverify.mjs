#!/usr/bin/env node
// Re-verifying a ticket after a new commit (design §12). Any commit after the
// verifier's check (a review fix, an owner-check fix, a base merge) leaves
// evidence.json pinned to an older commit. The orchestrator runs this to
// check again what a script can, and rebuild the evidence at the new HEAD,
// without sending the verifier back for what doesn't need it.
//
//   orchestrator-kit-reverify --worktree <dir> --evidence-dir <dir> --app-url <url>
//       (--runner node-test | --command '<template>')
//       [--library <library.json>] [--decisions <decisions.tsv>]
//       [--pr <number>] [--page-url <url>]
//
// It refuses (exit 1, nothing run, nothing written) when the worktree has
// uncommitted changes or isn't on the evidence's branch; when
// <evidence-dir>/evidence.json is missing or invalid; when the verifier's
// draft (<evidence-dir>/draft.json, where the evidence build expects it) is
// missing, or its checklist isn't the evidence's (an item added or removed,
// its words or kind changed, or newly marked FAIL: the verifier builds
// first); and when something it needs to re-run isn't there (nothing answers
// at --app-url, Playwright isn't installed, no shell for the queries). It
// also stops with nothing written when none of the ticket's acceptance cases
// ran at all, when changed-cases can't run or prove-tests can't start, and
// whenever the build refuses. (When prove-tests runs but stops because a
// test fails at HEAD, the evidence keeps the tests-fail-before section it
// had, which `ready` then reports as old, and stderr says why.)
//
// What it re-runs, all at the worktree's HEAD:
//   - the ticket's own acceptance cases: every test tagged @<ticket>, through
//     the library's own config (acceptance/playwright.config.ts) against
//     --app-url, as the verifier re-runs them, so the kit's helper records the
//     commit; their results replace acceptance/.results/ as any run does;
//   - the test files of the `unit` items' `test` entries, with --runner or
//     --command (the same as prove-tests takes), one file at a time;
//   - every `query` entry of a PASS or FAIL item (never an owner item's): its
//     command is run with `sh -c`, the POSIX shell the kit's commands assume
//     (the Bash tool's). On Windows that is Git for Windows' sh: the one on
//     the PATH, or else the one installed next to git. It runs in the
//     worktree with this process's environment, stops after 60 seconds, and
//     its output is what it printed on stdout, trimmed. A query that exits
//     non-zero or runs out of time fails;
//   - prove-tests (--runner or --command) and changed-cases (with --evidence,
//     so the reasons already written carry over), against origin/<base>, or
//     <base> when there is no origin/<base>.
//
// Then it rebuilds evidence.json through the evidence build (planBuild and
// writeBuild in evidence-build.mjs), so every refusal of
// `orchestrator-kit-evidence build` still applies, from the draft with each
// PASS or FAIL item judged again:
//   - everything it re-ran passed: PASS, checked at HEAD;
//   - something failed: FAIL at HEAD, with a note saying what failed and the
//     status it had at the commit it was last checked at;
//   - nothing failed, but the item needs the verifier (it has a `manual`
//     entry, or nothing that can be re-run), or the verifier marked it FAIL
//     (re-verifying never turns a verifier's FAIL into a PASS): it keeps its
//     status, checkedAt, note and entries, so `ready` keeps holding the PR
//     back; only its acceptance entries are the new run's (the videos are
//     re-recorded at the same paths). Listed on stdout.
// Owner confirmations, `pr`, `pageUrl`, reasons and the takenAt of entries
// that can't be re-run carry over as the build carries them; --pr and
// --page-url set the first two. The decisions carry over unless --decisions
// gives the log. The library section is the evidence's own unless --library
// gives a newer run (which must be this branch's: at HEAD or a commit it
// builds on); stderr says how many commits back it ran.
//
// stdout ends with a short summary: what moved to the new commit, what
// failed, what needs the verifier, what needs the owner, and whether the
// evidence is ready for a PR at HEAD (`orchestrator-kit-evidence ready`).
//
// Exit codes: 0 the evidence was rebuilt (whatever the statuses), 1 it
// couldn't be (nothing written), 2 usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { answers, CONFIG, CouldNotRun, findPlaywright } from "./classify-library.mjs";
import { EVIDENCE_FILE, findResults, idKey, planBuild, stepItemId, writeBuild } from "./evidence-build.mjs";
import { meetsExpect, needsVerifier, prReadiness, readEvidence, validateEvidence } from "./evidence-format.mjs";
import { excerptOf, readReport, ReportError, resultsForFile } from "./test-report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const USAGE = `Usage: orchestrator-kit-reverify --worktree <dir> --evidence-dir <dir> --app-url <url>
           (--runner node-test | --command '<template with {file} and {report}>')
           [--library <library.json>] [--decisions <decisions.tsv>] [--pr <number>] [--page-url <url>]`;
export const DRAFT_FILE = "draft.json";
const QUERY_TIMEOUT_MS = 60 * 1000;
const TEST_TIMEOUT_MS = 20 * 60 * 1000;
const ACCEPTANCE_TIMEOUT_MS = 30 * 60 * 1000;
const RESULTS_DIR = "acceptance/.results";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : String(sha));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const firstLine = (s) => String(s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
const tail = (r, n = 15) =>
  `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`
    .trim()
    .split(/\r?\n/)
    .slice(-n)
    .join("\n");
// The environment for what this runs: never this process's own test run's.
const { NODE_TEST_CONTEXT, ...childEnv } = process.env;

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: `${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim() };
}

// --- judging an item ---------------------------------------------------------

// Whether a results file is the ticket's (tagged @<ticket>), as the build
// reads them.
const isTicketsResult = (r, ticket) => (r.tags ?? []).some((t) => idKey(t) === idKey(`@${ticket}`));
// The steps of a test that name item `id`.
const stepsFor = (r, id) => r.steps.filter((s) => stepItemId(s.label) !== null && idKey(stepItemId(s.label)) === idKey(id));

// What went wrong for item `id` in the acceptance re-run, in words ([] when
// nothing did). `old` is the item as the evidence had it; `run` the re-run:
// { results: [acceptance-results.json contents], errors: [...] }. Every test
// that cited the item before must have run again, and every test with a
// step for it must pass: its steps for the item and the test itself.
export function acceptanceFailures(id, old, run) {
  const failures = [];
  const cited = (old?.evidence ?? []).filter((e) => e?.type === "acceptance" && Array.isArray(e.titlePath));
  if (!cited.length && !run) return failures;
  const results = run?.results ?? [];
  const byTest = new Map();
  for (const r of results) {
    const key = JSON.stringify(r.titlePath);
    if (!byTest.has(key)) byTest.set(key, []);
    byTest.get(key).push(r);
  }
  const keys = new Set([...byTest.keys()].filter((k) => byTest.get(k).some((r) => stepsFor(r, id).length)));
  const missing = new Set();
  for (const e of cited) {
    const key = JSON.stringify(e.titlePath);
    if (byTest.has(key)) keys.add(key);
    else if (!missing.has(key)) {
      missing.add(key);
      failures.push(`the acceptance test "${e.test}" (${e.spec}) didn't run${run?.errors?.length ? ` (${run.errors.join("; ")})` : ""}`);
    }
  }
  for (const key of keys) {
    for (const r of byTest.get(key)) {
      const name = `"${r.title}" (acceptance/${r.file})`;
      const steps = stepsFor(r, id);
      const bad = steps.filter((s) => s.status !== "passed");
      if (!steps.length) failures.push(`the acceptance test ${name} no longer has a step labelled "${id}: ..."${r.status !== "passed" && r.error ? ` (it ${r.status} first: ${r.error})` : ""}`);
      for (const s of bad) failures.push(`the step "${s.label}" in ${name} ${s.status}${s.error ? `: ${s.error}` : ""}`);
      if (steps.length && !bad.length && r.status !== "passed") failures.push(`the acceptance test ${name} ${r.status || "didn't finish"} after the step for ${id}${r.error ? `: ${r.error}` : ""}`);
    }
  }
  return failures;
}

// What went wrong with a `unit` item's tests at HEAD ([] when nothing).
// `runs` maps each test file to its run: { entry } (its report entry, null
// when the report has no tests from it) or { error }.
export function testFailures(entries, runs) {
  const failures = [];
  for (const e of entries.filter((x) => x?.type === "test")) {
    const run = runs.get(e.file);
    if (!run) failures.push(`the test file ${e.file} wasn't run`);
    else if (run.error) failures.push(`${e.file} couldn't be run: ${run.error}`);
    else {
      const t = (run.entry?.tests ?? []).find((x) => x.titlePath.join(" > ") === e.name || x.titlePath.join(" ") === e.name);
      if (!t)
        failures.push(
          `the test "${e.name}" isn't in ${e.file} any more${run.entry?.status === "failed" && run.entry.message ? ` (the file failed to run: ${excerptOf(run.entry.message)})` : ""}`,
        );
      else if (t.status !== "passed") failures.push(`the test "${e.name}" (${e.file}) ${t.status}${t.messages.length ? `: ${excerptOf(t.messages.join("\n"))}` : ""}`);
    }
  }
  return failures;
}

// What went wrong with a query's re-run, or null: `run` is { output, code,
// timedOut, stderr }.
export function queryFailure(entry, run) {
  const cmd = `the query \`${entry.command}\``;
  if (run.timedOut) return `${cmd} took longer than ${QUERY_TIMEOUT_MS / 1000} seconds`;
  if (run.code !== 0) return `${cmd} failed (exit ${run.code})${firstLine(run.stderr) ? `: ${firstLine(run.stderr)}` : ""}`;
  if (!meetsExpect(run.output, entry.expect))
    return `${cmd} printed ${JSON.stringify(run.output.length > 200 ? `${run.output.slice(0, 197)}...` : run.output)}, which doesn't meet its expect (${
      Array.isArray(entry.expect?.contains) ? `contains ${entry.expect.contains.map((s) => JSON.stringify(s)).join(", ")}` : `equals ${JSON.stringify(entry.expect?.equals)}`
    })`;
  return null;
}

// The verdict on one checklist item: { verdict, why }. verdict is
//   "owner"     an owner item: the build carries the owner's word;
//   "fail"      something re-run failed: FAIL at HEAD (why: what failed);
//   "verifier"  nothing failed, but only the verifier can move it on: it
//               has a manual entry or nothing re-runnable, or the verifier
//               marked it FAIL (why: which);
//   "pass"      everything re-run passed: PASS at HEAD.
export function judge(draftItem, oldItem, failures) {
  if (draftItem.kind === "owner" || String(draftItem.status).startsWith("OWNER")) return { verdict: "owner", why: null };
  if (failures.length) return { verdict: "fail", why: failures.join("; ") };
  if (draftItem.status === "FAIL") return { verdict: "verifier", why: "the verifier marked it FAIL; what can be re-run passes now, but only the verifier can say it passes" };
  if (needsVerifier(oldItem))
    return {
      verdict: "verifier",
      why: (oldItem?.evidence ?? []).some((e) => e?.type === "manual") ? "it was checked by hand (a manual entry), which only the verifier can redo" : "it has nothing that can be re-run",
    };
  return { verdict: "pass", why: null };
}

// The note on an item that failed its re-run: what failed, and how it was
// when last checked.
export function failNote(why, head, old) {
  const before =
    old?.status === "PASS" ? `It passed when last checked, at ${short(old.checkedAt)}.` : old?.status === "FAIL" ? `It failed when last checked too, at ${short(old.checkedAt)}.` : "";
  return `Re-checked at ${short(head)}: ${why}.${before ? ` ${before}` : ""}`;
}

// The draft to build from: the verifier's, with each failed item FAIL (and
// its note saying why) and each re-run query's output as printed now.
// `verdicts` maps item id -> { verdict, why }; `outputs` maps a draft query
// entry (the object) -> its new output.
export function draftForBuild(draft, verdicts, outputs, head, oldById, extra = {}) {
  const d = structuredClone(draft);
  draft.checklist.forEach((item, i) => {
    const v = verdicts.get(item.id);
    const copy = d.checklist[i];
    (item.evidence ?? []).forEach((e, j) => {
      if (outputs.has(e)) copy.evidence[j].output = outputs.get(e);
    });
    if (v?.verdict === "fail") {
      copy.status = "FAIL";
      copy.note = failNote(v.why, head, oldById.get(item.id));
    }
  });
  Object.assign(d, extra);
  return d;
}

// The built file with every item that needs the verifier as it was: its
// status, checkedAt, note and entries from the evidence before, but the new
// run's acceptance entries (the videos at those paths were just re-recorded).
export function keepForVerifier(data, verdicts, oldById) {
  const checklist = data.checklist.map((item) => {
    if (verdicts.get(item.id)?.verdict !== "verifier") return item;
    const old = oldById.get(item.id);
    const fresh = item.evidence.filter((e) => e.type === "acceptance");
    return { ...old, evidence: [...fresh, ...old.evidence.filter((e) => e.type !== "acceptance")] };
  });
  return { ...data, checklist };
}

// Why the draft's checklist isn't the evidence's ([] when it is): the same
// ids, and for each the same words and kind; and no item the verifier has
// marked FAIL since the last build (a re-verify may have made a PASS a FAIL,
// never the other way).
export function checklistDrift(draft, evidence) {
  const why = [];
  const ids = (list) => new Map(list.filter(isObj).map((i) => [i.id, i]));
  const d = ids(draft.checklist ?? []);
  const e = ids(evidence.checklist ?? []);
  for (const [id, item] of d) {
    const old = e.get(id);
    if (!old) why.push(`${id} is in the draft but not in evidence.json`);
    else if (old.text !== item.text) why.push(`${id}'s words differ between the draft and evidence.json`);
    else if (old.kind !== item.kind) why.push(`${id}'s kind differs between the draft and evidence.json (${item.kind}, ${old.kind})`);
    else if (item.status === "FAIL" && old.status !== "FAIL") why.push(`${id} is FAIL in the draft but ${old.status} in evidence.json`);
  }
  for (const id of e.keys()) if (!d.has(id)) why.push(`${id} is in evidence.json but not in the draft`);
  return why;
}

// --- running things ----------------------------------------------------------

// The POSIX shell for queries: `sh` on the PATH, or on Windows the sh of the
// Git for Windows that runs git. null when there is none.
export function findShell() {
  const works = (sh) => spawnSync(sh, ["-c", "exit 0"], { encoding: "utf8", timeout: 20000 }).status === 0;
  if (works("sh")) return "sh";
  if (process.platform !== "win32") return null;
  const exec = git(["--exec-path"], process.cwd());
  if (!exec.ok) return null;
  // <Git>/mingw64/libexec/git-core -> <Git>
  const root = path.resolve(exec.out, "..", "..", "..");
  for (const sh of [path.join(root, "bin", "sh.exe"), path.join(root, "usr", "bin", "sh.exe")]) if (fs.existsSync(sh) && works(sh)) return sh;
  return null;
}

function runQuery(shell, command, cwd) {
  const r = spawnSync(shell, ["-c", command], { cwd, encoding: "utf8", timeout: QUERY_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: childEnv });
  return {
    output: String(r.stdout ?? "").trim(),
    code: r.status,
    timedOut: r.error?.code === "ETIMEDOUT" || (r.status === null && r.signal !== null),
    stderr: `${r.stderr ?? ""}${r.error && r.error.code !== "ETIMEDOUT" ? r.error.message : ""}`,
  };
}

// Runs test file `rel` in `dir` as prove-tests does (--runner node-test with
// the kit's reporter, or the --command template with {file} and {report}
// passed through environment variables) and returns { entry } or { error }.
const envRef = (name) => (process.platform === "win32" ? `"%${name}%"` : `"$${name}"`);
function runTestFile(dir, rel, report, opts) {
  fs.rmSync(report, { force: true });
  const common = { cwd: dir, encoding: "utf8", timeout: TEST_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 };
  const r = opts.command
    ? spawnSync(opts.command.replaceAll("{file}", envRef("OKIT_FILE")).replaceAll("{report}", envRef("OKIT_REPORT")), {
        ...common,
        shell: true,
        env: { ...childEnv, OKIT_FILE: rel, OKIT_REPORT: report },
      })
    : spawnSync(
        process.execPath,
        ["--test", `--test-reporter=${pathToFileURL(path.join(here, "node-test-json-reporter.mjs")).href}`, `--test-reporter-destination=${report}`, rel],
        { ...common, env: childEnv },
      );
  if (r.error) return { error: r.error.code === "ETIMEDOUT" ? `it took over ${TEST_TIMEOUT_MS / 60000} minutes` : r.error.message };
  if (!fs.existsSync(report)) return { error: `it wrote no JSON report (exit ${r.status}): ${firstLine(tail(r, 5))}` };
  try {
    return { entry: resultsForFile(readReport(fs.readFileSync(report, "utf8")), rel) };
  } catch (e) {
    if (e instanceof ReportError) return { error: `its JSON report can't be read: ${e.message}` };
    throw e;
  }
}

// A Playwright --grep pattern for the ticket's tag and nothing longer
// (@ABC-1 isn't @ABC-12).
export const tagPattern = (ticket) => `@${ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`;

// Runs the ticket's acceptance cases at HEAD against `url`, through the
// library's config: { results, errors } or throws CouldNotRun.
function runAcceptance({ worktree, ticket, url, cli }) {
  const report = path.join(worktree, ...RESULTS_DIR.split("/"), "report.json");
  const started = Date.now();
  const r = spawnSync(process.execPath, [cli, "test", "--config", CONFIG, "--grep", tagPattern(ticket)], {
    cwd: worktree,
    encoding: "utf8",
    timeout: ACCEPTANCE_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...childEnv, ACCEPTANCE_BASE_URL: url },
  });
  if (r.error) throw new CouldNotRun(`running the ticket's acceptance cases failed: ${r.error.code === "ETIMEDOUT" ? `they took over ${ACCEPTANCE_TIMEOUT_MS / 60000} minutes` : r.error.message}\n${tail(r)}`);
  let rep;
  try {
    if (fs.statSync(report).mtimeMs < started - 2000) throw new Error("old");
    rep = JSON.parse(fs.readFileSync(report, "utf8"));
  } catch {
    throw new CouldNotRun(`Playwright didn't write a report running the ticket's acceptance cases (exit ${r.status}):\n${tail(r)}`);
  }
  const errors = (rep.errors ?? []).map((e) => firstLine(e?.message ?? e)).filter(Boolean);
  const dir = path.join(worktree, ...RESULTS_DIR.split("/"));
  const results = [];
  for (const file of fs.existsSync(dir) ? findResults(dir) : []) {
    try {
      const res = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isObj(res) && Array.isArray(res.titlePath) && Array.isArray(res.steps) && isTicketsResult(res, ticket)) results.push(res);
    } catch {}
  }
  return { results, errors, exit: r.status };
}

// Runs a kit script and returns { status, stdout, stderr }.
const runKit = (name, args, cwd) =>
  spawnSync(process.execPath, [path.join(here, name), ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: childEnv });

// --- the command -------------------------------------------------------------

export function parseArgs(argv) {
  const valued = {
    "--worktree": "worktree",
    "--evidence-dir": "evidenceDir",
    "--app-url": "appUrl",
    "--runner": "runner",
    "--command": "command",
    "--library": "library",
    "--decisions": "decisions",
    "--pr": "pr",
    "--page-url": "pageUrl",
  };
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const k = valued[argv[i]];
    if (!k) return { error: `Unknown argument "${argv[i]}".` };
    if (opts[k] !== undefined) return { error: `${argv[i]} is given twice.` };
    if (i + 1 >= argv.length || !argv[i + 1]) return { error: `${argv[i]} needs a value.` };
    opts[k] = argv[++i];
  }
  for (const k of ["worktree", "evidenceDir", "appUrl"]) if (!opts[k]) return { error: `--${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required.` };
  const isUrl = (u, protocols) => {
    try {
      return protocols.includes(new URL(u).protocol);
    } catch {
      return false;
    }
  };
  if (!isUrl(opts.appUrl, ["http:", "https:"])) return { error: `--app-url must be an http(s) URL, not "${opts.appUrl}".` };
  if (!!opts.runner === !!opts.command) return { error: "Give one of --runner node-test or --command '<template>'." };
  if (opts.runner && opts.runner !== "node-test") return { error: `--runner must be node-test, not "${opts.runner}" (use --command for vitest or jest).` };
  // prove-tests's rules for the template, so both runs take the same one.
  if (opts.command && !(opts.command.includes("{file}") && opts.command.includes("{report}")))
    return { error: "--command must contain {file} (the test file) and {report} (where the JSON report goes)." };
  if (opts.command && /["'`^]/.test(opts.command)) return { error: "--command: don't quote in --command (no \" ' ` or ^); the kit quotes {file} and {report} itself." };
  if (opts.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(opts.pr)) return { error: `--pr must be a PR number, not "${opts.pr}".` };
    opts.pr = Number(opts.pr);
  }
  if (opts.pageUrl !== undefined && !isUrl(opts.pageUrl, ["https:"])) return { error: `--page-url must be an https URL, not "${opts.pageUrl}".` };
  return { opts };
}

class Refused extends Error {}

export async function reverify(opts, { say = (m) => process.stderr.write(`${m}\n`), print = (m) => process.stdout.write(`${m}\n`) } = {}) {
  const worktree = path.resolve(opts.worktree);
  const evidenceDir = path.resolve(opts.evidenceDir);
  const file = path.join(evidenceDir, EVIDENCE_FILE);

  // --- refusals, before anything runs ---
  const { data: old, errors } = readEvidence(file);
  if (!old) throw new Refused(`there's no evidence to re-verify: ${errors[0]}`);
  if (errors.length) throw new Refused(`${file} isn't a valid evidence file (${errors.join("; ")}): the verifier rebuilds it first`);
  const draftFile = path.join(evidenceDir, DRAFT_FILE);
  let draft;
  try {
    draft = JSON.parse(fs.readFileSync(draftFile, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw new Refused(`can't read the verifier's draft ${draftFile} (${e.code ?? e.message}): re-verifying rebuilds the evidence from it, so the verifier writes it first`);
  }
  if (!isObj(draft) || !Array.isArray(draft.checklist)) throw new Refused(`${draftFile} isn't an evidence draft (no checklist)`);
  if (draft.ticket !== old.ticket) throw new Refused(`the draft is for ${draft.ticket}, but evidence.json is for ${old.ticket}`);
  const drift = checklistDrift(draft, old);
  if (drift.length) throw new Refused(`the draft's checklist isn't the one in evidence.json (${drift.join("; ")}): the verifier builds the evidence from the new draft first (orchestrator-kit-evidence build)`);

  const head = git(["rev-parse", "--verify", "HEAD"], worktree);
  if (!head.ok) throw new Refused(`${worktree} isn't a git worktree with a commit: ${head.err}`);
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], worktree);
  if (!branch.ok) throw new Refused(`${worktree} isn't on a branch (detached HEAD)`);
  if (branch.out !== old.branch) throw new Refused(`${worktree} is on ${branch.out}, but the evidence is for ${old.branch}`);
  const status = git(["status", "--porcelain=v1", "--untracked-files=all"], worktree);
  if (!status.ok) throw new Refused(`can't read git status in ${worktree}: ${status.err}`);
  if (status.out)
    throw new Refused(
      `${worktree} has uncommitted changes, so the checks can't be pinned to a commit: commit them first:\n${status.out
        .split("\n")
        .slice(0, 15)
        .map((l) => `      ${l}`)
        .join("\n")}`,
    );
  const sha = head.out;
  const baseRef = [`origin/${old.base}`, old.base].find((ref) => git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], worktree).ok);
  if (!baseRef) throw new Refused(`neither origin/${old.base} nor ${old.base} is a branch git knows in ${worktree}`);

  const oldById = new Map(old.checklist.map((i) => [i.id, i]));
  const items = draft.checklist.filter(isObj);
  const judged = items.filter((i) => i.kind !== "owner" && !String(i.status).startsWith("OWNER"));
  const hasAcceptance = old.checklist.some((i) => (i.evidence ?? []).some((e) => e.type === "acceptance"));
  const queries = judged.flatMap((i) => (i.evidence ?? []).filter((e) => isObj(e) && e.type === "query"));
  const testFiles = [...new Set(judged.flatMap((i) => (i.evidence ?? []).filter((e) => isObj(e) && e.type === "test").map((e) => e.file)))];

  let cli = null;
  if (hasAcceptance) {
    try {
      cli = findPlaywright(worktree);
    } catch (e) {
      if (e instanceof CouldNotRun) throw new Refused(`the ticket's acceptance cases can't be re-run: ${e.message}`);
      throw e;
    }
    if (!(await answers(opts.appUrl))) throw new Refused(`nothing answers at ${opts.appUrl}: start the ticket's app (as the verification guide says), then run this again`);
  }
  const shell = queries.length ? findShell() : null;
  if (queries.length && !shell)
    throw new Refused("the database queries can't be re-run: there's no sh (on Windows, Git for Windows' sh: put its bin folder on the PATH, or run this from the Bash tool)");

  // --- the re-runs ---
  say(`Re-verifying ${old.ticket} at ${short(sha)} (the evidence was at ${short(old.commit)}), against ${baseRef}.`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-reverify-"));
  try {
    let run = null;
    if (hasAcceptance) {
      say(`Running the ticket's acceptance cases (tagged @${old.ticket}) against ${opts.appUrl}...`);
      try {
        run = runAcceptance({ worktree, ticket: old.ticket, url: opts.appUrl, cli });
      } catch (e) {
        if (e instanceof CouldNotRun) throw new Refused(e.message);
        throw e;
      }
      // None ran at all: Playwright, the browser or the specs are broken, not
      // the items.
      if (!run.results.length)
        throw new Refused(`none of the ticket's acceptance cases ran (Playwright exit ${run.exit}${run.errors.length ? `: ${run.errors.join("; ")}` : ""}): fix that, then run this again`);
      say(`  ${plural(run.results.length, "test")} ran.`);
    }

    const testRuns = new Map();
    testFiles.forEach((rel, i) => testRuns.set(rel, runTestFile(worktree, rel, path.join(tmp, `unit-${i}.json`), opts)));

    const outputs = new Map();
    const queryRuns = new Map();
    for (const q of queries) {
      const r = runQuery(shell, q.command, worktree);
      queryRuns.set(q, r);
      outputs.set(q, r.output);
    }

    const verdicts = new Map();
    for (const item of items) {
      const oldItem = oldById.get(item.id);
      const failures = [];
      if (item.kind !== "owner" && !String(item.status).startsWith("OWNER")) {
        failures.push(...acceptanceFailures(item.id, oldItem, run));
        failures.push(...testFailures(item.evidence ?? [], testRuns));
        for (const q of (item.evidence ?? []).filter((e) => isObj(e) && e.type === "query")) {
          const f = queryFailure(q, queryRuns.get(q));
          if (f) failures.push(f);
        }
      }
      verdicts.set(item.id, judge(item, oldItem, failures));
    }

    // The sections the scripts make.
    const sections = {};
    const writeSection = (name, value) => {
      if (value === null || value === undefined) return null;
      const f = path.join(tmp, `${name}.json`);
      fs.writeFileSync(f, JSON.stringify(value));
      return f;
    };
    const runnerArgs = opts.command ? ["--command", opts.command] : ["--runner", opts.runner];
    const tfb = path.join(tmp, "tests-fail-before.json");
    const prove = runKit("prove-tests.mjs", ["--worktree", worktree, "--base", baseRef, ...runnerArgs, "--out", tfb], worktree);
    if (prove.status === 0) sections.testsFailBefore = tfb;
    else if (prove.status === 1) {
      say(`The tests-fail-before check didn't run at ${short(sha)}, so the evidence keeps the one from ${short(old.testsFailBefore?.commit)}:\n${prove.stderr.trim()}`);
      sections.testsFailBefore = writeSection("old-tests-fail-before", old.testsFailBefore);
    } else throw new Refused(`prove-tests couldn't start (exit ${prove.status}): ${prove.stderr.trim()}`);
    const cc = path.join(tmp, "changed-cases.json");
    const changed = runKit("changed-cases.mjs", ["--worktree", worktree, "--base", baseRef, "--evidence", file, "--out", cc], worktree);
    if (changed.status !== 0) throw new Refused(`the changed-cases check couldn't run: ${changed.stderr.trim()}`);
    sections.changedCases = cc;
    sections.library = opts.library ? path.resolve(opts.library) : writeSection("library", old.library);

    // The rebuild.
    const extra = {};
    if (opts.pr !== undefined) extra.pr = opts.pr;
    if (opts.pageUrl !== undefined) extra.pageUrl = opts.pageUrl;
    const plan = planBuild({
      draft: draftForBuild(draft, verdicts, outputs, sha, oldById, extra),
      worktree,
      evidenceDir,
      acceptanceDir: run ? path.join(worktree, ...RESULTS_DIR.split("/")) : null,
      sections,
      decisionsFile: opts.decisions ? path.resolve(opts.decisions) : null,
      existing: old,
    });
    for (const n of plan.notes) if (!/^the library ran at /.test(n)) say(`Note: ${n}`);
    if (plan.problems.length)
      throw new Refused(`the evidence can't be rebuilt (${plural(plan.problems.length, "problem")}):\n${plan.problems.map((p) => `  - ${p}`).join("\n")}`);
    let data = keepForVerifier(plan.data, verdicts, oldById);
    if (!opts.decisions) data = { ...data, decisions: old.decisions };
    const invalid = validateEvidence(data);
    if (invalid.length) throw new Refused(`the rebuilt evidence wouldn't be valid: ${invalid.join("; ")}`);

    const lib = data.library;
    if (!lib) say("Library: the whole library hasn't run for this ticket yet.");
    else {
      const n = lib.commit === sha ? 0 : Number(git(["rev-list", "--count", `${lib.commit}..${sha}`], worktree).out);
      say(`Library: ${opts.library ? `from ${opts.library}` : "kept from the evidence"}; it ran at ${short(lib.commit)}, ${n === 0 ? "which is HEAD" : `${plural(n, "commit")} before HEAD`}.`);
    }

    writeBuild({ data, copies: plan.copies }, evidenceDir);
    summary(data, verdicts, oldById, sha, file, print);
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function summary(data, verdicts, oldById, sha, file, print) {
  const at = short(sha);
  const pick = (v) => data.checklist.filter((i) => verdicts.get(i.id)?.verdict === v);
  const passed = pick("pass");
  const failed = pick("fail");
  const verifier = pick("verifier");
  const owner = data.checklist.filter((i) => i.status === "OWNER CHECK" || (i.status === "OWNER CONFIRMED" && i.owner?.confirmedAt !== sha));
  print(`Rebuilt ${file} for ${data.ticket} at ${at}.`);
  print(`Checked again at ${at} and passed (${passed.length})${passed.length ? `: ${passed.map((i) => i.id).join(", ")}` : ""}`);
  print(`Failed at ${at} (${failed.length})${failed.length ? ":" : ""}`);
  for (const i of failed) print(`  - ${i.id} (${i.text}): ${i.note}`);
  print(`Needs the verifier (${verifier.length})${verifier.length ? ":" : ""}`);
  for (const i of verifier) print(`  - ${i.id} (${i.text}): ${verdicts.get(i.id).why}; still as checked at ${short(i.checkedAt)}`);
  print(`Needs the owner (${owner.length})${owner.length ? ":" : ""}`);
  for (const i of owner)
    print(
      `  - ${i.id} (${i.text}): ${
        i.status === "OWNER CONFIRMED"
          ? `confirmed at ${short(i.owner.confirmedAt)}; ask again only if a change since touched it`
          : i.owner?.deferred
            ? "the owner said it can wait"
            : "needs the owner's check"
      }`,
    );
  const missing = prReadiness(data, sha);
  if (!missing.length) print(`Ready for a PR at ${at}.`);
  else {
    print(`Not ready for a PR at ${at}:`);
    for (const m of missing) print(`  - ${m}`);
  }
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
  try {
    return await reverify(opts);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.error(`Not re-verified, nothing written: ${e.message}`);
    return 1;
  }
}

const invoked = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) process.exitCode = await main(process.argv.slice(2));
