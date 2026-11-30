// The evidence.json format (reference/evidence-format.md is the spec, and
// says the same in words): checking a file against it, and saying whether it
// is enough to open or update a PR at a commit. Read by the evidence command,
// the proof page and PR body generators, and the PR gates.
//
//   validateEvidence(data)        -> ["checklist[1].checkedAt: ...", ...]  ([] when valid)
//   prReadiness(data, head)       -> ["what's missing", ...]               ([] when ready)
//   needsVerifier(item)           -> true when re-verifying needs the verifier
//   readEvidence(file)            -> { data, errors }
//
// Every rule here is in the spec; change both together.
import fs from "node:fs";

export const FORMAT = 1;
export const KINDS = ["unit", "web", "api", "db", "owner"];
export const STATUSES = ["PASS", "FAIL", "OWNER CHECK", "OWNER CONFIRMED"];
export const STEP_STATUSES = ["passed", "failed", "interrupted"];
export const BUCKETS = ["failed-on-base", "could-not-run-on-base", "passed-on-base"];
export const CHANGES = ["step-renamed", "assertion-changed", "step-removed", "case-removed", "case-renamed"];
export const SEVERITIES = ["red", "yellow"];
export const FOLLOW_UP_KINDS = ["fix", "follow-up"];
export const FOLLOW_UP_STATUSES = ["draft", "approved", "posted"];
// Evidence entries the orchestrator can re-run without the verifier.
export const REPLAYABLE = ["acceptance", "test", "query"];

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const show = (v) => (typeof v === "string" ? JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v) : JSON.stringify(v));

// A checker for one object: records errors against `where` (a JSON path).
function checker(errors) {
  const at = (where, key) => (where ? (typeof key === "number" ? `${where}[${key}]` : `${where}.${key}`) : String(key));
  const fail = (where, msg) => errors.push(`${where}: ${msg}`);

  // Checks `obj` is an object with exactly `required` + (any of) `optional`
  // keys. Returns false (after recording why) when it isn't an object.
  function shape(obj, where, required, optional = []) {
    if (!isObj(obj)) {
      fail(where || "(file)", `must be an object, not ${show(obj)}`);
      return false;
    }
    for (const k of required) if (!Object.hasOwn(obj, k)) fail(at(where, k), "is missing");
    for (const k of Object.keys(obj))
      if (!required.includes(k) && !optional.includes(k)) fail(at(where, k), "isn't a key of this format (a typo?)");
    return true;
  }
  const has = (obj, k) => Object.hasOwn(obj, k);
  const val = {
    str(obj, where, k, { empty = false, nullable = false } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (v === null && nullable) return;
      if (typeof v !== "string") return fail(at(where, k), `must be a string${nullable ? " or null" : ""}, not ${show(v)}`);
      if (!empty && !v.trim()) fail(at(where, k), "must not be empty");
    },
    oneOf(obj, where, k, list, { nullable = false } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (v === null && nullable) return;
      if (!list.includes(v)) fail(at(where, k), `must be one of ${list.map((x) => JSON.stringify(x)).join(", ")}${nullable ? " or null" : ""}, not ${show(v)}`);
    },
    sha(obj, where, k, { nullable = false } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (v === null && nullable) return;
      if (typeof v !== "string" || !SHA.test(v))
        fail(at(where, k), `must be a full commit SHA (40 or 64 lowercase hex)${nullable ? " or null" : ""}, not ${show(v)}`);
    },
    time(obj, where, k) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (typeof v !== "string" || !TIME.test(v) || Number.isNaN(Date.parse(v)))
        fail(at(where, k), `must be a UTC ISO 8601 time like 2026-11-30T14:05:09Z, not ${show(v)}`);
    },
    int(obj, where, k, { min = 0, max = Infinity, nullable = false } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (v === null && nullable) return;
      if (!Number.isInteger(v) || v < min || v > max)
        fail(at(where, k), `must be a whole number${max < Infinity ? ` from ${min} to ${max}` : ` of at least ${min}`}${nullable ? " or null" : ""}, not ${show(v)}`);
    },
    url(obj, where, k) {
      if (!has(obj, k) || obj[k] === null) return;
      const v = obj[k];
      let ok = false;
      try {
        ok = typeof v === "string" && new URL(v).protocol === "https:";
      } catch {}
      if (!ok) fail(at(where, k), `must be an https:// URL or null, not ${show(v)}`);
    },
    // A relative path with forward slashes and no `..` (`what` says relative
    // to which folder, for the message).
    relPath(obj, where, k, what, { nullable = false } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (v === null && nullable) return;
      if (typeof v !== "string" || !v.trim()) return fail(at(where, k), `must be a path relative to ${what}${nullable ? " or null" : ""}, not ${show(v)}`);
      if (v.includes("\\")) return fail(at(where, k), `must use forward slashes: ${show(v)}`);
      if (/^[a-zA-Z]:/.test(v) || v.startsWith("/")) return fail(at(where, k), `must be relative to ${what}, not absolute: ${show(v)}`);
      if (v.split("/").some((part) => part === ".." || part === "")) fail(at(where, k), `must not contain "..", "//" or a trailing "/": ${show(v)}`);
    },
    array(obj, where, k, each, { min = 0 } = {}) {
      if (!has(obj, k)) return;
      const v = obj[k];
      if (!Array.isArray(v)) return fail(at(where, k), `must be an array, not ${show(v)}`);
      if (v.length < min) fail(at(where, k), `must have at least ${min} entr${min === 1 ? "y" : "ies"}`);
      v.forEach((x, i) => each(x, at(at(where, k), i)));
    },
    // An optional section: null, or an object checked by `fn`.
    section(obj, where, k, fn) {
      if (!has(obj, k) || obj[k] === null) return;
      fn(obj[k], at(where, k));
    },
  };
  return { shape, val, fail, at };
}

