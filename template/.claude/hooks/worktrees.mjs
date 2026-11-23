// Shared git helpers for the hooks and scripts/worktree.mjs: where the main
// checkout is, which worktrees exist, and path comparisons that behave like
// the file system. Ticket work runs in worktrees under `worktreesDir`
// (guard-config.json, default .claude/worktrees/); the main checkout stays on
// a protected branch.
import { spawnSync } from "node:child_process";
import path from "node:path";

const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

// Absolute path of the main checkout, from any folder inside the repo or one
// of its worktrees. Null outside a git repo.
export function mainRoot(from) {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], from);
  return common ? path.dirname(path.resolve(common)) : null;
}

// Every checkout of the repo (main checkout first), as resolved absolute paths.
export function worktrees(from) {
  const out = git(["worktree", "list", "--porcelain"], from);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => path.resolve(l.slice("worktree ".length)));
}

// The branch checked out in `dir` ("" when detached), or null if `dir` isn't
// a checkout (or doesn't exist).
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
