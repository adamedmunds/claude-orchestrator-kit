// Shared helpers for the kit's setup scripts (machine-setup, kit-init,
// doctor): the Node check, reading and writing JSON settings files without
// changing their formatting, safe file writes, and a small line diff for
// dry runs.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The hooks use features from Node 16.9 (Object.hasOwn, top-level await).
export const MIN_NODE = [16, 9];
export const MIN_NODE_TEXT = MIN_NODE.join(".");

// The orchestrator session's model, whose effort machine setup sets (an
// agent's `effort:` line doesn't apply to `claude --agent`).
export const FABLE_MODEL = "claude-fable-5-2";
export const FABLE_EFFORT = "high";

// .env files Claude's file tools may not read, in every project: the legacy
// template's rules (template/.claude/settings.json) re-rooted with **/, plus
// the other common real ones. Listed one by one rather than as .env*, so
// committed examples like .env.example stay readable.
export const ENV_DENY_RULES = [
  "Read(**/.env)",
  "Read(**/.env.local)",
  "Read(**/.env.prod)",
  "Read(**/.env.production)",
  "Read(**/.env.development.local)",
  "Read(**/.env.production.local)",
  "Read(**/.env.development)",
  "Read(**/.env.test)",
  "Read(**/.env.staging)",
  "Read(**/.env.*.local)",
];

// Whether a "x.y.z" (or "vx.y.z") version meets MIN_NODE.
export function nodeMeetsMinimum(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  if (!m) return false;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

// The Node the hooks will run: `node` on PATH, which may not be the one
// running this script.
export function nodeOnPath() {
  const r = spawnSync("node", ["--version"], { encoding: "utf8" });
  const version = r.status === 0 ? r.stdout.trim() : null;
  return { version, ok: !!version && nodeMeetsMinimum(version) };
}

// Claude Code's user folder and settings file (CLAUDE_CONFIG_DIR moves the
// whole folder).
export const userConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
export const userSettingsFile = () => path.join(userConfigDir(), "settings.json");

export const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

export const BOM = String.fromCharCode(0xfeff);
const BOM_RE = new RegExp(`^${BOM}`);

// A text file's raw form, so it can be written back the same way:
//   { exists: false }  or  { exists: true, text, body, bom, eol, finalNewline }
// (`body` is the text without its BOM), or { exists: true, error }.
export function readTextFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { exists: false };
    return { exists: true, error: `can't be read (${e.code ?? e.message})` };
  }
  const bom = text.startsWith(BOM);
  const body = bom ? text.slice(1) : text;
  return { exists: true, text, body, bom, eol: body.includes("\r\n") ? "\r\n" : "\n", finalNewline: /\n$/.test(body) };
}

// A JSON file, without throwing: readTextFile's fields plus
//   { data, indent }   a JSON object (an empty file reads as {})
//   { error }          unreadable, invalid JSON, or not an object
export function readJsonFile(file) {
  const t = readTextFile(file);
  if (!t.exists || t.error) return t;
  if (!t.body.trim()) return { ...t, data: {}, indent: 2, empty: true };
  let data;
  try {
    data = JSON.parse(t.body);
  } catch (e) {
    return { exists: true, error: `isn't valid JSON (${e.message})` };
  }
  if (!isObject(data)) return { exists: true, error: "isn't a JSON object" };
  return { ...t, data, indent: indentOf(t.body) };
}

// The indent a JSON file uses (its first indented line), 2 if none.
function indentOf(text) {
  const m = /\n([ \t]+)\S/.exec(text);
  return m ? m[1] : 2;
}

// `data` as JSON written the way `like` (a readJsonFile result) was: its
// indent, line endings, BOM and final newline. A new or empty file gets two
// spaces, LF and a final newline.
export function formatJson(data, like = {}) {
  const fresh = !like.exists || like.empty;
  const eol = fresh ? "\n" : like.eol;
  const json = JSON.stringify(data, null, fresh ? 2 : like.indent).replace(/\n/g, eol);
  return `${like.bom ? BOM : ""}${json}${fresh || like.finalNewline ? eol : ""}`;
}

// A short fingerprint of a file's bytes ("none" when there's no file) and of
// `extra` (the options a change was shown with), so a write can check it's
// making the change a dry run showed: same file, same options.
export function fileHash(file, extra = "") {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (!bytes && !extra) return "none";
  const h = crypto.createHash("sha256").update(bytes ?? "none");
  return h.update("\0").update(extra).digest("hex").slice(0, 16);
}

export class LinkError extends Error {}

// The first symlink or junction among `file` and the folders between it and
// `stopAt` (exclusive), or null.
export function findLink(file, stopAt = null) {
  file = path.resolve(file);
  const checks = [file];
  if (stopAt)
    for (let d = path.dirname(file); d.length > path.resolve(stopAt).length && d !== path.dirname(d); d = path.dirname(d))
      checks.push(d);
  for (const p of checks) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return p;
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
  }
  return null;
}

export class WriteError extends Error {}

