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
// the file being written (an uncommitted worktree, a draft the format can't
// take, a step naming an item the draft doesn't have, a result that fails the
// format's checks); its notes are worth saying but don't stop it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FORMAT, STATUSES, validateEvidence } from "./evidence-format.mjs";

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

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const posix = (p) => p.split(path.sep).join("/");

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: `${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim() };
}

// An item id as written in a step's label or the draft, for comparing:
// "AC 2", "ac2" and "AC-2" are the same item.
const idKey = (s) => String(s).replace(/[\s-]+/g, "").toLowerCase();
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
function findResults(dir) {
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
function checkDraft(draft, problems) {
  const p = (where, msg) => problems.push(`draft ${where}: ${msg}`);
  if (!isObj(draft)) return p("(file)", "must be a JSON object");
  const keys = (obj, where, required, optional) => {
    for (const k of required) if (!Object.hasOwn(obj, k)) p(`${where}${k}`, "is missing");
    for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) p(`${where}${k}`, "isn't a key of the draft format (a typo?)");
  };
  keys(draft, "", ["ticket", "title", "base", "summary", "checklist"], ["releaseNotes", "review", "risk", "howItWorks", "followUps", "pr", "pageUrl", "reasons"]);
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
}

// The acceptance entries the results files under `dir` give, by item id, and
// the files to copy. Only the ticket's own tests (tagged @<ticket>) count.
function acceptanceEntries({ dir, ticket, draftIds, problems, notes, copies }) {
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
    const prev = tests.get(key);
    if (prev && prev.r.retry === r.retry)
      problems.push(`two results for the test ${r.titlePath.join(" > ")} (${path.dirname(prev.file)} and ${path.dirname(file)}): keep one run's results in the folder`);
    else if (!prev || (r.retry ?? 0) > (prev.r.retry ?? 0)) tests.set(key, { r, file });
  }
  if (others) notes.push(`${others} results file${others === 1 ? "" : "s"} for tests not tagged @${ticket} left out`);

  const unmatched = [];
  for (const { r, file } of tests.values()) {
    const spec = `${SPEC_ROOT}/${r.file}`;
    const name = stableName(spec, r.titlePath);
    let video = null;
    if (r.video) {
      const from = path.resolve(path.dirname(file), r.video);
      if (!fs.existsSync(from)) problems.push(`${file} names the video ${r.video}, which isn't there`);
      else {
        video = `videos/${name}${path.extname(from) || ".webm"}`;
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
      byItem.get(id).push({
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
      });
    }
  }
  if (unmatched.length) notes.push(`steps that name no checklist item (left out): ${unmatched.join(", ")}`);
  return byItem;
}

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

