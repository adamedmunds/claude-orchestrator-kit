#!/usr/bin/env node
// Re-verifying a ticket after a new commit (design §12). Any commit after the
// verifier's check (a review fix, an owner-check fix, a base merge) leaves
// evidence.json pinned to an older commit. The orchestrator runs this to
// check again what a script can, and rebuild the evidence at the new HEAD,
// without sending the verifier back for what doesn't need it.
//
//   orchestrator-kit-reverify --worktree <dir> --evidence-dir <dir> --app-url <url | none> [--app-url <url> ...]
//       [--service-url <url> ...]
//       (--runner node-test | --command '<template>')
//       [--library <library.json>] [--decisions <decisions.tsv>]
//       [--pr <number>] [--page-url <url>] [--query-timeout <seconds>] [--workers <n>]
//       [--whole-library [--use-last-run] [--base-url <url | none>] [--base-commit <ref>] [--migration-slot]]
//
// --whole-library runs the whole acceptance library ("The whole library",
// below) in place of the ticket's own cases. The rest is the same.
//
// It refuses (exit 1, nothing run, nothing written) when:
//   - the worktree has uncommitted changes, or isn't on the evidence's branch;
//   - <evidence-dir>/evidence.json is missing or invalid;
//   - the verifier's draft (<evidence-dir>/draft.json, where the evidence
//     build expects it) is missing, fails the build's own draft checks, or
//     isn't what evidence.json was built from: an item added or removed, its
//     words or kind changed, newly marked FAIL, or any evidence entry the
//     draft gives (a test, a query's command or expect, a screenshot, ...)
//     added, removed or changed. The verifier builds first. So only queries
//     and tests evidence.json already has are ever run;
//   - a screenshot or file the draft names isn't in the evidence folder
//     (re-verifying takes no new screenshots: a draft entry's `from` is
//     ignored, and the file already there stands, with its takenAt);
//   - an app isn't one to trust with the new commit. An app started before
//     the latest commit may still run the old code, and would pass it as the
//     new. So each --app-url (one for each app process the verification
//     guide starts; the first is the one the acceptance cases run against)
//     must be on this machine (localhost, 127.0.0.1 or [::1]); exactly one
//     process must be listening on its port (none, or more than one, is
//     refused); that process's start time must be readable; and it must
//     have started in a later second than HEAD last moved in the worktree
//     (app-check.mjs, which the evidence build shares, says how both are
//     found). The message names the process and its pid, so a proxy in
//     front of the app (Docker's, say) is recognisable. Then each app must
//     answer HTTP at its URL. --service-url names a service of the shared
//     local stack (as the build takes it: trusted, never the ticket's app);
//     it's passed to the build, and a port given as both is refused.
//     --app-url none, on its own, is for a ticket with no app checks (as the
//     build takes it): no app is looked for, and evidence that has
//     acceptance results is refused;
//   - Playwright isn't installed, or there's no shell for the queries.
// It also stops with nothing written when none of the ticket's acceptance
// cases ran at all, when changed-cases can't run or prove-tests can't start,
// and whenever the build refuses. (When prove-tests runs but stops because a
// test fails at HEAD, the evidence keeps the tests-fail-before section it
// had, which `ready` then reports as old, and stderr says why.)
//
// What it re-runs, all at the worktree's HEAD:
//   - the ticket's own acceptance cases: every test tagged @<ticket>, through
//     the library's own config (acceptance/playwright.config.ts) against
//     --app-url, as the verifier re-runs them, so the kit's helper records the
//     commit; their results replace acceptance/.results/ as any run does.
//     --workers goes to Playwright. With --whole-library, the whole library
//     instead. A TypeScript loader in NODE_OPTIONS (tsx, say) isn't passed to
//     Playwright (playwright-env.mjs); the unit tests get it;
//   - the test files of the items' `test` entries, with --runner or
//     --command (the same as prove-tests takes), one file at a time;
//   - every `query` entry of a PASS or FAIL item (never an owner item's): its
//     command is run with `sh -c`, the POSIX shell the kit's commands assume
//     (the Bash tool's). On Windows that is Git for Windows' sh: the one on
//     the PATH, or else the one installed next to git. It runs in the
//     worktree with this process's environment, is stopped after
//     --query-timeout seconds (default 60), and its output is what it printed
//     on stdout, trimmed. A query that exits non-zero or runs out of time
//     fails;
//   - prove-tests (--runner or --command) and changed-cases (with --evidence,
//     so the reasons already written carry over), against origin/<base>, or
//     <base> when there is no origin/<base>.
// Whatever runs out of time is stopped with everything it started, and so is
// whatever is running when this command is interrupted. On macOS and Linux
// that is its own process group. On Windows a query's sh first notes its
// MSYS pid, and its MSYS process group is killed through MSYS's own `kill`
// (Windows' parent links don't reach a shell's children once their parent
// has exited or exec'd); then every process below the run's own, found by
// walking Win32_Process's parent ids, is stopped with `taskkill /F`, deepest
// first, unless the run has already exited (its pid may be another's by then).
//
// Then it rebuilds evidence.json through the evidence build (planBuild and
// writeBuild in evidence-build.mjs, given every --app-url), so every refusal
// of `orchestrator-kit-evidence build` still applies, its app check
// included: every re-run result must have started after the apps did and
// been answered only by the processes listening on their ports, and no
// tracked file may have been written since the first app started (so a
// unit test that rewrites a tracked file, a golden file say, makes the
// rebuild refuse: that's for the repo's verification guide). It rebuilds from
// the draft with each
// PASS or FAIL item judged again:
//   - everything it re-ran passed: PASS, checked at HEAD;
//   - something failed: FAIL at HEAD, with a note saying what failed and the
//     status it had at the commit it was last checked at;
//   - nothing failed, but the item needs the verifier (it has a `manual`
//     entry, or nothing that can be re-run), or the verifier marked it FAIL
//     (re-verifying never turns a verifier's FAIL into a PASS): it stays as it
//     was (status, checkedAt, note and entries), so `ready` keeps holding the
//     PR back, and the videos and results files its entries point at are
//     left as they were. Only when another item needs the new run's copy of
//     one of those files does that entry become the new run's. Listed on
//     stdout.
// Owner confirmations, `pr`, `pageUrl`, reasons and the takenAt of entries
// that can't be re-run carry over as the build carries them; --pr and
// --page-url set the first two. The decisions carry over unless --decisions
// gives the log. The library section is the evidence's own unless --library
// gives a newer run (which must be this branch's: at HEAD or a commit it
// builds on); stderr says how many commits back it ran.
//
// The whole library (--whole-library, for the run before a PR). The library
// runs with no filter against the first --app-url, for at most 4 hours, and
// the ticket's own results come from that run. classifyLibrary
// (classify-library.mjs) sorts the failures outside the ticket's own cases,
// and the sorted run becomes the evidence's library section:
//   - none failed: no base app is needed, whether or not one was given;
//   - some failed, and --base-url, --base-url none or --migration-slot says
//     what to compare against (as classify-library takes them): each is
//     re-run on both apps and sorted;
//   - some failed, and none of those was given: exit 3 with nothing written.
//     stdout names each failed case and says what to run next: the same
//     command with --use-last-run and the base app.
// --use-last-run takes the run already in acceptance/.results/ and doesn't
// run the library again. Whichever run it is, it's refused when it:
//   - isn't one finished run of the whole library as committed (what
//     classifyLibrary refuses);
//   - has a result, of any ticket's case, stamped with a commit that isn't
//     HEAD or with uncommitted changes. classifyLibrary stamps the section
//     with HEAD, so this is what keeps a run made at an older commit out;
//   - started before the apps did, or doesn't say when it started. The apps
//     must have started after HEAD last moved, so this keeps an older
//     commit's run out too when no result names its commit;
//   - ran against another app than --app-url;
//   - has results a later, unfinished run wrote.
// The sorted section, as the sort gave it, is also written to library.json in
// the evidence folder, by the same final write as evidence.json. It works for
// a ticket with no acceptance cases of its own; a repo with no library
// ("acceptance": false) is refused.
//
// stdout ends with a short summary: what moved to the new commit, what
// failed, what needs the verifier, what needs the owner, and whether the
// evidence is ready for a PR at HEAD (`orchestrator-kit-evidence ready`). With
// --whole-library it also has the library's counts, the ticket's own cases
// that failed, each failure outside them and what the sort found, the cases
// to tag @flaky and the cases that need a fix ticket.
//
// Exit codes: 0 the evidence was rebuilt (whatever the statuses), 1 it
// couldn't be (nothing written), 2 usage, 3 --whole-library found failures to
// compare with the base and was given no base (nothing written).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { needsLibraryAt } from "../hooks/config.mjs";
import { checkApp, latestStart, REVERIFY_WORDS } from "./app-check.mjs";
import { answers, classifyLibrary, CONFIG, CouldNotRun, findPlaywright, NotWhole, partialRun, rerun, sameApp } from "./classify-library.mjs";
import { checkDraft, checkSource, EVIDENCE_FILE, findResults, idKey, IMAGE_EXTS, planBuild, stepItemId, writeBuild } from "./evidence-build.mjs";
import { KINDS, meetsExpect, needsVerifier, prReadiness, readEvidence, validateEvidence } from "./evidence-format.mjs";
import { playwrightEnv } from "./playwright-env.mjs";
import { excerptOf, readReport, ReportError, resultsForFile } from "./test-report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const USAGE = `Usage: orchestrator-kit-reverify --worktree <dir> --evidence-dir <dir> --app-url <url, or none> [--app-url <another app's URL> ...]
           [--service-url <a shared local stack service's URL> ...]
           (--runner node-test | --command '<template with {file} and {report}>')
           [--library <library.json>] [--decisions <decisions.tsv>] [--pr <number>] [--page-url <url>]
           [--query-timeout <seconds>] [--workers <n>]
       The whole acceptance library, in place of the ticket's own cases (the run before a PR):
           --whole-library [--use-last-run] [--base-url <the base app's URL, or none>] [--base-commit <sha or ref>] [--migration-slot]
           Exit 3: a case outside the ticket's own failed, and nothing says what to compare it with. Nothing is
           written; start the base app, then run the same command again with --use-last-run, --base-url and --base-commit.`;
export const DRAFT_FILE = "draft.json";
export const LIBRARY_FILE = "library.json";
const QUERY_TIMEOUT_S = 60;
const TEST_TIMEOUT_MS = 20 * 60 * 1000;
// These only stop a run that hangs. They are this long because the time cases
// wait for a place counts too, and other tickets may hold the places ("The
// queue" in templates/acceptance/_kit/ac.ts).
const ACCEPTANCE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const LIBRARY_TIMEOUT_MS = 4 * 60 * 60 * 1000;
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

// What went wrong with an item's tests at HEAD ([] when nothing). `runs`
// maps each test file to its run: { entry } (its report entry, null when the
// report has no tests from it) or { error }.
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
// timedOut, stderr, seconds } (seconds: the time it was given).
export function queryFailure(entry, run) {
  const cmd = `the query \`${entry.command}\``;
  if (run.timedOut) return `${cmd} took longer than ${plural(run.seconds ?? QUERY_TIMEOUT_S, "second")}, so it was stopped`;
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
// its note saying why), each re-run query's output as printed now, and no
// `from` on any screenshot or file entry (re-verifying takes no new
// screenshots: the file already in the evidence folder stands, and keeps its
// takenAt). `verdicts` maps item id -> { verdict, why }; `outputs` maps a
// draft query entry (the object) -> its new output.
export function draftForBuild(draft, verdicts, outputs, head, oldById, extra = {}) {
  const d = structuredClone(draft);
  draft.checklist.forEach((item, i) => {
    const v = verdicts.get(item.id);
    const copy = d.checklist[i];
    (item.evidence ?? []).forEach((e, j) => {
      if (outputs.has(e)) copy.evidence[j].output = outputs.get(e);
      if (e.type === "screenshot" || e.type === "file") delete copy.evidence[j].from;
    });
    if (v?.verdict === "fail") {
      copy.status = "FAIL";
      copy.note = failNote(v.why, head, oldById.get(item.id));
    }
  });
  Object.assign(d, extra);
  return d;
}

// The built file with every item that needs the verifier as it was before:
// status, checkedAt, note and entries. The files those entries point at
// (videos, results files) are left as they were: the new run's copies of
// them aren't made, unless another item's new entries point at the same
// file, in which case the kept entry becomes the new run's for that test,
// so no entry points at a file that isn't what it says. Returns { data,
// copies }.
export function keepForVerifier(data, copies, verdicts, oldById) {
  const kept = (item) => verdicts.get(item.id)?.verdict === "verifier";
  const files = (e) => (e?.type === "acceptance" ? [e.video, e.results].filter(Boolean) : []);
  const needed = new Set(data.checklist.filter((i) => !kept(i)).flatMap((i) => i.evidence.flatMap(files)));
  const keptFiles = new Set();
  const checklist = data.checklist.map((item) => {
    if (!kept(item)) return item;
    const old = oldById.get(item.id);
    const fresh = item.evidence.filter((e) => e.type === "acceptance");
    const same = (a, b) => JSON.stringify(a.titlePath) === JSON.stringify(b.titlePath);
    const evidence = old.evidence.map((e) => {
      if (!files(e).some((f) => needed.has(f))) return e;
      return fresh.find((f) => same(f, e) && f.step === e.step) ?? fresh.find((f) => same(f, e)) ?? e;
    });
    for (const f of evidence.flatMap(files)) keptFiles.add(f);
    return { ...old, evidence };
  });
  return { data: { ...data, checklist }, copies: copies.filter((c) => needed.has(c.to) || !keptFiles.has(c.to)) };
}

// An evidence entry as the draft gives it, for comparing a draft with the
// evidence built from it: without what the build or a re-run adds or drops
// (takenAt, from, a query's output), keys in order.
function entryKey(e) {
  const { takenAt, from, ...rest } = e;
  if (rest.type === "query") delete rest.output;
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return JSON.stringify(sorted(rest));
}

// Why the draft isn't what evidence.json was built from ([] when it is): the
// same item ids, and for each the same words, kind and evidence entries
// (all but the acceptance entries, which come from the results files); and
// no item the verifier has marked FAIL since the last build (a re-verify may
// have made a PASS a FAIL, never the other way).
export function checklistDrift(draft, evidence) {
  const why = [];
  const ids = (list) => new Map(list.filter(isObj).map((i) => [i.id, i]));
  const d = ids(draft.checklist ?? []);
  const e = ids(evidence.checklist ?? []);
  const entries = (item) => (Array.isArray(item.evidence) ? item.evidence : []).filter((x) => isObj(x) && x.type !== "acceptance").map(entryKey);
  for (const [id, item] of d) {
    const old = e.get(id);
    if (!old) why.push(`${id} is in the draft but not in evidence.json`);
    else if (old.text !== item.text) why.push(`${id}'s words differ between the draft and evidence.json`);
    else if (old.kind !== item.kind) why.push(`${id}'s kind differs between the draft and evidence.json (${item.kind}, ${old.kind})`);
    else if (item.status === "FAIL" && old.status !== "FAIL") why.push(`${id} is FAIL in the draft but ${old.status} in evidence.json`);
    else if (JSON.stringify(entries(item)) !== JSON.stringify(entries(old)))
      why.push(`${id}'s evidence entries (tests, queries, screenshots, ...) differ between the draft and evidence.json`);
  }
  for (const id of e.keys()) if (!d.has(id)) why.push(`${id} is in evidence.json but not in the draft`);
  return why;
}

// The build's own checks on the draft, before anything runs: its keys and
// shape (the build's checkDraft), each item's status for its kind, and each
// screenshot or file it names already in the evidence folder.
export function draftProblems(draft, evidenceDir) {
  const problems = [];
  checkDraft(draft, problems);
  if (!isObj(draft) || !Array.isArray(draft.checklist)) return problems;
  for (const item of draft.checklist.filter(isObj)) {
    if (!KINDS.includes(item.kind)) continue; // the build's checks say so
    const allowed = item.kind === "owner" ? ["OWNER CHECK", "OWNER CONFIRMED"] : ["PASS", "FAIL"];
    if (!allowed.includes(item.status)) problems.push(`draft ${item.id}: a ${item.kind} item's status is ${allowed.join(" or ")}, not ${JSON.stringify(item.status)}`);
    for (const e of (Array.isArray(item.evidence) ? item.evidence : []).filter((x) => isObj(x) && (x.type === "screenshot" || x.type === "file"))) {
      const p = String(e.path ?? "");
      if (!p || p.includes("\\") || p.includes(":") || p.startsWith("/") || p.split("/").some((x) => x === "" || x === "." || x === ".."))
        problems.push(`draft ${item.id}: ${JSON.stringify(e.path)} isn't a path inside the evidence folder`);
      else {
        const bad = checkSource(path.join(evidenceDir, ...p.split("/")), { inside: evidenceDir, exts: e.type === "screenshot" ? IMAGE_EXTS : null, what: `${item.id}: the evidence file` });
        if (bad) problems.push(`${bad} (re-verifying takes no new screenshots or files: the verifier puts it back)`);
      }
    }
  }
  return problems;
}

// --- running things ----------------------------------------------------------

// The POSIX shell for queries: `sh` on the PATH, or on Windows the sh of the
// Git for Windows that runs git. null when there is none.
export function findShell() {
  const works = (sh) => spawnSync(sh, ["-c", "exit 0"], { encoding: "utf8", timeout: 20000, windowsHide: true }).status === 0;
  if (works("sh")) return "sh";
  if (process.platform !== "win32") return null;
  const exec = git(["--exec-path"], process.cwd());
  if (!exec.ok) return null;
  // <Git>/mingw64/libexec/git-core -> <Git>
  const root = path.resolve(exec.out, "..", "..", "..");
  for (const sh of [path.join(root, "bin", "sh.exe"), path.join(root, "usr", "bin", "sh.exe")]) if (fs.existsSync(sh) && works(sh)) return sh;
  return null;
}

// Every process on this Windows machine: [{ pid, ppid, created }] (created
// in ms), from one Win32_Process listing.
function windowsProcesses() {
  const cmd =
    "Get-CimInstance Win32_Process | ForEach-Object { $t = ''; if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }; [string]$_.ProcessId + [char]9 + [string]$_.ParentProcessId + [char]9 + $t }";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  return String(r.stdout ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      const [pid, ppid, t] = l.split("\t");
      return { pid: Number(pid), ppid: Number(ppid), created: Date.parse(t) || 0 };
    });
}

// `root` and the processes below it, deepest first, from a listing of every
// process. A process counts as a child only when it was created after its
// parent, so a parent's pid that Windows has since given to another process
// doesn't pull that process's children in.
export function descendants(root, processes) {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const order = [root];
  const seen = new Set([root]);
  for (let i = 0; i < order.length; i++) {
    const parent = byPid.get(order[i]);
    for (const p of processes)
      if (p.ppid === order[i] && !seen.has(p.pid) && (!parent || p.created >= parent.created)) {
        seen.add(p.pid);
        order.push(p.pid);
      }
  }
  return order.reverse();
}

// Stops a run started by runTree and everything it started. `run` is
// { pid, exited, msys }: msys ({ shell, pidFile }) when the run is Git for
// Windows' sh, which wrote its own MSYS pid to pidFile.
//   - Windows, msys: its MSYS process group, from MSYS's own kill. MSYS
//     keeps that group when Windows' parent links are already broken (a
//     command whose shell has exited or exec'd), and after the shell itself
//     has ended.
//   - Windows: each process below the run's, deepest first (taskkill /F),
//     but only while the run hasn't exited: after that its pid may be
//     another process's.
//   - macOS, Linux: its process group (it was started as the group's
//     leader); a group's id isn't given out again while the group has a
//     member.
export function killTree(run) {
  if (!run?.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-run.pid, "SIGKILL");
    } catch {
      if (!run.exited)
        try {
          process.kill(run.pid, "SIGKILL");
        } catch {}
    }
    return;
  }
  if (run.msys) {
    let group = "";
    try {
      group = fs.readFileSync(run.msys.pidFile, "utf8").trim();
    } catch {}
    if (/^[1-9]\d*$/.test(group)) spawnSync(run.msys.shell, ["-c", `kill -KILL -- -${group}`], { windowsHide: true, stdio: "ignore", timeout: 30000 });
  }
  if (!run.exited)
    for (const pid of descendants(run.pid, windowsProcesses())) spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore", timeout: 30000 });
}

