// Builds evidence.json (reference/evidence-format.md) from the verifier's
// draft (reference/evidence-draft.md) and what the scripts made: the
// acceptance library's results files, the tests-fail-before, changed-cases
// and library sections, and the decision log. Run by
// `orchestrator-kit-evidence build`; the re-verify step imports it too.
//
//   planBuild(options)            -> { data, copies, problems, notes }
//   writeBuild(plan, evidenceDir) -> copies the files in, then writes evidence.json whole
//
// planBuild reads but never writes. Its problems are everything that stops
// the file being written: an uncommitted worktree; a draft the format can't
// take; acceptance results not run at HEAD with nothing uncommitted, for a
// spec not in HEAD, or whose test failed (on any attempt) under a PASS; a
// step naming an item the draft doesn't have; a file to copy that isn't a
// plain file of the right type where it should be (a video outside the
// results folder, a link); a result that fails the format's checks; and an
// app that can't be trusted with the results (below). Its notes are worth
// saying but don't stop it.
//
// The app. The acceptance helper stamps each result with the worktree's
// HEAD, not with the code the app was running: an app started before the
// latest commit runs the old code, and its passes would be recorded as
// passes at HEAD. So the build is given the apps' URLs (appUrl: one for each
// app process the verification guide starts, a backend on another port,
// say), and the results must have been made against apps that run HEAD's
// code. What the files on disk let it check:
//   - each result ran at HEAD with nothing uncommitted (the helper's stamp);
//   - each app passes app-check.mjs: on this machine, exactly one process
//     listening on its port, started in a later second than HEAD last moved
//     in the worktree (the reflog, and when git last wrote the reflog and
//     branch files: git housekeeping such as gc counts too);
//   - no file git tracks, outside acceptance/ (which the verifier writes
//     while the app runs), was written after the first app started: a file
//     put back with git's own restore or checkout gets a new time but doesn't
//     move HEAD, and the app may have loaded what was there before. An app
//     that writes a tracked file itself as it runs (Next.js's next-env.d.ts)
//     is refused too, and so is a re-verify whose unit tests rewrite a
//     tracked file (a golden file); the message says that's for the repo's
//     verification guide;
//   - each result (every attempt) started after the last app did (the
//     helper's startedAt);
//   - each result records the apps it checked (the helper's `app`): its
//     base URL is one of appUrl's origins, and every server on this machine
//     that answered it, from any origin (pages, WebSockets, the request
//     fixture), names the process that listened on its port when the test
//     ran (pid and start time). That port must be one of appUrl's, and that
//     process the one listening there now, or one of serviceUrl's. So a
//     result from an old app (on another port, on another address of the
//     same port, reached by a redirect, or before a restart) is refused, even
//     when the old app has stopped since;
//   - serviceUrl: the services of a shared local stack (a Supabase gateway,
//     an emulator, Keycloak, MinIO) that run no code of the ticket's and
//     can't be restarted for every commit without disrupting other tickets.
//     Their ports are allowed in the records, and that's all: no start time
//     or process is checked for them, and they're left out of the files
//     check. A --service-url is trusted, so giving the ticket's own app as
//     one defeats the check: the verification guide lists the shared stack's
//     URLs, and the verifier takes them from there. A port given as both an
//     app and a service is refused;
//   - when the library section ran at HEAD, its run started (ranAt) after
//     the last app did too.
// What it can't prove:
//   - that the process runs this worktree's code: it may have been started
//     from another checkout or from a build made before HEAD moved, or be a
//     proxy in front of an older app (the messages name the process, so a
//     person can tell);
//   - code changed without git: only git's own restore and checkout give a
//     file a new time. A file copied or moved back with its old time kept,
//     and an untracked file the app loaded and that was deleted afterwards,
//     aren't seen;
//   - requests made with page.request or context.request (the helper sees
//     the request fixture's, the pages' and their WebSockets'), and servers
//     not on this machine;
//   - anything a service of the shared stack (serviceUrl) did;
//   - what the results and the library section say about themselves (times,
//     processes), which the kit's scripts write and a hand-edited file can
//     change.
// Request, screenshot and manual entries carry only what the verifier
// writes (no start time to compare), so aren't checked against the app.
// appUrl "none" is for a build with no app checks: it is refused when the
// ticket has any results under acceptanceDir, or the library ran at HEAD.
//
// Carried over from the evidence.json already there: the owner's word on an
// item whose id, text and kind are unchanged; pr and pageUrl; reasons for
// the same flagged change; and the takenAt of an entry that is the same
// observation as before (same file, words or request), so a rebuild doesn't
// pass an old screenshot off as taken at the new commit. The owner's
// overrides on library failures are never carried over: they come only from
// the draft (applyOverrides).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUILD_WORDS, checkApp, earliestStart, latestStart, named, portOf } from "./app-check.mjs";
import { FORMAT, overrideErrors, STATUSES, validateEvidence } from "./evidence-format.mjs";

export const EVIDENCE_FILE = "evidence.json";
const RESULTS_FILE = "acceptance-results.json";
// Where the acceptance library's specs live: its results name files
// relative to this folder.
const SPEC_ROOT = "acceptance";
const DECISION_COLUMNS = ["ts", "phase", "decision", "why", "principle", "evidence", "result"];
// Draft entry types: everything but `acceptance`, which only comes from the
// library's results files.
const DRAFT_ENTRY_KEYS = {
  test: [["file", "name"], []],
  query: [["command", "output", "expect"], []],
  request: [["method", "url", "status"], ["request", "response", "takenAt"]],
  screenshot: [["path", "caption"], ["takenAt", "from"]],
  file: [["path", "caption"], ["takenAt", "from"]],
  manual: [["text"], ["takenAt"]],
};
const UNREPLAYABLE = ["request", "screenshot", "file", "manual"];
// The owner's word in a draft override (with the case's file and test).
const OVERRIDE_KEYS = ["note", "givenAt", "givenOn"];

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const posix = (p) => p.split(path.sep).join("/");

// Extensions allowed for copied files, by what they are.
const VIDEO_EXTS = [".webm"];
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg"];