const IN_FOLDER = "the evidence folder";
const IN_REPO = "the repo root";

// All the problems with `data` as an evidence file, as "path: problem"
// strings. [] means it is valid.
export function validateEvidence(data) {
  const errors = [];
  const { shape, val, fail, at } = checker(errors);

  const TOP = [
    "format", "ticket", "title", "branch", "base", "commit", "generatedAt", "pr", "pageUrl", "summary", "releaseNotes",
    "checklist", "changedCases", "testsFailBefore", "library", "decisions", "review", "risk",
  ];
  if (!shape(data, "", TOP, ["howItWorks", "followUps"])) return errors;
  if (Object.hasOwn(data, "format") && data.format !== FORMAT) fail("format", `must be ${FORMAT}, not ${show(data.format)}`);
  for (const k of ["ticket", "title", "branch", "base"]) val.str(data, "", k);
  val.sha(data, "", "commit");
  val.time(data, "", "generatedAt");
  val.int(data, "", "pr", { min: 1, nullable: true });
  val.url(data, "", "pageUrl");
  val.str(data, "", "releaseNotes", { nullable: true });

  val.section(data, "", "summary", (s, w) => {
    if (!shape(s, w, ["what", "why", "scope", "outOfScope", "tradeoffs"])) return;
    val.str(s, w, "what");
    val.str(s, w, "why");
    for (const k of ["scope", "outOfScope", "tradeoffs"]) val.str(s, w, k, { empty: true });
  });
  if (data.summary === null) fail("summary", "must be an object, not null");

  // Checklist.
  const ids = new Map();
  val.array(data, "", "checklist", (item, w) => checkItem(item, w), { min: 1 });
  function checkItem(item, w) {
    if (!shape(item, w, ["id", "text", "kind", "status", "checkedAt", "evidence"], ["note", "owner"])) return;
    val.str(item, w, "id");
    if (typeof item.id === "string") {
      if (ids.has(item.id)) fail(at(w, "id"), `${show(item.id)} is also ${ids.get(item.id)}'s id`);
      else ids.set(item.id, w);
    }
    val.str(item, w, "text");
    val.oneOf(item, w, "kind", KINDS);
    val.oneOf(item, w, "status", STATUSES);
    val.str(item, w, "note");
    const checked = item.status === "PASS" || item.status === "FAIL";
    val.sha(item, w, "checkedAt", { nullable: !checked });
    val.array(item, w, "evidence", checkEntry);
    const entries = Array.isArray(item.evidence) ? item.evidence.length : 0;
    if (item.status === "PASS" && Array.isArray(item.evidence) && !entries) fail(at(w, "evidence"), "a PASS needs at least one evidence entry");
    if (item.status === "FAIL" && Array.isArray(item.evidence) && !entries && !Object.hasOwn(item, "note"))
      fail(w, "a FAIL needs a note (what was expected, what happened) or an evidence entry");

    const owner = item.owner;
    const ownerStatus = item.status === "OWNER CHECK" || item.status === "OWNER CONFIRMED";
    if (Object.hasOwn(item, "owner") && !ownerStatus && STATUSES.includes(item.status))
      fail(at(w, "owner"), `is only for OWNER CHECK and OWNER CONFIRMED items, not ${item.status}`);
    if (item.status === "OWNER CHECK" && Object.hasOwn(item, "owner")) {
      const ow = at(w, "owner");
      if (shape(owner, ow, ["deferred"]) && typeof owner.deferred !== "boolean")
        fail(at(ow, "deferred"), `must be true or false, not ${show(owner.deferred)}`);
    }
    if (item.status === "OWNER CONFIRMED") {
      const ow = at(w, "owner");
      if (!Object.hasOwn(item, "owner")) fail(ow, "is missing: an OWNER CONFIRMED item records the owner's note, the commit and when");
      else if (shape(owner, ow, ["note", "confirmedAt", "confirmedOn"])) {
        val.str(owner, ow, "note");
        val.sha(owner, ow, "confirmedAt");
        val.time(owner, ow, "confirmedOn");
      }
    }
  }
  function checkEntry(e, w) {
    if (!isObj(e)) return fail(w, `must be an object, not ${show(e)}`);
    switch (e.type) {
      case "acceptance":
        if (!shape(e, w, ["type", "spec", "test", "step", "status", "video", "startMs", "endMs"], ["results"])) return;
        val.relPath(e, w, "spec", IN_REPO);
        val.str(e, w, "test");
        val.str(e, w, "step");
        val.oneOf(e, w, "status", STEP_STATUSES);
        val.relPath(e, w, "video", IN_FOLDER, { nullable: true });
        val.int(e, w, "startMs");
        val.int(e, w, "endMs", { nullable: true });
        if (Number.isInteger(e.startMs) && Number.isInteger(e.endMs) && e.endMs < e.startMs) fail(at(w, "endMs"), "is before startMs");
        val.relPath(e, w, "results", IN_FOLDER);
        return;
      case "test":
        if (!shape(e, w, ["type", "file", "name"])) return;
        val.relPath(e, w, "file", IN_REPO);
        val.str(e, w, "name");
        return;
      case "query":
        if (!shape(e, w, ["type", "command", "output", "expect"])) return;
        val.str(e, w, "command");
        val.str(e, w, "output", { empty: true });
        checkExpect(e.expect, at(w, "expect"));
        return;
      case "request":
        if (!shape(e, w, ["type", "method", "url", "status"], ["request", "response"])) return;
        val.str(e, w, "method");
        val.str(e, w, "url");
        val.int(e, w, "status", { min: 100, max: 599 });
        val.str(e, w, "request", { empty: true });
        val.str(e, w, "response", { empty: true });
        return;
      case "screenshot":
      case "file":
        if (!shape(e, w, ["type", "path", "caption"])) return;
        val.relPath(e, w, "path", IN_FOLDER);
        val.str(e, w, "caption", { empty: true });
        return;
      case "manual":
        if (!shape(e, w, ["type", "text"])) return;
        val.str(e, w, "text");
        return;
      default:
        fail(at(w, "type"), `must be one of "acceptance", "test", "query", "request", "screenshot", "file", "manual", not ${show(e.type)}`);
    }
  }
  function checkExpect(x, w) {
    if (!isObj(x)) return fail(w, `must be { "contains": [...] } or { "equals": "..." }, not ${show(x)}`);
    const keys = Object.keys(x);
    if (keys.length !== 1 || !["contains", "equals"].includes(keys[0]))
      return fail(w, `must have exactly one key, "contains" or "equals", not ${show(keys)}`);
    if (keys[0] === "equals") return val.str(x, w, "equals", { empty: true });
    if (!Array.isArray(x.contains) || !x.contains.length || x.contains.some((s) => typeof s !== "string" || !s))
      fail(at(w, "contains"), `must be a non-empty array of non-empty strings, not ${show(x.contains)}`);
  }

  // Changed cases.
  val.section(data, "", "changedCases", (c, w) => {
    if (!shape(c, w, ["commit", "baseCommit", "flagged", "maintenance"])) return;
    val.sha(c, w, "commit");
    val.sha(c, w, "baseCommit");
    val.array(c, w, "flagged", (f, fw) => {
      if (!shape(f, fw, ["file", "test", "change", "old", "new", "reason"])) return;
      val.relPath(f, fw, "file", IN_REPO);
      val.str(f, fw, "test", { nullable: true });
      val.oneOf(f, fw, "change", CHANGES);
      val.str(f, fw, "old", { nullable: true, empty: true });
      val.str(f, fw, "new", { nullable: true, empty: true });
      val.str(f, fw, "reason", { nullable: true, empty: true });
    });
    val.array(c, w, "maintenance", (m, mw) => {
      if (!shape(m, mw, ["file", "test", "summary"])) return;
      val.relPath(m, mw, "file", IN_REPO);
      val.str(m, mw, "test", { nullable: true });
      val.str(m, mw, "summary");
    });
  });

  // Tests that prove it.
  val.section(data, "", "testsFailBefore", (t, w) => {
    if (!shape(t, w, ["commit", "baseCommit", "command", "tests"])) return;
    val.sha(t, w, "commit");
    val.sha(t, w, "baseCommit");
    val.str(t, w, "command");
    val.array(t, w, "tests", (x, xw) => {
      if (!shape(x, xw, ["file", "name", "bucket", "excerpt"])) return;
      val.relPath(x, xw, "file", IN_REPO);
      val.str(x, xw, "name");
      val.oneOf(x, xw, "bucket", BUCKETS);
      val.str(x, xw, "excerpt", { empty: true });
    });
  });

  // Library.
  val.section(data, "", "library", (l, w) => {
    if (!shape(l, w, ["commit", "baseCommit", "ranAt", "total", "passed", "failed", "brokeIt", "alreadyBroken", "unreliable", "setAside"])) return;
    val.sha(l, w, "commit");
    val.sha(l, w, "baseCommit", { nullable: true });
    val.time(l, w, "ranAt");
    for (const k of ["total", "passed", "failed", "setAside"]) val.int(l, w, k);
    if ([l.total, l.passed, l.failed].every(Number.isInteger) && l.passed + l.failed > l.total)
      fail(w, `passed (${l.passed}) + failed (${l.failed}) is more than total (${l.total})`);
    const runs = (r, rw) => {
      if (r === null) return;
      if (!shape(r, rw, ["passed", "runs"])) return;
      val.int(r, rw, "passed");
      val.int(r, rw, "runs", { min: 1 });
      if (Number.isInteger(r.passed) && Number.isInteger(r.runs) && r.passed > r.runs) fail(rw, `passed (${r.passed}) is more than runs (${r.runs})`);
    };
    for (const k of ["brokeIt", "alreadyBroken", "unreliable"])
      val.array(l, w, k, (x, xw) => {
        if (!shape(x, xw, ["file", "test", "branch", "base", "fixTicket"])) return;
        val.relPath(x, xw, "file", IN_REPO);
        val.str(x, xw, "test");
        for (const side of ["branch", "base"]) if (Object.hasOwn(x, side)) runs(x[side], at(xw, side));
        val.str(x, xw, "fixTicket", { nullable: true });
      });
  });

  val.array(data, "", "decisions", (d, w) => {
    const keys = ["ts", "phase", "decision", "why", "principle", "evidence", "result"];
    if (!shape(d, w, keys)) return;
    for (const k of keys) val.str(d, w, k, { empty: k !== "decision" });
  });

  val.section(data, "", "review", (r, w) => {
    if (!shape(r, w, ["rounds", "fixed", "notes"])) return;
    val.int(r, w, "rounds");
    val.array(r, w, "fixed", (f, fw) => {
      if (!shape(f, fw, ["severity", "summary"], ["principle"])) return;
      val.oneOf(f, fw, "severity", SEVERITIES);
      val.str(f, fw, "summary");
      val.str(f, fw, "principle");
    });
    val.array(r, w, "notes", (n, nw) => {
      if (typeof n !== "string" || !n.trim()) fail(nw, `must be a non-empty string, not ${show(n)}`);
    });
  });

  val.array(data, "", "risk", (r, w) => {
    if (!shape(r, w, ["risk", "confidence", "evidence"])) return;
    val.str(r, w, "risk");
    val.int(r, w, "confidence", { min: 1, max: 5 });
    val.str(r, w, "evidence", { empty: true });
  });

  val.section(data, "", "howItWorks", (h, w) => {
    if (!shape(h, w, ["title", "steps"])) return;
    val.str(h, w, "title");
    val.array(h, w, "steps", (s, sw) => {
      if (!shape(s, sw, ["caption", "image", "text"])) return;
      val.str(s, sw, "caption");
      val.relPath(s, sw, "image", IN_FOLDER, { nullable: true });
      val.str(s, sw, "text", { empty: true });
    }, { min: 1 });
  });

  if (Object.hasOwn(data, "followUps"))
    val.array(data, "", "followUps", (f, w) => {
      if (!shape(f, w, ["title", "kind", "status", "key", "url"])) return;
      val.str(f, w, "title");
      val.oneOf(f, w, "kind", FOLLOW_UP_KINDS);
      val.oneOf(f, w, "status", FOLLOW_UP_STATUSES);
      val.str(f, w, "key", { nullable: true });
      val.url(f, w, "url");
    });

  return errors;
}