// What's running now, so an interruption of the command stops it too.
const running = new Set();
function stopOnSignals() {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])
    process.on(signal, () => {
      for (const run of running) killTree(run);
      process.exit(code);
    });
}

// Runs `command` with `args` and waits for it: { status, stdout, stderr,
// timedOut, error }. Past `timeoutMs` it is stopped with everything it
// started (a shell's children too; see killTree), and waited for at most 5
// more seconds. `msys`: see killTree.
export function runTree(command, args, { cwd, env = childEnv, timeoutMs, shell = false, msys = null }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, shell, windowsHide: true, detached: process.platform !== "win32" });
    } catch (error) {
      return resolve({ status: null, stdout: "", stderr: "", timedOut: false, error });
    }
    const run = { pid: child.pid, exited: false, msys };
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    let grace = null;
    if (run.pid) running.add(run);
    child.on("exit", () => (run.exited = true));
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      running.delete(run);
      resolve({ stdout, stderr, timedOut, ...r });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(run);
      // Something holding its output open past the kill: don't wait for it.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ status: null });
      }, 5000);
    }, timeoutMs);
    child.on("error", (error) => finish({ status: null, error }));
    child.on("close", (status) => finish({ status }));
  });
}

// Runs a query's `command` with `sh -c`, at most `seconds`. On Windows the
// shell first writes its MSYS pid (its process group's id) to a file, then
// runs the command exactly as `sh -c` would (passed through the
// environment, so nothing in it is re-quoted), so a timeout can stop the
// whole group.
export async function runQuery(shell, command, cwd, seconds) {
  let r;
  if (process.platform === "win32") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-query-"));
    const pidFile = path.join(dir, "group");
    try {
      r = await runTree(shell, ["-c", 'printf %s "$$" > "$OKIT_GROUP_FILE"; exec sh -c "$OKIT_QUERY"'], {
        cwd,
        env: { ...childEnv, OKIT_GROUP_FILE: pidFile, OKIT_QUERY: command },
        timeoutMs: seconds * 1000,
        msys: { shell, pidFile },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  } else r = await runTree(shell, ["-c", command], { cwd, timeoutMs: seconds * 1000 });
  return { output: String(r.stdout ?? "").trim(), code: r.status, timedOut: r.timedOut, seconds, stderr: `${r.stderr ?? ""}${r.error ? r.error.message : ""}` };
}

// Runs test file `rel` in `dir` as prove-tests does (--runner node-test with
// the kit's reporter, or the --command template with {file} and {report}
// passed through environment variables) and returns { entry } or { error }.
const envRef = (name) => (process.platform === "win32" ? `"%${name}%"` : `"$${name}"`);
async function runTestFile(dir, rel, report, opts) {
  fs.rmSync(report, { force: true });
  const r = opts.command
    ? await runTree(opts.command.replaceAll("{file}", envRef("OKIT_FILE")).replaceAll("{report}", envRef("OKIT_REPORT")), [], {
        cwd: dir,
        shell: true,
        env: { ...childEnv, OKIT_FILE: rel, OKIT_REPORT: report },
        timeoutMs: TEST_TIMEOUT_MS,
      })
    : await runTree(
        process.execPath,
        ["--test", `--test-reporter=${pathToFileURL(path.join(here, "node-test-json-reporter.mjs")).href}`, `--test-reporter-destination=${report}`, rel],
        { cwd: dir, timeoutMs: TEST_TIMEOUT_MS },
      );
  if (r.timedOut) return { error: `it took over ${TEST_TIMEOUT_MS / 60000} minutes, so it was stopped` };
  if (r.error) return { error: r.error.message };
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

// The run in acceptance/.results/: { report, reportMs (when it was written),
// all: [{ result, writtenMs }] (every test's results file), results (the
// ticket's own acceptance-results.json contents), errors }. Throws when
// there's no report to read.
function readRun(worktree, ticket) {
  const dir = path.join(worktree, ...RESULTS_DIR.split("/"));
  const reportFile = path.join(dir, "report.json");
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  const all = [];
  for (const file of findResults(dir)) {
    try {
      const result = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isObj(result) && Array.isArray(result.titlePath) && Array.isArray(result.steps)) all.push({ result, writtenMs: fs.statSync(file).mtimeMs });
    } catch {}
  }
  return {
    report,
    reportMs: fs.statSync(reportFile).mtimeMs,
    all,
    results: all.map((a) => a.result).filter((r) => isTicketsResult(r, ticket)),
    errors: (report?.errors ?? []).map((e) => firstLine(e?.message ?? e)).filter(Boolean),
  };
}

// Runs the ticket's acceptance cases (or, with `whole`, the whole library) at
// HEAD against `url`, through the library's config: readRun's answer and
// `exit`, or throws CouldNotRun.
async function runAcceptance({ worktree, ticket, url, cli, whole = false, workers = null }) {
  const [what, were, timeoutMs] = whole ? ["the whole library", "it was", LIBRARY_TIMEOUT_MS] : ["the ticket's acceptance cases", "they were", ACCEPTANCE_TIMEOUT_MS];
  const started = Date.now();
  const r = await runTree(
    process.execPath,
    [cli, "test", "--config", CONFIG, ...(whole ? [] : ["--grep", tagPattern(ticket)]), ...(workers ? [`--workers=${workers}`] : [])],
    { cwd: worktree, env: playwrightEnv({ ...childEnv, ACCEPTANCE_BASE_URL: url }), timeoutMs },
  );
  if (r.timedOut) throw new CouldNotRun(`${what} took over ${timeoutMs / 60000} minutes, so ${were} stopped\n${tail(r)}`);
  if (r.error) throw new CouldNotRun(`running ${what} failed: ${r.error.message}\n${tail(r)}`);
  try {
    const run = readRun(worktree, ticket);
    if (run.reportMs < started - 2000) throw new Error("old");
    return { ...run, exit: r.status };
  } catch {
    throw new CouldNotRun(`Playwright didn't write a report running ${what} (exit ${r.status}):\n${tail(r)}`);
  }
}

// Why a whole-library run (readRun's) can't stand for the library at `sha`
// against the app at `url`, or null. `appsStarted` is the latest moment the
// ticket's apps may have started (ms). classifyLibrary checks the rest: that
// the run is the whole library as committed.
export function runProblem(run, { sha, url, appsStarted }) {
  const partial = partialRun(run.report);
  if (partial.length) return `it isn't a run of the whole library (${partial.join("; ")})`;
  const other = run.all.find(({ result: r }) => typeof r.commit === "string" && r.commit !== sha);
  if (other) return `it ran at ${short(other.result.commit)}, not at HEAD (${short(sha)})`;
  const dirty = run.all.find(({ result: r }) => r.dirty === true);
  if (dirty) return `it ran with uncommitted changes ("${dirty.result.title}" says so)`;
  // A run empties the folder when it starts and writes its report when it
  // ends, so a result newer than the report is another run's.
  if (run.all.some((a) => a.writtenMs > run.reportMs)) return "a later run started and didn't finish, so the results there aren't all from one run";
  const startTime = run.report.stats?.startTime;
  const t = Date.parse(startTime);
  if (Number.isNaN(t)) return "its report doesn't say when it started";
  if (t <= appsStarted) return `it started at ${startTime}, before the ticket's app did (${new Date(appsStarted).toISOString()}), so the app has been started or restarted since`;
  const urls = [...new Set(run.all.map(({ result: r }) => r.app?.baseURL).filter((u) => typeof u === "string"))];
  if (urls.length && !urls.some((u) => sameApp(u, url))) return `it ran against ${urls.join(", ")}, not ${url}`;
  return null;
}

// Runs a kit script and returns { status, stdout, stderr }.
const runKit = (name, args, cwd) =>
  spawnSync(process.execPath, [path.join(here, name), ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: childEnv, windowsHide: true });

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
    "--query-timeout": "queryTimeout",
    "--workers": "workers",
    "--base-url": "baseUrl",
    "--base-commit": "baseCommit",
  };
  const switches = { "--whole-library": "wholeLibrary", "--use-last-run": "useLastRun", "--migration-slot": "migrationSlot" };
  const opts = { appUrls: [], serviceUrls: [], wholeLibrary: false, useLastRun: false, migrationSlot: false };
  for (let i = 0; i < argv.length; i++) {
    if (Object.hasOwn(switches, argv[i])) {
      opts[switches[argv[i]]] = true;
      continue;
    }
    const k = argv[i] === "--service-url" ? "serviceUrl" : valued[argv[i]];
    if (!k) return { error: `Unknown argument "${argv[i]}".` };
    // --app-url and --service-url may be given more than once: one for each
    // app process, and one for each service of the shared local stack.
    if (k !== "appUrl" && k !== "serviceUrl" && opts[k] !== undefined) return { error: `${argv[i]} is given twice.` };
    if (i + 1 >= argv.length || !argv[i + 1]) return { error: `${argv[i]} needs a value.` };
    if (k === "appUrl") opts.appUrls.push(argv[++i]);
    else if (k === "serviceUrl") opts.serviceUrls.push(argv[++i]);
    else opts[k] = argv[++i];
  }
  // The first --app-url is the one the acceptance cases run against.
  opts.appUrl = opts.appUrls[0];
  for (const k of ["worktree", "evidenceDir", "appUrl"]) if (!opts[k]) return { error: `--${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required.` };
  const isUrl = (u, protocols) => {
    try {
      return protocols.includes(new URL(u).protocol);
    } catch {
      return false;
    }
  };
  if (opts.appUrls.includes("none") && opts.appUrls.length > 1) return { error: "--app-url none can't be given with another --app-url." };
  for (const u of opts.appUrls) if (u !== "none" && !isUrl(u, ["http:", "https:"])) return { error: `--app-url must be an http(s) URL or none, not "${u}".` };
  for (const u of opts.serviceUrls) if (!isUrl(u, ["http:", "https:", "ws:", "wss:"])) return { error: `--service-url must be an http(s) or ws(s) URL, not "${u}".` };
  const portOfUrl = (u) => {
    const p = new URL(u);
    return Number(p.port || (p.protocol === "https:" || p.protocol === "wss:" ? 443 : 80));
  };
  for (const u of opts.appUrls) {
    const clash = opts.serviceUrls.find((s) => u !== "none" && portOfUrl(s) === portOfUrl(u));
    if (clash) return { error: `--app-url ${u} and --service-url ${clash} name the same port: a service of the shared stack isn't the ticket's app.` };
  }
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
  if (opts.queryTimeout !== undefined) {
    if (!/^[1-9]\d*$/.test(opts.queryTimeout) || Number(opts.queryTimeout) > 3600) return { error: `--query-timeout must be a whole number of seconds from 1 to 3600, not "${opts.queryTimeout}".` };
    opts.queryTimeout = Number(opts.queryTimeout);
  } else opts.queryTimeout = QUERY_TIMEOUT_S;
  if (opts.workers !== undefined) {
    if (!/^[1-9]\d*$/.test(opts.workers)) return { error: `--workers must be a whole number, 1 or more, not "${opts.workers}".` };
    opts.workers = Number(opts.workers);
  }
  if (!opts.wholeLibrary) {
    for (const [flag, k] of [["--use-last-run", "useLastRun"], ["--base-url", "baseUrl"], ["--base-commit", "baseCommit"], ["--migration-slot", "migrationSlot"]])
      if (opts[k]) return { error: `${flag} is only for --whole-library.` };
    return { opts };
  }
  if (opts.library) return { error: "--library can't be given with --whole-library, which makes the library section itself." };
  if (opts.appUrl === "none") return { error: "--whole-library needs the ticket's app: give its URL with --app-url, not none." };
  // Whether anything says what to compare failures with, and with what (null: nothing).
  opts.baseGiven = opts.baseUrl !== undefined || opts.migrationSlot;
  if (opts.baseUrl === undefined && opts.baseCommit && !opts.migrationSlot) return { error: "--base-commit is the commit the base app runs: give the app too, with --base-url." };
  if (opts.baseUrl === undefined || opts.baseUrl === "none") opts.baseUrl = null;
  else {
    if (!isUrl(opts.baseUrl, ["http:", "https:"])) return { error: `--base-url must be an http(s) URL or none, not "${opts.baseUrl}".` };
    if (!opts.migrationSlot && !opts.baseCommit) return { error: "--base-commit is required with --base-url (the commit the base app runs)." };
    const same = opts.appUrls.find((u) => sameApp(u, opts.baseUrl));
    if (same) return { error: `--base-url is the same app as --app-url ${same}: the base app runs from a base worktree, on its own port.` };
  }
  return { opts };
}

