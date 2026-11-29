// Shared by the kit-init and doctor tests: copies of the sample-app fixture
// in temp git repos, and running the plugin's setup scripts on them. The
// fixture itself is never changed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const plugin = path.join(kit, "plugins", "orchestrator-kit");
export const fixture = path.join(kit, "tests", "fixtures", "sample-app");
export const script = (name) => path.join(plugin, "scripts", name);

export function tempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// git in a test repo, with no hooks, signing or line-ending conversion from
// this machine's git config.
export function git(dir, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
export const commitAll = (dir, message = "commit") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
};

// A copy of the fixture at `dir`, in a new git repo on `branch` with the
// fixture committed (commit: false leaves it uncommitted, with no commits).
export function fixtureRepo(dir, { branch = "main", commit = true } = {}) {
  fs.cpSync(fixture, dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "core.autocrlf", "false");
  if (commit) commitAll(dir, "sample app");
  return dir;
}

// Runs a plugin script with node in `cwd`. Git never looks into the system
// temp folder or above it, so a temp folder that isn't a repo stays one.
// NODE_TEST_CONTEXT is dropped: inherited, it makes the sample app's own
// `node --test` report to this test run instead of failing with exit 1.
export function runScript(name, args, cwd, env = {}) {
  const { NODE_TEST_CONTEXT, ...rest } = process.env;
  const r = spawnSync(process.execPath, [script(name), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 300000,
    env: { ...rest, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(os.tmpdir()), ...env },
  });
  if (r.error) assert.fail(`couldn't run ${name}: ${r.error.message}`);
  return r;
}

// Every file under `dir` but .git, as { "rel/path": Buffer }.
export function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full).split(path.sep).join("/");
      if (rel === ".git") continue;
      if (e.isDirectory()) walk(full);
      else out[rel] = fs.readFileSync(full);
    }
  };
  walk(dir);
  return out;
}

// What changed between two snapshots.
export function changes(before, after) {
  const added = Object.keys(after).filter((f) => !(f in before)).sort();
  const removed = Object.keys(before).filter((f) => !(f in after)).sort();
  const changed = Object.keys(after).filter((f) => f in before && !before[f].equals(after[f])).sort();
  return { added, removed, changed };
}
