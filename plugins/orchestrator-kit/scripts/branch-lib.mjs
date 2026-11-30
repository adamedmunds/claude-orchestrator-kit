// Shared by prove-tests and changed-cases: what a ticket branch changed
// against its base, from git alone (never from what an agent says), the
// commands' argument parsing, and writing their output.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export class GitError extends Error {}

// git with an argument array, never a shell string. Throws GitError on a
// failure unless `allowFail`.
export function git(args, cwd, { allowFail = false, encoding = "utf8" } = {}) {
  const r = spawnSync("git", args, { cwd, encoding, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new GitError(`couldn't run git: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) throw new GitError(`git ${args.join(" ")} failed in ${cwd}:\n${String(r.stderr ?? "").trim()}`);
  return r;
}
const out = (args, cwd) => git(args, cwd).stdout.trim();

// The worktree's repo root, its HEAD, and the merge base of `ref` and HEAD
// (the commit the branch's changes are measured from), all full SHAs.
export function branchPoint(worktree, ref) {
  if (!fs.existsSync(worktree)) throw new GitError(`${worktree} doesn't exist`);
  const root = path.resolve(out(["rev-parse", "--show-toplevel"], worktree));
  const head = out(["rev-parse", "--verify", "HEAD^{commit}"], root);
  const target = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root, { allowFail: true });
  if (target.status !== 0) throw new GitError(`"${ref}" isn't a commit or branch git knows in ${root}`);
  const mb = git(["merge-base", target.stdout.trim(), head], root, { allowFail: true });
  if (mb.status !== 0) throw new GitError(`${ref} and HEAD have no common ancestor in ${root}`);
  return { root, head, base: mb.stdout.trim() };
}

// Files that differ between two commits, as { status, path, oldPath }:
// status A (added), M (changed), D (deleted), R (renamed; oldPath is where
// it was), T (type changed). Paths are repo-relative with forward slashes.
export function changedFiles(root, from, to, { renames = false, paths = [] } = {}) {
  const args = ["-c", "core.quotepath=false", "diff", "--name-status", "-z", renames ? "-M" : "--no-renames", from, to];
  if (paths.length) args.push("--", ...paths);
  const parts = git(args, root).stdout.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    if (status[0] === "R" || status[0] === "C") files.push({ status: status[0], oldPath: parts[i++], path: parts[i++] });
    else files.push({ status: status[0], path: parts[i++], oldPath: null });
  }
  return files;
}

// A file's content at a commit (utf8), or null when it isn't there.
export function fileAt(root, commit, file) {
  const r = git(["show", `${commit}:${file}`], root, { allowFail: true });
  return r.status === 0 ? r.stdout : null;
}

// Writes `text` to `file` atomically: a temp file next to it, then a rename,
// so a reader never sees half of it.
export function writeAtomic(file, text) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// --name value / --name=value options; flags listed in `flags` take no
// value. Returns { opts, rest } or { error }.
export function parseArgs(argv, names, flags = []) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq !== -1 ? a.slice(0, eq) : a;
    if (flags.includes(name)) {
      opts[name.slice(2)] = true;
      continue;
    }
    if (!names.includes(name)) {
      if (a.startsWith("-")) return { error: `Unknown option ${name}.` };
      rest.push(a);
      continue;
    }
    const key = name.slice(2);
    if (Object.hasOwn(opts, key)) return { error: `${name} is given twice.` };
    if (eq !== -1 && a.startsWith("--")) opts[key] = a.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else return { error: `${name} needs a value.` };
    if (opts[key] === "") return { error: `${name} needs a value.` };
  }
  return { opts, rest };
}

// Prints `section` as JSON on stdout, or writes it to `file`.
export function emit(section, file) {
  const text = `${JSON.stringify(section, null, 2)}\n`;
  if (file) writeAtomic(file, text);
  else process.stdout.write(text);
}