// What's wrong with `file` as a file to publish with the evidence, or null:
// it must be a plain file (not a link), inside `inside` when that's given
// (links resolved), and have one of `exts` when given. `what` names it in
// the message.
export function checkSource(file, { inside = null, exts = null, what = "the file" } = {}) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return `${what} ${file} isn't there`;
  }
  if (st.isSymbolicLink()) return `${what} ${file} is a link; only plain files are copied into the evidence`;
  if (!st.isFile()) return `${what} ${file} isn't a file`;
  if (exts && !exts.includes(path.extname(file).toLowerCase())) return `${what} ${file} must be ${exts.join(", ")}`;
  if (inside) {
    let real, root;
    try {
      real = fs.realpathSync.native(file);
      root = fs.realpathSync.native(inside);
    } catch (e) {
      return `can't resolve ${what} ${file}: ${e.code ?? e.message}`;
    }
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return `${what} ${file} is outside ${inside}`;
  }
  return null;
}

// Whether `p` is a safe path inside the evidence folder: relative, forward
// slashes, no "..", no drive or scheme.
const safeEvidencePath = (p) =>
  typeof p === "string" && !!p && !p.includes("\\") && !p.includes(":") && !p.startsWith("/") && !p.split("/").some((x) => x === "" || x === "." || x === "..");

// A test attempt that didn't pass: its status, or any step's.
const attemptFailed = (r) => r.status !== "passed" || r.steps.some((st) => st.status !== "passed");

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: `${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim() };
}

// An item id as written in a step's label or the draft, for comparing:
// "AC 2", "ac2" and "AC-2" are the same item.
export const idKey = (s) => String(s).replace(/[\s-]+/g, "").toLowerCase();
// The item id a step label claims: the text before its first colon, when it
// looks like an id (letters then a number: "AC 2", "AC2", "R3.1"). null when
// the step names no item.
export function stepItemId(label) {
  const i = String(label).indexOf(":");
  if (i < 0) return null;
  const prefix = label.slice(0, i).trim();
  return /^[A-Za-z]+[\s-]*\d+(?:\.\d+)*[a-z]?$/.test(prefix) ? prefix : null;
}

// A stable, safe file name for a test's copied files: its spec and titles,
// plus a short hash of its title path so two tests never share one.
function stableName(spec, titlePath) {
  const slug = [spec.replace(/^acceptance\//, ""), ...titlePath.slice(1)]
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  const hash = createHash("sha256").update(JSON.stringify(titlePath)).digest("hex").slice(0, 8);
  return `${slug || "test"}-${hash}`;
}

// Every acceptance-results.json under `dir`.
export function findResults(dir) {
  const found = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === RESULTS_FILE) found.push(full);
    }
  };
  walk(dir);
  return found.sort();
}

// A section file made by a script: the section itself, or an object holding
// just it under its name.
function readSection(file, name, problems) {
  let v;
  try {
    v = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    problems.push(`can't read the ${name} file ${file}: ${e.code ?? e.message}`);
    return null;
  }
  if (isObj(v) && Object.keys(v).length === 1 && isObj(v[name])) v = v[name];
  if (!isObj(v)) {
    problems.push(`the ${name} file ${file} doesn't hold a ${name} section`);
    return null;
  }
  return v;
}

