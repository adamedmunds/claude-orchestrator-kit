// Shared helpers for the kit's setup scripts (machine-setup, kit-init,
// doctor): the Node check, reading and writing JSON settings files without
// losing what's in them, and a small line diff for dry runs.
import { spawnSync } from "node:child_process";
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

// The legacy template's .env read rules (template/.claude/settings.json),
// re-rooted with **/ so they apply in every project.
export const ENV_DENY_RULES = [
  "Read(**/.env)",
  "Read(**/.env.local)",
  "Read(**/.env.prod)",
  "Read(**/.env.production)",
  "Read(**/.env.development.local)",
  "Read(**/.env.production.local)",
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

// Claude Code's user settings file (CLAUDE_CONFIG_DIR moves the whole folder).
export function userSettingsFile() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(dir, "settings.json");
}

export const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// A JSON file, without throwing:
//   { exists: false }                       no file
//   { exists: true, data, text, indent }    a JSON object
//   { exists: true, error }                 unreadable, invalid JSON, or not an object
export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { exists: false };
    return { exists: true, error: `can't be read (${e.code ?? e.message})` };
  }
  const body = text.replace(/^﻿/, "");
  if (!body.trim()) return { exists: true, data: {}, text, indent: 2, empty: true };
  let data;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return { exists: true, error: `isn't valid JSON (${e.message})` };
  }
  if (!isObject(data)) return { exists: true, error: "isn't a JSON object" };
  return { exists: true, data, text, indent: indentOf(body) };
}

// The indent a JSON file uses (its first indented line), 2 if none.
function indentOf(text) {
  const m = /\n([ \t]+)\S/.exec(text);
  return m ? m[1] : 2;
}

export const toJson = (data, indent = 2) => `${JSON.stringify(data, null, indent)}\n`;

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
