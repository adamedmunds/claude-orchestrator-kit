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

// A short fingerprint of a file's bytes ("none" when there's no file), so a
// write can check the file is still the one a dry run showed.
export function fileHash(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);
  } catch (e) {
    if (e.code === "ENOENT") return "none";
    throw e;
  }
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

// The one way the kit writes a file:
//   - it refuses to write through a symlink or junction: the file itself, or
//     any folder between it and `stopAt` (when given);
//   - with `backup`, an existing file is first copied to
//     <file>.bak-<timestamp>, whose path is returned;
//   - the new content goes to a temp file next to it, renamed into place, so
//     a crash never leaves a half-written file.
export function safeWrite(file, content, { backup = false, stopAt = null } = {}) {
  file = path.resolve(file);
  const link = findLink(file, stopAt);
  if (link) throw new LinkError(`Refusing to write ${file}: ${link} is a symlink or junction, and the kit never writes through one.`);
  let saved = null;
  if (backup && fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    saved = `${file}.bak-${stamp}`;
    for (let i = 2; fs.existsSync(saved); i++) saved = `${file}.bak-${stamp}-${i}`;
    fs.copyFileSync(file, saved);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return saved;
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

// The repo's default branch, as worktrees will see it: origin/HEAD when it's
// set, else the branch the main checkout is on (even before its first
// commit). { branch, source }, or { branch: null } when neither is known
// (a detached HEAD and no origin/HEAD).
export function defaultBranch(root) {
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const originHead = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  if (originHead) return { branch: originHead.replace(/^origin\//, ""), source: "origin/HEAD" };
  const current = git("symbolic-ref", "--quiet", "--short", "HEAD");
  if (current) return { branch: current, source: "the main checkout's branch" };
  return { branch: null, source: null };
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