// File system calls safeWrite makes that can fail on a busy machine; tests
// replace them to simulate a failure.
export const io = {
  rename: (from, to) => fs.renameSync(from, to),
  pause: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

// The one way the kit writes a file:
//   - it refuses to write through a symlink or junction: the file itself, or
//     any folder between it and `stopAt` (when given);
//   - an existing file is first copied to `backupTo` (a path) when given,
//     else, with `backup`, to <file>.bak-<timestamp> next to it; the copy's
//     path is returned;
//   - the new content goes to a temp file next to it, renamed into place, so
//     a crash never leaves a half-written file. A rename that fails (the
//     file is open in another program, say) is tried again a few times; if
//     it still fails, the temp file and the backup are removed, the file is
//     left as it was, and a WriteError says so.
export function safeWrite(file, content, { backup = false, backupTo = null, stopAt = null } = {}) {
  file = path.resolve(file);
  const link = findLink(file, stopAt);
  if (link) throw new LinkError(`Refusing to write ${file}: ${link} is a symlink or junction, and the kit never writes through one.`);
  let saved = null;
  if ((backupTo || backup) && fs.existsSync(file)) {
    if (backupTo) {
      saved = path.resolve(backupTo);
      fs.mkdirSync(path.dirname(saved), { recursive: true });
    } else {
      saved = `${file}.bak-${timestamp()}`;
      for (let i = 2; fs.existsSync(saved); i++) saved = `${file}.bak-${timestamp()}-${i}`;
    }
    fs.copyFileSync(file, saved);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const undo = () => {
    fs.rmSync(tmp, { force: true });
    if (saved) fs.rmSync(saved, { force: true });
  };
  try {
    fs.writeFileSync(tmp, content);
  } catch (e) {
    undo();
    throw new WriteError(`Couldn't write ${file} (${e.code ?? e.message}); it was left as it was.`);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      io.rename(tmp, file);
      return saved;
    } catch (e) {
      if (attempt < 5 && ["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        io.pause(100 * attempt);
        continue;
      }
      undo();
      throw new WriteError(`Couldn't replace ${file} (it's open in another program?): ${e.code ?? e.message}. It was left as it was.`);
    }
  }
}

// A local timestamp for backup names: 20261129-213015.
export function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// A line diff of two texts, for showing a change before making it: changed
// lines with `-`/`+`, `context` unchanged lines around each change, and `...`
// for the unchanged lines left out.
export function lineDiff(before, after, context = 2) {
  const a = before === "" ? [] : before.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  // Longest common subsequence table, from the end.
  const lcs = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push([" ", a[i]]);
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) ops.push(["-", a[i++]]);
    else ops.push(["+", b[j++]]);
  }
  const keep = ops.map((op, k) => op[0] !== " " || ops.slice(Math.max(0, k - context), k + context + 1).some((o) => o[0] !== " "));
  const lines = [];
  let gap = false;
  ops.forEach((op, k) => {
    if (!keep[k]) {
      gap = true;
      return;
    }
    if (gap) lines.push("  ...");
    gap = false;
    lines.push(`${op[0]} ${op[1]}`);
  });
  if (gap && lines.length) lines.push("  ...");
  return lines.join("\n");
}

// The repo's default branch, as worktrees will see it. In this order:
//   1. origin/HEAD;
//   2. origin's HEAD asked over the network (git ls-remote --symref, a few
//      seconds at most; skipped when offline or there's no origin);
//   3. an existing main, then master (here or on origin);
//   4. the branch the main checkout is on, which is only a guess: it could
//      be a feature branch.
// { branch, source, guessed, warning }; branch is null when nothing is known.
// warning is set for a guess, and for a name that isn't a usual default.
const USUAL_DEFAULTS = ["main", "master", "develop", "trunk"];
export function defaultBranch(root) {
  const git = (args, opts = {}) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", ...opts });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const found = (branch, source, guessed = false) => {
    let warning = null;
    if (guessed)
      warning = `Couldn't find the default branch (no origin/HEAD, no main or master), so it guessed the current branch, ${branch}. If that's not the branch tickets build on, set protectedBranches in .claude/orchestrator-kit.json by hand.`;
    else if (!USUAL_DEFAULTS.includes(branch))
      warning = `The default branch is ${branch} (from ${source}), which isn't one of ${USUAL_DEFAULTS.join(", ")}. Check protectedBranches in .claude/orchestrator-kit.json.`;
    return { branch, source, guessed, warning };
  };
  const originHead = git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead) return found(originHead.replace(/^origin\//, ""), "origin/HEAD");
  if (git(["remote", "get-url", "origin"]) !== null) {
    const remote = git(["-c", "credential.helper=", "ls-remote", "--symref", "origin", "HEAD"], {
      timeout: 5000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" },
    });
    const m = remote && /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(remote);
    if (m) return found(m[1], "origin's HEAD (git ls-remote)");
  }
  for (const b of ["main", "master"]) if (branchExists(root, b)) return found(b, `an existing ${b} branch`);
  const current = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (current) return found(current, "the current branch", true);
  return { branch: null, source: null, guessed: true, warning: "Couldn't tell the default branch (detached HEAD, no origin/HEAD, no main or master). Set protectedBranches in .claude/orchestrator-kit.json by hand." };
}

// Whether a branch exists here or on origin.
export function branchExists(root, branch) {
  return ["refs/heads/", "refs/remotes/origin/"].some(
    (p) => spawnSync("git", ["rev-parse", "--verify", "--quiet", `${p}${branch}`], { cwd: root }).status === 0,
  );
}

// The kit's agent names, and the name an agent file gives (its `name:`
// frontmatter, or its file name without one).
export const KIT_AGENTS = ["orchestrator", "implementer", "reviewer", "verifier"];
export function agentName(file) {
  try {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, "utf8").replace(BOM_RE, ""));
    const name = m && /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(m[1]);
    if (name) return name[1];
  } catch {}
  return path.basename(file, ".md");
}
// Agent files in `dir` (top level) that use one of the kit's agent names.
export function kitNamedAgents(dir) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md"));
  } catch {}
  return files.map((f) => path.join(dir, f)).filter((f) => KIT_AGENTS.includes(agentName(f)));
}