// Everything the build would write, and what stops it. Options:
//   draft          the parsed draft
//   worktree       the ticket worktree (its HEAD is the commit covered)
//   evidenceDir    the evidence folder
//   acceptanceDir  the acceptance library's results folder, or null
//   sections       { testsFailBefore, changedCases, library }: file paths or null
//   decisionsFile  the decision log, or null
//   existing       the evidence.json already in the folder (parsed), or null
//   now            the time to stamp (a Date)
export function planBuild({ draft, worktree, evidenceDir, acceptanceDir = null, sections = {}, decisionsFile = null, existing = null, now = new Date() }) {
  const problems = [];
  const notes = [];
  const copies = [];

  // The commit, pinned: a clean worktree on a branch.
  const head = git(["rev-parse", "--verify", "HEAD"], worktree);
  if (!head.ok) problems.push(`${worktree} isn't a git worktree with a commit: ${head.err}`);
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], worktree);
  if (head.ok && !branch.ok) problems.push(`${worktree} isn't on a branch (detached HEAD)`);
  if (head.ok) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=all"], worktree);
    const dirty = status.out ? status.out.split("\n") : [];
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

  const steps = acceptanceDir ? acceptanceEntries({ dir: acceptanceDir, ticket: draft.ticket, draftIds, problems, notes, copies }) : new Map();

  const checklist = items.map((d) => {
    const acc = steps.get(d.id) ?? [];
    const own = (d.evidence ?? []).filter(isObj).map((e) => {
      const { from, ...entry } = e;
      if (UNREPLAYABLE.includes(e.type) && !Object.hasOwn(e, "takenAt")) entry.takenAt = commit;
      if ((e.type === "screenshot" || e.type === "file") && typeof e.path === "string") {
        if (from) {
          if (!fs.existsSync(from)) problems.push(`${d.id}: the file to copy in, ${from}, isn't there`);
          else copies.push({ from, to: e.path });
        } else if (!fs.existsSync(path.join(evidenceDir, e.path)))
          problems.push(`${d.id}: ${e.path} isn't in the evidence folder (put it there, or give its "from" path to copy it in)`);
      }
      return entry;
    });
    const item = { id: d.id, text: d.text, kind: d.kind, status: d.status, checkedAt: d.status === "PASS" || d.status === "FAIL" ? commit : null };
    if (Object.hasOwn(d, "note")) item.note = d.note;
    item.evidence = [...acc, ...own];
    if (Object.hasOwn(d, "owner")) item.owner = d.owner;

    // The owner's word carries over: the verifier's draft says OWNER CHECK,
    // the owner confirmed it (or said it can wait) since.
    const old = prev?.checklist?.find?.((i) => i?.id === d.id);
    if (d.kind === "owner" && d.status === "OWNER CHECK" && !Object.hasOwn(d, "owner") && isObj(old?.owner)) {
      if (old.status === "OWNER CONFIRMED") Object.assign(item, { status: "OWNER CONFIRMED", owner: old.owner });
      else if (old.status === "OWNER CHECK" && old.owner.deferred === true) item.owner = old.owner;
    }

    // A website or API item that passed is checked by an acceptance step
    // (or, for the website, by hand): one with neither wasn't checked here.
    if ((d.kind === "web" || d.kind === "api") && d.status === "PASS" && !acc.length && !own.some((e) => e.type === "manual"))
      problems.push(
        `${d.id} is ${d.kind === "api" ? "an api" : "a web"} item marked PASS, but no acceptance step is labelled "${d.id}: ..."${acceptanceDir ? ` in ${acceptanceDir}` : " (no --acceptance folder given)"}${d.kind === "web" ? ", and it has no manual entry" : ""}`,
      );
    return item;
  });

  const section = (name) => (sections[name] ? readSection(sections[name], name, problems) : null);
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
    library: section("library"),
    decisions,
    review: Object.hasOwn(draft, "review") ? draft.review : null,
    risk: Object.hasOwn(draft, "risk") ? draft.risk : [],
  };
  if (Object.hasOwn(draft, "howItWorks")) data.howItWorks = draft.howItWorks;
  if (Object.hasOwn(draft, "followUps")) data.followUps = draft.followUps;

  // Only once the worktree gave a commit and branch: otherwise every
  // commit-shaped field would be reported again here.
  if (commit && branch.ok) for (const e of validateEvidence(data)) problems.push(`the built file wouldn't be valid: ${e}`);
  for (const c of copies) if (path.isAbsolute(c.to) || c.to.split("/").includes("..")) problems.push(`can't copy to ${c.to}: outside the evidence folder`);
  return { data, copies, problems, notes };
}

// Copies `from` to `to` whole: a temporary file next to it, then a rename.
function place(to, write) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.tmp-${process.pid}-${Date.now()}`;
  try {
    write(tmp);
    fs.renameSync(tmp, to);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// Copies the plan's files into the evidence folder, then writes
// evidence.json. A failure part way leaves the old evidence.json as it was.
export function writeBuild({ data, copies }, evidenceDir) {
  for (const c of copies) {
    const to = path.join(evidenceDir, ...c.to.split("/"));
    if (path.resolve(c.from) === path.resolve(to)) continue;
    place(to, (tmp) => fs.copyFileSync(c.from, tmp));
  }
  const file = path.join(evidenceDir, EVIDENCE_FILE);
  place(file, (tmp) => fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`));
  return file;
}

// Statuses, for the summary line.
export function tally(checklist) {
  const n = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const i of checklist) if (Object.hasOwn(n, i.status)) n[i.status]++;
  return STATUSES.filter((s) => n[s]).map((s) => `${n[s]} ${s}`).join(", ");
}
