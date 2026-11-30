// What an agent changed during its run, checked by its stop gate instead of
// by parsing its Bash and PowerShell commands (which can write anything):
//   - the verifier may change nothing but acceptance/ in its ticket worktree,
//     and nothing at all in the main checkout;
//   - the implementer may change neither acceptance/ (in its folder or the
//     main checkout) nor its ticket's evidence.
// Other tickets' worktrees aren't judged: their own agents may be at work.
//
// "Since the start": agent-start.mjs (a SubagentStart hook) records, per
// agent_id, every checkout's HEAD and its uncommitted files (with a hash of
// each), and the evidence files (size and time). At the stop, a path counts
// as changed when the commits since that HEAD touch it (the trees compared,
// so a change made and undone is no change), or when its uncommitted state
// differs from the start: newly dirty, dirty in a different way, or put back
// (a `git checkout -- .` that throws away someone's work is a change too).
// A path that already had uncommitted changes at the start is reported as
// such, since the change may not be the agent's. After a clean stop the
// records move on (see settle), so a resumed run (SendMessage) is judged on
// its own changes.
//
// With no record (SubagentStart didn't run, or its hook failed), the
// uncommitted files are all the gates can see, and they can't tell whose
// they are: the gates let the agent stop and say so loudly (stop-gate.mjs's
// warnLoudly) instead of judging.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { GitUnknown, mainRoot, samePath, spawnRetry, worktrees } from "./worktrees.mjs";

// The record for one agent, in the temp folder, keyed by the project (as the
// stop gate's own state files are) and the agent_id.
export function startFile(root, agentId) {
  const slug = path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
  const id = String(agentId).replace(/[^\w-]/g, "");
  return path.join(os.tmpdir(), `orch-kit-start-${slug}-${id}.json`);
}

// git in `dir`: its output, or null when `okCodes` lists its exit; anything
// else throws GitUnknown. Paths are NUL-separated where asked (-z), so no
// quoting gets in the way.
function run(dir, args, okCodes = []) {
  const r = spawnRetry("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" } });
  if (r.status === 0 && !r.error) return r.stdout;
  if (!r.error && okCodes.includes(r.status)) return null;
  throw new GitUnknown(dir, r.error ? r.error.message : `exit ${r.status}: ${String(r.stderr ?? "").trim().split(/\r?\n/)[0]}`);
}

const hashOf = (file) => {
  try {
    const st = fs.lstatSync(file);
    if (st.isDirectory()) return "dir";
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    return crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return "deleted";
    throw e;
  }
};

// One checkout's state: { head, dirty: { "rel/path": hash | "deleted" } }.
// head is null before the first commit.
export function checkoutState(dir) {
  const head = run(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [1])?.trim() || null;
  const out = run(dir, ["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  const tokens = out.split("\0").filter(Boolean);
  const dirty = {};
  // With --untracked-files=all, a folder shows only when it's another repo
  // nested here. A registered worktree of this repo (a ticket worktree in the
  // main checkout, where worktreesDir isn't ignored) isn't this checkout's
  // files; any other nested repo (`git init src/hide`) is a change like any.
  let linked = null;
  const isWorktree = (abs) => (linked ??= worktrees(dir)).some((w) => samePath(w, abs));
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i].slice(0, 2);
    const rel = tokens[i].slice(3);
    if (code === "??" && rel.endsWith("/") && isWorktree(path.join(dir, rel))) continue;
    dirty[rel] = hashOf(path.join(dir, rel));
    if (code[0] === "R" || code[0] === "C") {
      const from = tokens[++i];
      if (from) dirty[from] = hashOf(path.join(dir, from));
    }
  }
  return { head, dirty };
}

// The paths changed in `dir` since `start` (a checkoutState), or, with no
// start, every uncommitted path. { paths: [...], head }.
export function changedSince(dir, start) {
  const now = checkoutState(dir);
  const paths = new Set();
  if (start) {
    if (start.head !== now.head) {
      const list = (args) => run(dir, args).split("\0").filter(Boolean);
      const names = start.head && now.head
        ? list(["diff", "--name-only", "-z", "--no-renames", start.head, now.head])
        : list(["ls-tree", "-r", "--name-only", "-z", now.head ?? start.head]);
      for (const p of names) paths.add(p);
    }
    for (const p of new Set([...Object.keys(start.dirty), ...Object.keys(now.dirty)]))
      if ((start.dirty[p] ?? "clean") !== (now.dirty[p] ?? "clean")) paths.add(p);
  } else for (const p of Object.keys(now.dirty)) paths.add(p);
  return { paths: [...paths].sort(), head: now.head };
}