class Refused extends Error {}

export async function reverify(opts, { say = (m) => process.stderr.write(`${m}\n`), print = (m) => process.stdout.write(`${m}\n`) } = {}) {
  const worktree = path.resolve(opts.worktree);
  const evidenceDir = path.resolve(opts.evidenceDir);
  const file = path.join(evidenceDir, EVIDENCE_FILE);

  // --- refusals, before anything runs ---
  if (opts.wholeLibrary && !needsLibraryAt(evidenceDir))
    throw new Refused('this repo has no acceptance library ("acceptance": false in .claude/orchestrator-kit.json), so there is nothing for --whole-library to run: run this again without it');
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
  const badDraft = draftProblems(draft, evidenceDir);
  if (badDraft.length) throw new Refused(`the draft ${draftFile} can't be built from (${plural(badDraft.length, "problem")}):\n${badDraft.map((p) => `  - ${p}`).join("\n")}`);
  if (draft.ticket !== old.ticket) throw new Refused(`the draft is for ${draft.ticket}, but evidence.json is for ${old.ticket}`);
  const drift = checklistDrift(draft, old);
  if (drift.length) throw new Refused(`the draft isn't what evidence.json was built from (${drift.join("; ")}): the verifier builds the evidence from the new draft first (orchestrator-kit-evidence build)`);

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
  if (opts.baseCommit && !git(["rev-parse", "--verify", "--quiet", `${opts.baseCommit}^{commit}`], worktree).ok) throw new Refused(`--base-commit ${opts.baseCommit} isn't a commit in ${worktree}`);

  // The app: on this machine, started after the latest commit, and answering.
  const appUrls = opts.appUrls ?? [opts.appUrl];
  const hasAcceptance = old.checklist.some((i) => (i.evidence ?? []).some((e) => e.type === "acceptance"));
  if (appUrls.includes("none") && hasAcceptance)
    throw new Refused("--app-url none is only for a ticket with no app checks, but its evidence has acceptance results: start the ticket's app (as the verification guide says) and pass its URL with --app-url");
  const running = appUrls.filter((u) => u !== "none");
  let appsStarted = 0;
  for (const url of running) {
    const { problem: stale, app } = checkApp(url, worktree, REVERIFY_WORDS);
    if (stale) throw new Refused(stale);
    appsStarted = Math.max(appsStarted, latestStart(app.started));
  }
  for (const url of running)
    if (!(await answers(url))) throw new Refused(`nothing answers at ${url}: start the ticket's app (as the verification guide says), then run this again`);

  const oldById = new Map(old.checklist.map((i) => [i.id, i]));
  const items = draft.checklist.filter(isObj);
  const judged = items.filter((i) => i.kind !== "owner" && !String(i.status).startsWith("OWNER"));
  // The draft's entries are evidence.json's (the drift check above), so these
  // are the queries and tests evidence.json already has.
  const queries = judged.flatMap((i) => (i.evidence ?? []).filter((e) => isObj(e) && e.type === "query"));
  const testFiles = [...new Set(judged.flatMap((i) => (i.evidence ?? []).filter((e) => isObj(e) && e.type === "test").map((e) => e.file)))];

  let cli = null;
  if (hasAcceptance || opts.wholeLibrary) {
    try {
      cli = findPlaywright(worktree);
    } catch (e) {
      if (e instanceof CouldNotRun) throw new Refused(`${opts.wholeLibrary ? "the library can't be run" : "the ticket's acceptance cases can't be re-run"}: ${e.message}`);
      throw e;
    }
  }
  const shell = queries.length ? findShell() : null;
  if (queries.length && !shell)
    throw new Refused("the database queries can't be re-run: there's no sh (on Windows, Git for Windows' sh: put its bin folder on the PATH, or run this from the Bash tool)");

  // --- the re-runs ---
  say(`Re-verifying ${old.ticket} at ${short(sha)} (the evidence was at ${short(old.commit)}), against ${baseRef}.`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-reverify-"));
  let libraryRan = false; // a whole run that --use-last-run could take
  try {
    let run = null;
    let sorted = null;
    // Why the whole run can't be used, and what to do about it.
    const unusable = (reason) =>
      new Refused(
        opts.useLastRun
          ? `the last run in ${path.join(worktree, ...RESULTS_DIR.split("/"))} can't be used: ${reason}. The library has to run again: run this again without --use-last-run`
          : `the library's run can't be used: ${reason}`,
      );
    if (opts.useLastRun) {
      say("Using the library's last run.");
      try {
        run = readRun(worktree, old.ticket);
      } catch (e) {
        throw unusable(`there's no report to read (${e.code ?? e.message})`);
      }
    } else if (hasAcceptance || opts.wholeLibrary) {
      // A run must start in a later moment than the apps may have.
      await new Promise((r) => setTimeout(r, Math.max(0, appsStarted + 1 - Date.now())));
      say(
        opts.wholeLibrary
          ? `Running the whole library against ${opts.appUrl} (at most ${LIBRARY_TIMEOUT_MS / 3600000} hours)...`
          : `Running the ticket's acceptance cases (tagged @${old.ticket}) against ${opts.appUrl}...`,
      );
      try {
        run = await runAcceptance({ worktree, ticket: old.ticket, url: opts.appUrl, cli, whole: opts.wholeLibrary, workers: opts.workers });
      } catch (e) {
        if (e instanceof CouldNotRun) throw new Refused(e.message);
        throw e;
      }
    }
    if (opts.wholeLibrary) {
      const problem = runProblem(run, { sha, url: opts.appUrl, appsStarted });
      if (problem) throw unusable(problem);
    }
    // None ran at all: Playwright, the browser or the specs are broken, not
    // the items.
    if (hasAcceptance && !run.results.length) {
      const why = run.errors.length ? `: ${run.errors.join("; ")}` : "";
      if (opts.useLastRun) throw unusable(`none of the ticket's acceptance cases are in it${why}`);
      throw new Refused(`none of the ticket's acceptance cases ran (Playwright exit ${run.exit}${why}): fix that, then run this again`);
    }
    if (run && !opts.wholeLibrary) say(`  ${plural(run.results.length, "test")} ran.`);

    if (opts.wholeLibrary) {
      // The re-runs, stopped like everything else this runs.
      const exec = async (args, options) => {
        const r = await runTree(process.execPath, args, { ...options, timeoutMs: LIBRARY_TIMEOUT_MS });
        return r.timedOut ? { ...r, error: new Error(`it took over ${LIBRARY_TIMEOUT_MS / 3600000} hours, so it was stopped`) } : r;
      };
      if (opts.baseGiven) say("Sorting the failures outside the ticket's own cases, if any...");
      try {
        sorted = await classifyLibrary({
          worktree,
          report: run.report,
          ticket: old.ticket,
          branchUrl: opts.appUrl,
          baseUrl: opts.baseUrl,
          baseCommit: opts.baseCommit ?? null,
          migrationSlot: opts.migrationSlot,
          baseGiven: opts.baseGiven,
          rerunner: (o) => rerun({ ...o, cli, workers: opts.workers, exec }),
        });
      } catch (e) {
        if (e instanceof NotWhole) throw unusable(e.reason);
        libraryRan = true;
        if (e instanceof CouldNotRun) throw new Refused(`couldn't sort the library's failures: ${e.message}`);
        throw e;
      }
      if (!sorted.library) {
        if (!(await answers(opts.appUrl))) throw new Refused(`the ticket's app at ${opts.appUrl} no longer answers, so the library's failures may be its: restart it, then run the whole library again`);
        needsBase(sorted, baseRef, print);
        return 3;
      }
      if (sorted.library.commit !== sha) throw new Refused(`HEAD moved from ${short(sha)} to ${short(sorted.library.commit)} while this ran: restart the ticket's app, then run the whole library again`);
      libraryRan = true;
    }

    const testRuns = new Map();
    for (const [i, rel] of testFiles.entries()) testRuns.set(rel, await runTestFile(worktree, rel, path.join(tmp, `unit-${i}.json`), opts));

    const outputs = new Map();
    const queryRuns = new Map();
    for (const q of queries) {
      const r = await runQuery(shell, q.command, worktree, opts.queryTimeout);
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
    if (sorted) {
      sections.library = path.join(tmp, LIBRARY_FILE);
      fs.writeFileSync(sections.library, `${JSON.stringify(sorted.library, null, 2)}\n`);
    } else sections.library = opts.library ? path.resolve(opts.library) : writeSection("library", old.library);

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
      // The build checks the app again, and that every result it takes ran
      // after the app started.
      appUrl: appUrls,
      serviceUrl: opts.serviceUrls ?? [],
      appWords: REVERIFY_WORDS,
    });
    for (const n of plan.notes) if (!/^the library ran at /.test(n)) say(`Note: ${n}`);
    if (plan.problems.length)
      throw new Refused(`the evidence can't be rebuilt (${plural(plan.problems.length, "problem")}):\n${plan.problems.map((p) => `  - ${p}`).join("\n")}`);
    let { data, copies } = keepForVerifier(plan.data, plan.copies, verdicts, oldById);
    if (!opts.decisions) data = { ...data, decisions: old.decisions };
    const invalid = validateEvidence(data);
    if (invalid.length) throw new Refused(`the rebuilt evidence wouldn't be valid: ${invalid.join("; ")}`);

    const lib = data.library;
    const libraryRequired = needsLibraryAt(evidenceDir);
    if (!lib) say(libraryRequired ? "Library: the whole library hasn't run for this ticket yet." : 'Library: this repo has none ("acceptance": false).');
    else {
      const n = lib.commit === sha ? 0 : Number(git(["rev-list", "--count", `${lib.commit}..${sha}`], worktree).out);
      say(`Library: ${sorted ? (opts.useLastRun ? "from its last run" : "from this run") : opts.library ? `from ${opts.library}` : "kept from the evidence"}; it ran at ${short(lib.commit)}, ${n === 0 ? "which is HEAD" : `${plural(n, "commit")} before HEAD`}.`);
    }

    // Written with evidence.json, as the sort gave it.
    if (sorted) copies = [...copies, { from: sections.library, to: LIBRARY_FILE }];
    // A signal that came while this was busy (git, prove-tests) is acted on
    // now, not after the write: two turns of the event loop see it.
    for (let i = 0; i < 2; i++) await new Promise((r) => setImmediate(r));
    writeBuild({ data, copies }, evidenceDir);
    summary(data, verdicts, sha, file, print, libraryRequired, sorted);
    return 0;
  } catch (e) {
    if (e instanceof Refused && libraryRan)
      e.message += "\nThe library's run is kept: once this is fixed, run the same command with --use-last-run. If the fix is a commit or restarts the ticket's app, run the whole library again instead.";
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const caseName = (c) => `"${c.test}" (${c.file})`;

// What to do about failures nothing says how to compare (exit 3).
function needsBase({ outside, ownFailed }, baseRef, print) {
  print(`Nothing written: ${plural(outside.length, "case")} outside this ticket's own failed, and no base app was given to compare with:`);
  for (const c of outside) print(`  - ${caseName(c)}`);
  if (ownFailed.length) {
    print(`This ticket's own cases that failed (${ownFailed.length}):`);
    for (const c of ownFailed) print(`  - ${caseName(c)}`);
  }
  print("Next: leave the ticket's app running, start the base app, then run the same command again with:");
  print(`  --use-last-run --base-url '<the base app's URL>' --base-commit '${baseRef}'`);
  print("If there can't be a base app, give --base-url 'none' instead, or --migration-slot when this ticket holds the migration slot.");
}

// The library's counts, each failure outside the ticket's own cases with
// what the sort found, and what is left to do about them.
function librarySummary(lib, { why, ownFailed }, base, print) {
  const all = ["brokeIt", "alreadyBroken", "unreliable"].flatMap((k) => lib[k].map((c) => [k, c]));
  print(`The whole library at ${short(lib.commit)}: ${lib.passed} of ${lib.total} passed, ${lib.failed} failed (${lib.ticketFailed} of them this ticket's own), ${lib.setAside} set aside as @flaky.`);
  const found = (k, c) => {
    if (k === "alreadyBroken") return `also fails on ${base}, so it was already broken`;
    if (k === "unreliable") return `unreliable: re-run, it passed ${c.branch.passed} of ${c.branch.runs} times here and ${c.base.passed} of ${c.base.runs} on ${base}`;
    if (c.base !== null) return `passes on ${base}, so this ticket broke it`;
    return `couldn't be compared with ${base} (${why}); it passed ${c.branch.passed} of ${c.branch.runs} times here when re-run. ${c.override ? "The owner said it isn't this ticket's" : "It counts as broken by this ticket unless the owner says it isn't"}`;
  };
  const list = (title, cases, line) => {
    print(`${title} (${cases.length})${cases.length ? ":" : ""}`);
    for (const c of cases) print(`  - ${line(c)}`);
  };
  list("This ticket's own cases that failed", ownFailed, caseName);
  list("Failed outside this ticket's own cases", all, ([k, c]) => `${caseName(c)}: ${found(k, c)}`);
  list("Tag @flaky", lib.unreliable, caseName);
  list("Needs a fix ticket", [...lib.alreadyBroken, ...lib.unreliable], caseName);
}

function summary(data, verdicts, sha, file, print, libraryRequired, sorted = null) {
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
  // The owner's overrides in force, so they stay in view like owner checks.
  const overridden = (data.library?.brokeIt ?? []).filter((c) => c.base === null && c.override);
  print(`The owner's overrides on saved checks that couldn't be compared (${overridden.length})${overridden.length ? ":" : ""}`);
  for (const c of overridden)
    print(`  - "${c.test}" (${c.file}): not this ticket, given at ${short(c.override.givenAt)} for the run at ${short(data.library.commit)}: ${JSON.stringify(c.override.note)}`);
  if (sorted) librarySummary(data.library, sorted, data.base, print);
  const missing = prReadiness(data, sha, { libraryRequired });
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
  stopOnSignals();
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