// The decision log's rows, oldest first, as decisions entries. The log
// writer puts a ' before a cell starting with = + - @ or " (so a spreadsheet
// shows it as text); that ' is taken off again here.
export function parseDecisions(text, problems, file = "the decision log") {
  const rows = [];
  text
    .replace(/^﻿/, "")
    .split("\n")
    .forEach((raw, i) => {
      const line = raw.replace(/\r$/, "");
      if (!line.trim()) return;
      const cells = line.split("\t");
      if (cells.join("\t") === DECISION_COLUMNS.join("\t")) return; // the header (it may appear twice)
      if (cells.length !== DECISION_COLUMNS.length) {
        problems.push(`${file} line ${i + 1} has ${cells.length} columns, not ${DECISION_COLUMNS.length} (${DECISION_COLUMNS.join(", ")})`);
        return;
      }
      rows.push(Object.fromEntries(DECISION_COLUMNS.map((k, j) => [k, cells[j].replace(/^'(?=\s*[=+\-@"])/, "")])));
    });
  return rows;
}

// Checks the draft's shape: required keys there, no keys the draft format
// doesn't have. The final file is checked against the format afterwards;
// this catches what the build itself relies on, and typos.
export function checkDraft(draft, problems) {
  const p = (where, msg) => problems.push(`draft ${where}: ${msg}`);
  if (!isObj(draft)) return p("(file)", "must be a JSON object");
  const keys = (obj, where, required, optional) => {
    for (const k of required) if (!Object.hasOwn(obj, k)) p(`${where}${k}`, "is missing");
    for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) p(`${where}${k}`, "isn't a key of the draft format (a typo?)");
  };
  keys(draft, "", ["ticket", "title", "base", "summary", "checklist"], ["releaseNotes", "review", "risk", "howItWorks", "followUps", "pr", "pageUrl", "reasons", "overrides"]);
  if (!Array.isArray(draft.checklist) || !draft.checklist.length) p("checklist", "must be an array with at least one item");
  const seen = new Set();
  (Array.isArray(draft.checklist) ? draft.checklist : []).forEach((item, i) => {
    const w = `checklist[${i}].`;
    if (!isObj(item)) return p(`checklist[${i}]`, "must be an object");
    keys(item, w, ["id", "text", "kind", "status"], ["note", "evidence", "owner"]);
    if (typeof item.id === "string") {
      if (seen.has(idKey(item.id))) p(`${w}id`, `"${item.id}" is used by another item too`);
      seen.add(idKey(item.id));
    }
    if (Object.hasOwn(item, "evidence") && !Array.isArray(item.evidence)) return p(`${w}evidence`, "must be an array");
    (item.evidence ?? []).forEach((e, j) => {
      const ew = `${w}evidence[${j}]`;
      if (!isObj(e)) return p(ew, "must be an object");
      if (e.type === "acceptance")
        return p(`${ew}.type`, `acceptance entries come from the library's results files: name the step after the item ("${item.id}: ...") and pass --acceptance`);
      const shape = DRAFT_ENTRY_KEYS[e.type];
      if (!shape) return p(`${ew}.type`, `must be one of ${Object.keys(DRAFT_ENTRY_KEYS).map((t) => `"${t}"`).join(", ")}, not ${JSON.stringify(e.type)}`);
      keys(e, `${ew}.`, ["type", ...shape[0]], shape[1]);
      if (Object.hasOwn(e, "from") && (typeof e.from !== "string" || !path.isAbsolute(e.from))) p(`${ew}.from`, "must be the absolute path of the file to copy in");
    });
  });
  if (Object.hasOwn(draft, "reasons")) {
    if (!Array.isArray(draft.reasons)) p("reasons", "must be an array");
    else
      draft.reasons.forEach((r, i) => {
        if (!isObj(r)) return p(`reasons[${i}]`, "must be an object");
        keys(r, `reasons[${i}].`, ["file", "test", "change", "reason"], ["old"]);
        if (typeof r.reason !== "string" || !r.reason.trim()) p(`reasons[${i}].reason`, "must be a non-empty string");
      });
  }
  if (Object.hasOwn(draft, "overrides")) {
    if (!Array.isArray(draft.overrides)) p("overrides", "must be an array");
    else
      draft.overrides.forEach((o, i) => {
        const w = `overrides[${i}]`;
        if (!isObj(o)) return p(w, "must be an object");
        keys(o, `${w}.`, ["file", "test"], OVERRIDE_KEYS);
        for (const k of ["file", "test"]) if (Object.hasOwn(o, k) && (typeof o[k] !== "string" || !o[k].trim())) p(`${w}.${k}`, "must be a non-empty string, copied from library.json");
        // The owner's word, checked as the format checks it (unknown keys
        // are reported once, above).
        const word = Object.fromEntries(OVERRIDE_KEYS.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));
        for (const e of overrideErrors(word, w)) problems.push(`draft ${e}`);
        const j = draft.overrides.findIndex((x) => isObj(x) && x.file === o.file && x.test === o.test);
        if (j < i) p(w, `is for the same case as overrides[${j}]`);
      });
  }
}

// The acceptance entries the results files under `dir` give, by item id, and
// the files to copy. Only the ticket's own tests (tagged @<ticket>) count, and
// each must have run at `commit` with nothing uncommitted, from a spec that
// is in that commit. Every attempt of a test is looked at: a retry that
// passed doesn't hide one that failed. Each entry's test status is kept in
// `testStatus`, so a PASS can't rest on a test that failed. Every attempt of
// the ticket's tests goes on `ran` ({ where, startedAt }), for the app check.
function acceptanceEntries({ dir, ticket, commit, worktree, draftIds, problems, notes, copies, testStatus, ran }) {
  const byItem = new Map();
  let files;
  try {
    files = findResults(dir);
  } catch (e) {
    problems.push(`can't read the acceptance results folder ${dir}: ${e.code ?? e.message}`);
    return byItem;
  }
  if (!files.length) notes.push(`no ${RESULTS_FILE} files under ${dir}`);
  const tests = new Map();
  let others = 0;
  for (const file of files) {
    const bad = checkSource(file, { inside: dir, exts: [".json"], what: "the results file" });
    if (bad) {
      problems.push(bad);
      continue;
    }
    let r;
    try {
      r = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      problems.push(`can't read ${file}: ${e.message}`);
      continue;
    }
    if (!isObj(r) || !Array.isArray(r.titlePath) || !Array.isArray(r.steps) || typeof r.file !== "string") {
      problems.push(`${file} isn't an ${RESULTS_FILE} from the kit's acceptance helper (no titlePath, file or steps)`);
      continue;
    }
    if (!(r.tags ?? []).some((t) => idKey(t) === idKey(`@${ticket}`))) {
      others++;
      continue;
    }
    const key = JSON.stringify(r.titlePath);
    if (!tests.has(key)) tests.set(key, []);
    tests.get(key).push({ r, file });
  }
  if (others) notes.push(`${others} results file${others === 1 ? "" : "s"} for tests not tagged @${ticket} left out`);

  const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : String(sha));
  const unmatched = [];
  for (const attempts of tests.values()) {
    attempts.sort((a, b) => (a.r.retry ?? 0) - (b.r.retry ?? 0));
    const { r, file } = attempts.at(-1);
    const where = `"${r.titlePath.join(" > ")}" (${path.dirname(file)})`;
    for (const a of attempts) ran.push({ where: `"${a.r.titlePath.join(" > ")}" (${path.dirname(a.file)})`, startedAt: a.r.startedAt, app: a.r.app });
    const retries = new Set(attempts.map((a) => a.r.retry ?? 0));
    if (retries.size < attempts.length) {
      problems.push(`there are two results for the test ${where}: keep one run's results in the folder`);
      continue;
    }
    if (attempts.length > 1 && attempts.some((a) => attemptFailed(a.r)))
      problems.push(`the test ${where} failed on an earlier attempt and was retried: a retry that passes doesn't undo a failure (the library runs with no retries); re-run it`);
    // Pinned to the commit the evidence covers.
    if (typeof r.commit !== "string") problems.push(`the results for ${where} don't say which commit they ran at (update acceptance/_kit/ac.ts from the kit, then re-run)`);
    else if (r.commit !== commit) problems.push(`the results for ${where} ran at ${short(r.commit)}, not at HEAD (${short(commit)}): re-run the ticket's cases`);
    if (r.dirty !== false && typeof r.commit === "string") problems.push(`the results for ${where} ran with uncommitted changes: commit, then re-run the ticket's cases`);
    const spec = `${SPEC_ROOT}/${r.file}`;
    if (!safeEvidencePath(r.file) || !git(["cat-file", "-e", `HEAD:${spec}`], worktree).ok)
      problems.push(`the results for ${where} are for ${spec}, which isn't in the commit at HEAD`);

    const name = stableName(spec, r.titlePath);
    let video = null;
    if (r.video) {
      const from = path.resolve(path.dirname(file), String(r.video));
      const bad = checkSource(from, { inside: dir, exts: VIDEO_EXTS, what: `the video named by ${file},` });
      if (bad) problems.push(bad);
      else {
        video = `videos/${name}.webm`;
        copies.push({ from, to: video });
      }
    }
    const results = `results/${name}.json`;
    copies.push({ from: file, to: results });
    for (const s of r.steps) {
      const claimed = stepItemId(s.label);
      if (claimed === null) {
        unmatched.push(`"${s.label}" (${r.title})`);
        continue;
      }
      const id = draftIds.get(idKey(claimed));
      if (!id) {
        problems.push(`the step "${s.label}" in "${r.title}" (${spec}) names ${claimed}, which isn't an item in the draft`);
        continue;
      }
      if (!byItem.has(id)) byItem.set(id, []);
      const entry = {
        type: "acceptance",
        spec,
        test: r.title,
        titlePath: r.titlePath,
        step: s.label,
        status: s.status,
        video,
        startMs: s.startMs,
        endMs: s.endMs ?? null,
        results,
      };
      testStatus.set(entry, r.status);
      byItem.get(id).push(entry);
    }
  }
  if (unmatched.length) notes.push(`steps that name no checklist item (left out): ${unmatched.join(", ")}`);
  return byItem;
}

// What makes two draft entries the same observation, for keeping its
// takenAt across builds: the file it points at, the words written, or the
// request and what came back.
const SAME_ENTRY = {
  screenshot: ["path"],
  file: ["path"],
  manual: ["text"],
  request: ["method", "url", "status", "request", "response"],
};
const sameEntry = (a, b) => a.type === b.type && SAME_ENTRY[a.type].every((k) => a[k] === b[k]);
const sameBytes = (a, b) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

// Puts the draft's reasons (or, failing that, the reasons the last build
// had for the very same change) on the changed-cases check's flagged list.
function mergeReasons(changedCases, reasons, previous, notes) {
  if (!Array.isArray(changedCases.flagged)) return changedCases;
  const used = new Set();
  const same = (a, b) => a.file === b.file && (a.test ?? null) === (b.test ?? null) && a.change === b.change;
  const flagged = changedCases.flagged.map((f) => {
    const i = reasons.findIndex((r) => same(r, f) && (!Object.hasOwn(r, "old") || r.old === f.old));
    if (i >= 0) {
      used.add(i);
      return { ...f, reason: reasons[i].reason };
    }
    if (f.reason) return f;
    const old = (previous ?? []).find((p) => same(p, f) && p.old === f.old && p.new === f.new && p.reason);
    return old ? { ...f, reason: old.reason } : f;
  });
  reasons.forEach((r, i) => {
    if (!used.has(i)) notes.push(`the draft's reason for ${r.file}${r.test ? ` ("${r.test}")` : ""} (${r.change}) matches no flagged change`);
  });
  return { ...changedCases, flagged };
}

// Puts the owner's overrides on the library run's failures that couldn't be
// compared with the base (brokeIt cases with base null), matched by file and
// test. The draft's `overrides` is the only source: the orchestrator keeps an
// entry there while it holds, and takes the owner's word back by removing
// it. Nothing is carried from the evidence.json already there, and the
// library file's own overrides are never taken, so nothing comes back on its
// own. Each draft override must be for a case that fails in this run and
// wasn't compared, given at the run's commit or one before it on the
// ticket's own branch, after `forkPoint` (where it leaves its base);
// `commitKnown` says whether git knows a commit, `isAncestor(a, b)` whether a
// is b or before it. Anything else is a problem: the orchestrator takes it out and,
// should the case fail again without a comparison, asks the owner again. An
// override the last evidence had that this build doesn't apply is noted.
function applyOverrides(library, given, previous, problems, notes, { commitKnown, isAncestor, forkPoint }) {
  const lists = ["brokeIt", "alreadyBroken", "unreliable"];
  if (!lists.every((k) => Array.isArray(library[k]))) return library;
  const out = Object.fromEntries(lists.map((k) => [k, library[k].map((c) => (isObj(c) ? (({ override, ...rest }) => rest)(c) : c))]));
  const same = (a, b) => isObj(b) && a.file === b.file && a.test === b.test;
  const at = typeof library.commit === "string" ? library.commit.slice(0, 7) : "?";
  const name = (o) => `"${o.test}" (${o.file})`;
  // Where a case is in this run: "open" (fails, couldn't be compared),
  // "compared" (this ticket broke it), "alreadyBroken", "unreliable", or null.
  const where = (o) => {
    if (out.brokeIt.some((c) => same(o, c) && c.base !== null)) return "compared";
    if (out.brokeIt.some((c) => same(o, c) && c.base === null)) return "open";
    return lists.slice(1).find((k) => out[k].some((c) => same(o, c))) ?? null;
  };
  const why = {
    compared: "the run compared it with the base, where it passes, and it fails on this branch, so this ticket broke it. The owner can't override that: take it out of the draft's overrides and tell the owner what the comparison found",
    alreadyBroken: "the run found it fails on the base too (already broken), which doesn't hold the PR back",
    unreliable: "the run found it passes only sometimes (unreliable), which doesn't hold the PR back",
    null: "it didn't fail in this run",
  };
  const takeOut = "take it out of the draft's overrides; if it fails again later and can't be compared, ask the owner again";
  // The cases in this run whose file and test differ from `o`'s only in
  // case, spacing or slashes. Named only for an entry given at this very run
  // (a fresh typo): one from an earlier run that matches nothing exactly has
  // lapsed, and a near name may be a different test the owner never saw.
  const loose = (s) => String(s ?? "").replace(/\\/g, "/").replace(/\s+/g, " ").trim().toLowerCase();
  const near = (o) => lists.flatMap((k) => out[k]).filter((c) => isObj(c) && loose(c.file) === loose(o.file) && loose(c.test) === loose(o.test));
  const askAgain = "the owner's answer was for a run that isn't on this ticket's branch, so take the entry out of the draft and ask the owner again";
  const applied = [];
  for (const o of given) {
    const w = where(o);
    const cases = w === null && o.givenAt === library.commit ? near(o) : [];
    if (cases.length) {
      problems.push(
        `the draft's override for ${name(o)} matches no case in the library run at ${at} exactly. ${cases.length === 1 ? "A case with a similar name" : "Cases with similar names"} failed: ${cases.map(name).join(", ")}. ${cases.length === 1 ? "It" : "Each"} may be a different test from the one the owner answered about: check with the owner which case their answer was about before changing the entry`,
      );
      continue;
    }
    if (w !== "open") {
      problems.push(`the draft's override for ${name(o)} doesn't apply to the library run at ${at}: ${why[w]}${w === "compared" ? "" : `: ${takeOut}`}`);
      continue;
    }
    // The run the owner was shown must be this one or an earlier one on the
    // ticket's own branch: not a commit from before it started, nor one a
    // rebase or amend has left behind.
    const sha = typeof o.givenAt === "string" ? o.givenAt.slice(0, 7) : "?";
    if (!commitKnown(o.givenAt) || typeof library.commit !== "string" || !isAncestor(o.givenAt, library.commit)) {
      problems.push(`the draft's override for ${name(o)} was given at ${sha}, which isn't in this branch's history up to the library run at ${at} (a rebase or amend since?): ${askAgain}`);
      continue;
    }
    if (forkPoint && isAncestor(o.givenAt, forkPoint)) {
      problems.push(`the draft's override for ${name(o)} was given at ${sha}, which is on the base, at or before where this ticket's branch starts (${forkPoint.slice(0, 7)}): ${askAgain}`);
      continue;
    }
    const word = Object.fromEntries(OVERRIDE_KEYS.map((k) => [k, o[k]]));
    out.brokeIt = out.brokeIt.map((c) => (same(o, c) && c.base === null ? { ...c, override: word } : c));
    applied.push(o);
  }
  // What the last evidence had and this build doesn't: said, so it's seen.
  for (const c of Array.isArray(previous?.brokeIt) ? previous.brokeIt : [])
    if (isObj(c) && isObj(c.override) && !applied.some((o) => same(o, c)))
      notes.push(
        `the owner's override for ${name(c)}, given at ${String(c.override.givenAt).slice(0, 7)}, in the evidence.json already there, isn't applied now: ${
          given.some((o) => same(o, c)) ? "the draft's entry for it doesn't apply (above)" : "the draft's overrides don't have it"
        }`,
      );
  return { ...library, ...out };
}

// The files git tracks in `worktree` that were last written at or after
// `since` (ms), but those under acceptance/ (the verifier writes there while
// the app runs): { late } or { error }.
function writtenSince(worktree, since) {
  const r = spawnSync("git", ["ls-files", "-z"], { cwd: worktree, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return { error: `${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim() || `exit ${r.status}` };
  const late = [];
  for (const f of r.stdout.split("\0")) {
    if (!f || f.startsWith(`${SPEC_ROOT}/`)) continue;
    try {
      if (fs.lstatSync(path.join(worktree, ...f.split("/"))).mtimeMs >= since) late.push(f);
    } catch {}
  }
  return { late };
}

// "127.0.0.1:3000", "[::1]:3000".
const hostPort = (address, port) => (String(address).includes(":") ? `[${String(address).replace(/^\[|\]$/g, "")}]:${port}` : `${address}:${port}`);
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};
// A recorded process, for messages: "node.exe, pid 12, started at ...".
const recorded = (p) => `${p?.name ?? "(unknown)"}, pid ${p?.pid}${p?.started ? `, started at ${p.started}` : ""}`;

// What stops the build trusting the apps the results ran against (see "The
// app" at the top), added to `problems`. `appUrl` is the URL of an app the
// results ran against, a list of them (one for each app process the
// verification guide starts: a backend on another port, say), or "none".
// `ran` is every attempt of the ticket's tests: [{ where, startedAt, app }];
// `library` the library section (or null); `dirty` whether the worktree has
// uncommitted changes (already a problem, so its files aren't looked at
// again).
function appProblems({ appUrl, serviceUrl, words, worktree, commit, dirty, ran, library, ticket, acceptanceDir, problems }) {
  const urls = (Array.isArray(appUrl) ? appUrl : [appUrl]).filter((u) => typeof u === "string" && u);
  // The shared local stack's services, by port (see "The app" at the top).
  const services = new Map();
  for (const u of (Array.isArray(serviceUrl) ? serviceUrl : [serviceUrl]).filter((x) => typeof x === "string" && x)) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      problems.push(`--service-url ${u} isn't a URL`);
      continue;
    }
    services.set(portOf(parsed), u);
  }
  for (const u of urls) {
    let port;
    try {
      port = portOf(new URL(u));
    } catch {
      continue;
    }
    if (services.has(port)) problems.push(`port ${port} is given as both --app-url ${u} and --service-url ${services.get(port)}: a service of the shared stack isn't the ticket's app`);
  }
  if (!urls.length) {
    problems.push(
      "no app given: pass --app-url with the URL of the ticket's app the acceptance results ran against (the build checks it started after the latest commit), or --app-url none for a ticket with no acceptance results",
    );
    return;
  }
  const libraryAtHead = !!commit && isObj(library) && library.commit === commit;
  if (urls.includes("none")) {
    if (urls.length > 1) {
      problems.push("--app-url none can't be given with another --app-url");
      return;
    }
    if (ran.length)
      problems.push(
        `--app-url none is only for a ticket with no acceptance results, but ${acceptanceDir} has ${ran.length} for ${ticket}: pass --app-url with the URL of the app they ran against`,
      );
    if (libraryAtHead)
      problems.push("--app-url none is only for a build with no app checks, but the whole library ran at HEAD, against an app: pass --app-url with the URL of the app it ran against");
    return;
  }
  // Without a commit there is no HEAD to compare with (already a problem).
  if (!commit) return;

  // Each app passes the shared check. By port: { url, app }.
  const apps = new Map();
  let failed = false;
  for (const url of urls) {
    const { problem, app } = checkApp(url, worktree, words);
    if (problem) {
      problems.push(problem);
      failed = true;
    } else if (!apps.has(portOf(new URL(url)))) apps.set(portOf(new URL(url)), { url, app });
  }
  if (failed) return;
  const all = [...apps.values()];
  const describe = ({ url, app }) => `the app at ${url} (${named(app)}) started at ${app.started.toISOString()}`;
  // The app that started first (for the files) and last (for the results).
  const first = all.reduce((x, y) => (earliestStart(y.app.started) < earliestStart(x.app.started) ? y : x));
  const last = all.reduce((x, y) => (latestStart(y.app.started) > latestStart(x.app.started) ? y : x));

  // Code put back without moving HEAD (git restore, checkout -- <file>, a
  // stash) after an app started: it may run what was there before.
  if (!dirty) {
    const w = writtenSince(worktree, earliestStart(first.app.started));
    if (w.error) problems.push(`can't list the files git tracks in ${worktree} (${w.error}), so can't tell whether the app runs what HEAD has`);
    else if (w.late.length)
      problems.push(
        `files git tracks were written after ${describe(first)}, so it may not run what HEAD has (putting a file back with git restore or checkout doesn't move HEAD): ${w.late.slice(0, 10).join(", ")}${
          w.late.length > 10 ? ` and ${w.late.length - 10} more` : ""
        }. Restart it from the worktree, then ${words.next}. If the app itself writes one of these as it runs (Next.js writes next-env.d.ts, say), that's for the repo's verification guide: the build can't tell that from a change to the code`,
      );
  }

  const origins = urls.map(originOf);
  const given = [...urls.map((u) => `--app-url ${u}`), ...[...services.values()].map((u) => `--service-url ${u}`)].join(", ");
  for (const r of ran) {
    const t = typeof r.startedAt === "string" ? Date.parse(r.startedAt) : NaN;
    if (Number.isNaN(t)) problems.push(`the results for ${r.where} don't say when the test started (update the repo's acceptance/_kit/ from the kit, then re-run)`);
    else if (t <= latestStart(last.app.started))
      problems.push(`the results for ${r.where} started at ${r.startedAt}, before ${describe(last)}: they ran against an app that has been restarted or replaced since: ${words.next}`);
    const rec = r.app;
    if (!isObj(rec) || !Array.isArray(rec.servers) || !rec.servers.length || !rec.servers.every(isObj)) {
      problems.push(`the results for ${r.where} don't record which app they ran against (update the repo's acceptance/_kit/ from the kit, then re-run)`);
      continue;
    }
    if (!origins.includes(originOf(rec.baseURL))) problems.push(`the results for ${r.where} ran against ${rec.baseURL}, not ${given}: build with the URL they ran against`);
    // Servers on this machine (a record without `local` counts as one).
    const local = rec.servers.filter((s) => s.local !== false);
    if (!local.length)
      problems.push(`none of the servers that answered the results for ${r.where} is on this machine (${rec.servers.map((s) => `${s.host}:${s.port}`).join(", ")}), so they didn't check the app`);
    for (const s of local) {
      const port = Number(s.port);
      const at = s.address ? hostPort(s.address, port) : `${s.host}:${port}`;
      const a = apps.get(port);
      // A service of the shared stack: trusted, whoever answered.
      if (!a && services.has(port)) continue;
      if (Array.isArray(s.processes))
        problems.push(
          `the results for ${r.where} were answered at ${at}, where more than one process listened when the test ran (${s.processes.map(recorded).join("; ")}), so it isn't clear which answered: stop the others, restart the app from the worktree, then ${words.next}`,
        );
      else if (!isObj(s.process) || !Number.isInteger(s.process.pid))
        problems.push(
          s.error
            ? `can't tell which process answered the results for ${r.where} at ${at} (${s.error}): ${words.next}`
            : `the results for ${r.where} don't record which process answered them at ${at} (update the repo's acceptance/_kit/ from the kit, then re-run)`,
        );
      else if (!a)
        problems.push(
          `the results for ${r.where} were answered at ${at} by ${recorded(s.process)}, and port ${port} isn't any --app-url's or --service-url's (${given}): if the verification guide starts that app too, restart it from the worktree and pass its URL with another --app-url (then ${words.next}); if it's a service of the shared local stack the guide lists, pass its URL with --service-url`,
        );
      else if (s.process.pid !== a.app.pid || Date.parse(s.process.started) !== a.app.started.getTime())
        problems.push(
          `the results for ${r.where} were answered at ${at} by ${recorded(s.process)}, but the process listening on port ${port} now is ${named(a.app)}, started at ${a.app.started.toISOString()}: they ran against an app that has been restarted or replaced since: ${words.next}`,
        );
    }
  }

  // The whole library run at HEAD must have started after the apps did too.
  if (libraryAtHead) {
    const t = typeof library.ranAt === "string" ? Date.parse(library.ranAt) : NaN;
    if (Number.isNaN(t)) problems.push("the library section doesn't say when the library ran (ranAt): classify the run again with the kit's classify-library");
    else if (t <= latestStart(last.app.started))
      problems.push(
        `the whole library ran at HEAD from ${library.ranAt}, before ${describe(last)}: it ran against an app that has been restarted or replaced since: the whole library has to run again (orchestrator-kit-reverify --whole-library)`,
      );
  }
}

// Everything the build would write, and what stops it. Options:
//   draft          the parsed draft
//   worktree       the ticket worktree (its HEAD is the commit covered)
//   evidenceDir    the evidence folder
//   acceptanceDir  the acceptance library's results folder, or null
//   sections       { testsFailBefore, changedCases, library }: file paths or null
//   decisionsFile  the decision log, or null
//   existing       the evidence.json already in the folder (parsed), or null
//   appUrl         the URL of the ticket's app the acceptance results ran
//                  against, a list of them (one for each app process the
//                  verification guide starts), or "none" for a build with
//                  no app checks; required (see "The app" above)
//   serviceUrl     the URLs of the shared local stack's services the
//                  results may have reached (a list, or one; trusted, see
//                  "The app" above)
//   appWords       what the app's messages say (app-check.mjs's BUILD_WORDS,
//                  or REVERIFY_WORDS from the re-verify step)
//   now            the time to stamp (a Date)
export function planBuild({ draft, worktree, evidenceDir, acceptanceDir = null, sections = {}, decisionsFile = null, existing = null, appUrl, serviceUrl = [], appWords = BUILD_WORDS, now = new Date() }) {
  const problems = [];
  const notes = [];
  const copies = [];

  // The commit, pinned: a clean worktree on a branch.
  const head = git(["rev-parse", "--verify", "HEAD"], worktree);
  if (!head.ok) problems.push(`${worktree} isn't a git worktree with a commit: ${head.err}`);
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], worktree);
  if (head.ok && !branch.ok) problems.push(`${worktree} isn't on a branch (detached HEAD)`);
  let dirtyWorktree = false;
  if (head.ok) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=all"], worktree);
    const dirty = status.out ? status.out.split("\n") : [];
    dirtyWorktree = !status.ok || dirty.length > 0;
    if (!status.ok) problems.push(`can't read git status in ${worktree}: ${status.err}`);
    else if (dirty.length)
      problems.push(
        `${worktree} has uncommitted changes, so the evidence can't be pinned to a commit: commit them (acceptance/ changes with the verifier's commit) and build again:\n${dirty
          .slice(0, 15)
          .map((l) => `      ${l}`)
          .join("\n")}${dirty.length > 15 ? `\n      ... and ${dirty.length - 15} more` : ""}`,
      );
  }
  const commit = head.ok ? head.out : null;

  checkDraft(draft, problems);
  if (!isObj(draft) || !Array.isArray(draft.checklist)) return { data: null, copies, problems, notes };
  const items = draft.checklist.filter(isObj);
  const draftIds = new Map(items.filter((i) => typeof i.id === "string").map((i) => [idKey(i.id), i.id]));

  const prev = isObj(existing) && existing.ticket === draft.ticket ? existing : null;
  if (isObj(existing) && !prev) notes.push(`the evidence.json already there is for ${existing.ticket}, not ${draft.ticket}: nothing carried over`);

  const testStatus = new Map();
  const ran = [];
  const steps = acceptanceDir
    ? acceptanceEntries({ dir: acceptanceDir, ticket: draft.ticket, commit, worktree, draftIds, problems, notes, copies, testStatus, ran })
    : new Map();

  const checklist = items.map((d) => {
    const acc = steps.get(d.id) ?? [];
    const old = prev?.checklist?.find?.((i) => i?.id === d.id);
    const oldEntries = Array.isArray(old?.evidence) ? old.evidence.filter(isObj) : [];
    const own = (d.evidence ?? []).filter(isObj).map((e) => {
      const { from, ...entry } = e;
      // A file copied in that differs from the one already there is new.
      let fresh = false;
      if ((e.type === "screenshot" || e.type === "file") && typeof e.path === "string") {
        const exts = e.type === "screenshot" ? IMAGE_EXTS : null;
        const inPlace = path.join(evidenceDir, ...e.path.split("/"));
        if (!safeEvidencePath(e.path)) problems.push(`${d.id}: ${JSON.stringify(e.path)} isn't a path inside the evidence folder`);
        else if (from) {
          const bad = checkSource(from, { exts, what: `${d.id}: the file to copy in,` });
          if (bad) problems.push(bad);
          else {
            fresh = !sameBytes(from, inPlace);
            copies.push({ from, to: e.path });
          }
        } else {
          const bad = checkSource(inPlace, { inside: evidenceDir, exts, what: `${d.id}: the evidence file` });
          if (bad) problems.push(`${bad} (put it in the evidence folder, or give its "from" path to copy it in)`);
        }
      }
      if (UNREPLAYABLE.includes(e.type) && !Object.hasOwn(e, "takenAt")) {
        // The same observation as last build keeps the commit it was made
        // at; only a new one gets HEAD.
        const was = fresh ? undefined : oldEntries.find((o) => sameEntry(o, entry) && typeof o.takenAt === "string");
        entry.takenAt = was ? was.takenAt : commit;
      }
      return entry;
    });
    const item = { id: d.id, text: d.text, kind: d.kind, status: d.status, checkedAt: d.status === "PASS" || d.status === "FAIL" ? commit : null };
    if (Object.hasOwn(d, "note")) item.note = d.note;
    item.evidence = [...acc, ...own];
    if (Object.hasOwn(d, "owner")) item.owner = d.owner;

    // The owner's word carries over: the verifier's draft says OWNER CHECK,
    // the owner confirmed it (or said it can wait) since. Only for the item
    // the owner saw: same id, text and kind.
    if (d.kind === "owner" && d.status === "OWNER CHECK" && !Object.hasOwn(d, "owner") && isObj(old?.owner)) {
      if (old.text !== d.text || old.kind !== d.kind)
        notes.push(`${d.id} changed since the owner ${old.status === "OWNER CONFIRMED" ? "confirmed" : "deferred"} it (its ${old.text !== d.text ? "text" : "kind"}): it's OWNER CHECK again, so ask the owner again`);
      else if (old.status === "OWNER CONFIRMED") Object.assign(item, { status: "OWNER CONFIRMED", owner: old.owner });
      else if (old.status === "OWNER CHECK" && old.owner.deferred === true) item.owner = old.owner;
    }

    // A PASS can't rest on a test that failed, even if its own step passed.
    if (d.status === "PASS")
      for (const e of acc)
        if (testStatus.get(e) !== "passed")
          problems.push(`${d.id} is marked PASS, but the test "${e.test}" (${e.spec}) that checks it ${testStatus.get(e) ?? "didn't finish"}: a later step or the test itself failed after "${e.step}"`);

    // A website or API item that passed is checked by an acceptance step
    // (or, for the website, by hand): one with neither wasn't checked here.
    if ((d.kind === "web" || d.kind === "api") && d.status === "PASS" && !acc.length && !own.some((e) => e.type === "manual"))
      problems.push(
        `${d.id} is ${d.kind === "api" ? "an api" : "a web"} item marked PASS, but no acceptance step is labelled "${d.id}: ..."${acceptanceDir ? ` in ${acceptanceDir}` : " (no --acceptance folder given)"}${d.kind === "web" ? ", and it has no manual entry" : ""}`,
      );
    return item;
  });

  const section = (name) => (sections[name] ? readSection(sections[name], name, problems) : null);

  // The library run must be this branch's: at HEAD, or at a commit HEAD
  // builds on (the library needn't re-run for every commit).
  let library = section("library");
  const overrides = Array.isArray(draft.overrides) ? draft.overrides.filter(isObj) : [];
  // Where the ticket's branch starts: the merge base of HEAD and its base
  // branch (origin/<base>, or <base> where there's no origin). An override
  // given at or before it isn't for one of this ticket's runs.
  let forkPoint = null;
  if (library && overrides.length && commit && typeof draft.base === "string") {
    const ref = [`origin/${draft.base}`, draft.base].find((r) => git(["rev-parse", "--verify", "--quiet", `${r}^{commit}`], worktree).ok);
    const mb = ref ? git(["merge-base", ref, "HEAD"], worktree) : null;
    if (mb?.ok) forkPoint = mb.out;
    else
      problems.push(
        `can't tell where this ticket's branch starts (${ref ? `no merge base of ${ref} and HEAD` : `neither origin/${draft.base} nor ${draft.base} is a branch git knows here`}), so the overrides' commits can't be checked: fetch the base, then build again`,
      );
  }
  if (library)
    library = applyOverrides(library, overrides, prev?.library, problems, notes, {
      commitKnown: (sha) => typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha) && git(["cat-file", "-e", `${sha}^{commit}`], worktree).ok,
      isAncestor: (a, b) => git(["merge-base", "--is-ancestor", a, b], worktree).ok,
      forkPoint,
    });
  else if (overrides.length)
    problems.push("the draft has overrides, but no library file was given: an override is checked against the library run it was given for, so give --library");
  if (commit && typeof library?.commit === "string") {
    const sha = library.commit.slice(0, 7);
    if (!git(["merge-base", "--is-ancestor", library.commit, "HEAD"], worktree).ok)
      problems.push(`the library ran at ${sha}, which isn't in this branch's history (another ticket's library?): the whole library has to run in this worktree (orchestrator-kit-reverify --whole-library)`);
    else if (library.commit !== commit) {
      const n = Number(git(["rev-list", "--count", `${library.commit}..HEAD`], worktree).out);
      notes.push(`the library ran at ${sha}, ${n} commit${n === 1 ? "" : "s"} before HEAD`);
    }
  }
  appProblems({ appUrl, serviceUrl, words: appWords, worktree, commit, dirty: dirtyWorktree, ran, library, ticket: draft.ticket, acceptanceDir, problems });
  let changedCases = section("changedCases");
  if (changedCases) changedCases = mergeReasons(changedCases, Array.isArray(draft.reasons) ? draft.reasons.filter(isObj) : [], prev?.changedCases?.flagged, notes);
  else if (Array.isArray(draft.reasons) && draft.reasons.length) notes.push("the draft has reasons, but no changed-cases file was given");

  let decisions = [];
  if (decisionsFile) {
    try {
      decisions = parseDecisions(fs.readFileSync(decisionsFile, "utf8"), problems, decisionsFile);
    } catch (e) {
      problems.push(`can't read the decision log ${decisionsFile}: ${e.code ?? e.message}`);
    }
  }

  const keep = (k) => (Object.hasOwn(draft, k) ? draft[k] : prev && Object.hasOwn(prev, k) ? prev[k] : null);
  const data = {
    format: FORMAT,
    ticket: draft.ticket,
    title: draft.title,
    branch: branch.ok ? branch.out : null,
    base: draft.base,
    commit,
    generatedAt: now.toISOString(),
    pr: keep("pr"),
    pageUrl: keep("pageUrl"),
    summary: draft.summary,
    releaseNotes: Object.hasOwn(draft, "releaseNotes") ? draft.releaseNotes : null,
    checklist,
    changedCases,
    testsFailBefore: section("testsFailBefore"),
    library,
    decisions,
    review: Object.hasOwn(draft, "review") ? draft.review : null,
    risk: Object.hasOwn(draft, "risk") ? draft.risk : [],
  };
  if (Object.hasOwn(draft, "howItWorks")) data.howItWorks = draft.howItWorks;
  if (Object.hasOwn(draft, "followUps")) data.followUps = draft.followUps;

  // Only once the worktree gave a commit and branch: otherwise every
  // commit-shaped field would be reported again here.
  if (commit && branch.ok) for (const e of validateEvidence(data)) problems.push(`the built file wouldn't be valid: ${e}`);
  return { data, copies, problems, notes };
}