// The evidence files: { "<run>/evidence/<file...>": "size:mtime" }.
export function evidenceState(main, notesDir) {
  const runs = path.join(main, notesDir, "runs");
  const out = {};
  const walk = (abs, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return;
      throw e;
    }
    for (const e of entries) {
      const a = path.join(abs, e.name);
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(a, r);
      else {
        const st = fs.lstatSync(a);
        out[r] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  let runDirs = [];
  try {
    runDirs = fs.readdirSync(runs, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch (e) {
    if (!(e.code === "ENOENT" || e.code === "ENOTDIR")) throw e;
  }
  for (const d of runDirs)
    for (const e of fs.readdirSync(path.join(runs, d.name), { withFileTypes: true }))
      if (e.isDirectory() && (process.platform === "win32" ? e.name.toLowerCase() : e.name) === "evidence")
        walk(path.join(runs, d.name, e.name), `${d.name}/${e.name}`);
  return out;
}

// The record of the repo as it is now, for agent `agentId`, written to its
// start file.
export function recordStart(root, agentId) {
  const main = mainRoot(root);
  if (!main) throw new GitUnknown(root, "not a checkout");
  const config = loadConfig(main);
  const all = worktrees(main);
  if (!all.length) throw new GitUnknown(main, "git listed no checkouts");
  const record = {
    startedAt: new Date().toISOString(),
    checkouts: all.map((dir) => ({ dir, ...checkoutState(dir) })),
    evidence: config ? evidenceState(main, config.notesDir) : null,
  };
  const file = startFile(root, agentId);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
  fs.renameSync(`${file}.tmp`, file);
  return record;
}

// The record for agent `agentId`, or null when there's none (or it can't be read).
export function startOf(root, agentId) {
  if (!agentId) return null;
  try {
    return JSON.parse(fs.readFileSync(startFile(root, agentId), "utf8"));
  } catch {
    return null;
  }
}

// What the agent changed that it mustn't, checked in each of `checks`
// ([{ dir, allowed(path) }]; the gates pass the agent's own folder and the
// main checkout), and, with `evidenceRuns(runName)`, in those runs' evidence:
//   { recorded,                  // a start record was found
//     findings: [{ dir, path, before }],
//       // before: "clean" (the agent changed it from a clean state),
//       //         "dirty" (it had uncommitted changes at the start: maybe not the agent's),
//       //         "unknown" (no record for that checkout: can't tell)
//     evidence: [files changed],
//     heads: { dir: HEAD at the start, or null } }
//
// A check with `uncommittedOnly` (the main checkout, when it isn't the agent's
// own folder) judges only uncommitted files: agents can't commit there (the
// command guard blocks commits on a protected branch), but the orchestrator
// pulls merged PRs into it while agents work, and those commits aren't theirs.
export function judge({ root, agentId, main, notesDir, checks, evidenceRuns }) {
  const record = startOf(root, agentId);
  const findings = [];
  const heads = {};
  for (const { dir, allowed, uncommittedOnly } of checks) {
    let start = record?.checkouts?.find((c) => samePath(c.dir, dir));
    if (start && uncommittedOnly) start = { ...start, head: checkoutState(dir).head };
    heads[dir] = start?.head ?? null;
    for (const p of changedSince(dir, start).paths)
      if (!allowed(p)) findings.push({ dir, path: p, before: !start ? "unknown" : Object.hasOwn(start.dirty, p) ? "dirty" : "clean" });
  }
  const evidence = [];
  if (evidenceRuns && record?.evidence) {
    const now = evidenceState(main, notesDir);
    for (const k of new Set([...Object.keys(record.evidence), ...Object.keys(now)]))
      if (record.evidence[k] !== now[k] && evidenceRuns(k.split("/")[0])) evidence.push(k);
  }
  return { recorded: !!record, findings, evidence: evidence.sort(), heads };
}

// After a clean stop: the agent's record moves to now (so a resumed run is
// judged on its own changes), and every other agent's record moves to now for
// `dir`, the folder the agent was judged clean in. One ticket's agents run one
// after another, so what a clean verifier committed in the ticket's worktree
// isn't charged to its implementer's next (resumed) run, nor the
// implementer's fixes to the verifier's.
export function settle(root, agentId, dir) {
  if (agentId) recordStart(root, agentId);
  const now = checkoutState(dir);
  const prefix = path.basename(startFile(root, "x")).replace(/x\.json$/, "");
  const own = path.basename(startFile(root, agentId ?? ""));
  for (const f of fs.readdirSync(os.tmpdir())) {
    if (!f.startsWith(prefix) || !f.endsWith(".json") || f === own) continue;
    const file = path.join(os.tmpdir(), f);
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      const entry = rec.checkouts?.find((c) => samePath(c.dir, dir));
      if (!entry) continue;
      Object.assign(entry, now);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, file);
    } catch {}
  }
}

// Removes start records older than `maxAgeMs` (default a day), from any project.
export function pruneStarts(maxAgeMs = 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  for (const f of fs.readdirSync(os.tmpdir())) {
    if (!/^orch-kit-start-.*\.json$/.test(f)) continue;
    try {
      const file = path.join(os.tmpdir(), f);
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {}
  }
}

// Whether a repo-relative path (as git prints it) is in acceptance/ (not
// acceptance-old/, not a file named acceptance.config.js). Case-insensitive on
// Windows, like the file system.
export function inAcceptance(p) {
  const s = process.platform === "win32" ? p.toLowerCase() : p;
  return s.startsWith("acceptance/");
}
