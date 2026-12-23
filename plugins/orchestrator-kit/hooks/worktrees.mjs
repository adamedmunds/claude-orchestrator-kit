// Shared git helpers for the hooks and scripts/worktree.mjs: where the main
// checkout is, which worktrees exist, and path comparisons that behave like
// the file system. Ticket work runs in worktrees under `worktreesDir`
// (orchestrator-kit.json, default .claude/worktrees/); the main checkout stays on
// a protected branch.
//
// The guards built on these fail closed: git's answer is a value, "not a
// checkout" (null), or unknown (a thrown GitUnknown), and unknown is a deny.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// spawnSync, tried again when the process didn't start at all (no pid). That
// happens now and then on a busy Windows machine, and without the retry a
// hook would read the missing output as "not a checkout" or "verify failed".
// A process that ran (whatever its exit) is returned as is, never run again.
export function spawnRetry(cmd, args, opts, tries = 4) {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(cmd, args, opts);
    if (!r.error || r.pid || attempt >= tries) return r;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * attempt);
  }
}

// Thrown when git's answer is unknown: it didn't start, died, or failed with
// anything other than "not a git repository". The guards must block on this,
// never read it as "not a checkout".
export class GitUnknown extends Error {
  constructor(dir, reason) {
    super(`git didn't run in ${dir} (${reason})`);
    this.dir = dir;
    this.reason = reason;
  }
}

// Why a git run gave no answer, in a few words: the exit and git's first
// "fatal:" line (or its first line, if none says fatal).
function why(r) {
  if (r.error) return r.error.code ? `${r.error.code}: ${r.error.message}` : r.error.message;
  if (r.signal) return `killed by ${r.signal}`;
  if (r.status === null) return "no exit status";
  const code = r.status > 0xffff ? `0x${r.status.toString(16).toUpperCase()}` : r.status;
  const lines = String(r.stderr ?? "")
    .trim()
    .split(/\r?\n/);
  const err = lines.find((l) => /^fatal:/i.test(l)) ?? lines[0];
  return `exit ${code}${err ? `: ${err.slice(0, 200)}` : ""}`;
}

// git's answer in `cwd`, one of three outcomes:
//   - its output (trimmed), when it exited 0;
//   - null, "not a checkout": the folder doesn't exist (checked first, so no
//     retry pauses), or git ran and said "not a git repository";
//   - a thrown GitUnknown for anything else. That includes every other exit
//     128: 128 is git's code for any fatal error (a bad line in .git/config,
//     a config file being rewritten, out of memory), not only "not a repo".
// git runs with LC_ALL/LANGUAGE=C so that message is never translated.
export function git(args, cwd) {
  if (cwd && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return null;
  const r = spawnRetry("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
  });
  if (r.status === 0 && !r.error) return r.stdout.trim();
  if (r.status === 128 && !r.error && /not a git repository/i.test(String(r.stderr ?? "")))
    return null;
  throw new GitUnknown(path.resolve(cwd ?? process.cwd()), why(r));
}

// For git commands that answer yes/no by their exit (rev-parse --verify
// --quiet, merge-base --is-ancestor): { ok, out }, ok being exit 0 and out
// its output (trimmed). Exit 1 is a plain "no". Anything else (git didn't
// start, died, exited 128 or more, or `cwd` isn't a folder) throws
// GitUnknown: the guards never read that as a "no".
export function gitYesNo(args, cwd) {
  if (cwd && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new GitUnknown(path.resolve(cwd), "the folder doesn't exist");
  const r = spawnRetry("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
  });
  if (!r.error && (r.status === 0 || r.status === 1)) return { ok: r.status === 0, out: r.stdout.trim() };
  throw new GitUnknown(path.resolve(cwd ?? process.cwd()), why(r));
}

// Absolute path of the main checkout, from any folder inside the repo or one
// of its worktrees. Null outside a git repo; throws GitUnknown if git can't tell.
export function mainRoot(from) {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], from);
  return common ? path.dirname(path.resolve(common)) : null;
}

// Whether `dir` is in a git repo, and not the one whose main checkout is
// `main`. False for a folder that doesn't exist or isn't in a repo; throws
// GitUnknown if git can't tell.
export function inOtherRepo(dir, main) {
  const its = mainRoot(dir);
  return its !== null && !samePath(realPath(its), realPath(main));
}

// Every checkout of the repo (main checkout first), as resolved absolute paths.
// Empty outside a git repo; throws GitUnknown if git can't tell.
export function worktrees(from) {
  const out = git(["worktree", "list", "--porcelain"], from);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => path.resolve(l.slice("worktree ".length)));
}

// The branch checked out in `dir` ("" when detached), or null if `dir` isn't
// a checkout (or doesn't exist); throws GitUnknown if git can't tell.
export const branchOf = (dir) => git(["branch", "--show-current"], dir);

// Git Bash writes Windows paths as /c/Users/...; Node needs C:/Users/...
export function fromBashPath(p) {
  const m = process.platform === "win32" && /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${m[2] ?? "/"}` : p;
}

// Case-insensitive on Windows, like the file system.
export const samePath = (a, b) =>
  process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

// True when `target` is strictly inside `dir` (not `dir` itself).
export function inside(dir, target) {
  if (!dir) return false;
  const r = path.relative(path.resolve(dir), path.resolve(target));
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); // isAbsolute: another drive
}

// --- where a tool's file path really points (the guards) --------------------

// A path as a tool gave it, made comparable: on Windows the \\?\ and \\.\
// prefixes are dropped (\\?\C:\x -> C:\x, \\?\UNC\host\share -> \\host\share).
// Null when what's left isn't a drive or UNC path (a device or volume path
// like \\.\pipe\x or \\?\Volume{...}\x), which can't be placed in a folder.
export function plainPath(p) {
  if (process.platform !== "win32") return p;
  const m = /^[\\/]{2}[?.][\\/]([\s\S]*)$/.exec(p);
  if (!m) return p;
  if (/^UNC[\\/]/i.test(m[1])) return `\\\\${m[1].slice(4)}`;
  if (/^[a-zA-Z]:([\\/]|$)/.test(m[1])) return m[1];
  return null;
}

// `p` with links resolved: the real path of its deepest folder that exists,
// plus the rest as given. A junction or symlink on the way (or a different
// spelling of the same folder: case, 8.3 names, trailing dots) comes out as
// the folder it really is.
export function realPath(p) {
  let head = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...rest);
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.resolve(p);
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

// Whether `abs` (a real path) is evidence: <runs>/<run>/evidence/<file...>,
// where `runs` is <main checkout>/<notesDir>/runs. Case-insensitive on Windows.
export function isEvidence(main, notesDir, abs) {
  const runs = realPath(path.join(main, notesDir, "runs"));
  if (!inside(runs, abs)) return false;
  const parts = path.relative(runs, abs).split(path.sep);
  const evidence = process.platform === "win32" ? parts[1]?.toLowerCase() : parts[1];
  return parts.length >= 3 && evidence === "evidence";
}