// Copies the plan's files into the evidence folder, then writes
// evidence.json. Everything is copied into a staging folder first, so a
// copy that fails leaves every file the old evidence.json points at as it
// was; then each is renamed into place, evidence.json last.
export function writeBuild({ data, copies }, evidenceDir) {
  // Every file lands inside the evidence folder, or nothing is written.
  const outside = copies.filter((c) => !safeEvidencePath(c.to));
  if (outside.length) throw new Error(`can't copy to ${outside.map((c) => JSON.stringify(c.to)).join(", ")}: not a path inside the evidence folder`);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(evidenceDir, ".build-"));
  const staged = [];
  try {
    for (const c of copies) {
      const to = path.join(evidenceDir, ...c.to.split("/"));
      if (path.resolve(c.from) === path.resolve(to)) continue;
      const tmp = path.join(staging, String(staged.length));
      fs.copyFileSync(c.from, tmp);
      staged.push([tmp, to]);
    }
    const tmp = path.join(staging, EVIDENCE_FILE);
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    staged.push([tmp, path.join(evidenceDir, EVIDENCE_FILE)]);
    for (const [from, to] of staged) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return path.join(evidenceDir, EVIDENCE_FILE);
}

// Statuses, for the summary line.
export function tally(checklist) {
  const n = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const i of checklist) if (Object.hasOwn(n, i.status)) n[i.status]++;
  return STATUSES.filter((s) => n[s]).map((s) => `${n[s]} ${s}`).join(", ");
}