// Whether re-verifying `item` needs the verifier: it has a by-hand entry, or
// nothing the orchestrator can re-run. Owner items never do (they need the
// owner, not the verifier).
export function needsVerifier(item) {
  if (item?.kind === "owner" || String(item?.status).startsWith("OWNER")) return false;
  const entries = Array.isArray(item?.evidence) ? item.evidence : [];
  return entries.some((e) => e?.type === "manual") || !entries.some((e) => REPLAYABLE.includes(e?.type));
}

const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : String(sha));

// What keeps `data` from being enough to open or update a PR at commit
// `head`, in plain words; [] when it is. Lists every shortfall.
export function prReadiness(data, head) {
  const errors = validateEvidence(data);
  if (errors.length) return [`the evidence file isn't valid (${errors.length} problem${errors.length === 1 ? "" : "s"}): ${errors.join("; ")}`];
  const missing = [];
  if (data.commit !== head) missing.push(`the evidence covers commit ${short(data.commit)}, not ${short(head)}: re-verify`);
  for (const item of data.checklist) {
    const name = `${item.id} (${item.text})`;
    if (item.status === "PASS" && item.checkedAt !== head) missing.push(`${name} was checked at ${short(item.checkedAt)}, not ${short(head)}`);
    else if (item.status === "FAIL") missing.push(`${name} is FAIL`);
    else if (item.status === "OWNER CHECK" && item.owner?.deferred !== true)
      missing.push(`${name} needs the owner's check (or the owner's word that it can wait)`);
  }
  const cc = data.changedCases;
  if (!cc) missing.push("the changed-cases check hasn't run");
  else {
    if (cc.commit !== head) missing.push(`the changed-cases check ran at ${short(cc.commit)}, not ${short(head)}`);
    for (const f of cc.flagged)
      if (!f.reason || !f.reason.trim()) missing.push(`the change to ${f.file}${f.test ? ` ("${f.test}")` : ""} (${f.change}) has no reason`);
  }
  const t = data.testsFailBefore;
  if (t && t.commit !== head) missing.push(`the tests-fail-before check ran on the tests at ${short(t.commit)}, not ${short(head)}`);
  const lib = data.library;
  if (!lib) missing.push("the acceptance library hasn't run");
  else
    for (const c of lib.brokeIt)
      missing.push(`this ticket broke "${c.test}" (${c.file}): it passes on ${data.base} and fails on the branch`);
  return missing;
}

// Reads and checks an evidence file: { data, errors }. A file that can't be
// read or parsed is one error.
export function readEvidence(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { data: null, errors: [`can't read ${file}: ${e.code ?? e.message}`] };
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    return { data: null, errors: [`${file} isn't JSON: ${e.message}`] };
  }
  return { data, errors: validateEvidence(data) };
}
