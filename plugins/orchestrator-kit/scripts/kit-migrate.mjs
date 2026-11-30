#!/usr/bin/env node
// Moves a repo from the old per-repo kit (copied in by install.mjs) to the
// plugin, run inside the repo's main checkout:
//
//   orchestrator-kit-migrate [--mode just-me|whole-repo] [--proof-pages local|publish] [--branch <name>]
//       Checks, lists the old copy's local changes, and shows every change
//       the migration would make, with a plan id. Writes nothing.
//   orchestrator-kit-migrate --apply --expect <plan id> [the same options]
//       Makes exactly the changes the check showed, on a new branch (default
//       kit-migrate): refuses if anything differs from what the plan id
//       covers (the repo's files, its open PRs, the options).
//   orchestrator-kit-migrate claude-md [--apply --expect <id>]
//       Shows the exact removal of the old workflow section from CLAUDE.md,
//       or makes it. Only after --apply, so its facts are carried over first.
//   orchestrator-kit-migrate commit
//       Commits the migration as one commit on its branch (again: amends it).
//
// The check stops (exit 1, no plan id) when: it isn't the main checkout; no
// old kit is there; .claude/orchestrator-kit.json already exists; tracked
// files have uncommitted changes; a ticket worktree exists; gh can't list
// the open PRs; the branch exists or would be a gated ticket branch; a file
// it reads can't be read; a symlink or junction is on the way; or
// .claude/hooks/ holds a guard-like file that isn't the kit's.
//
// What --apply does, in order:
//   1. creates the branch from HEAD and switches to it;
//   2. writes .claude/orchestrator-kit.json: guard-config.json's keys and
//      values, plus conflictingPlugins, acceptance, proofPages, and the open
//      PRs as legacyPrs;
//   3. edits .claude/settings.json (and settings.local.json): removes the old
//      hook wiring and the Fable modelSettings (now the plugin and machine
//      setup); in just-for-me mode, moves the conflicting plugins' switch to
//      settings.local.json (through kit-init). Kept: the .env deny rules and
//      everything else;
//   4. removes the old copies: the 4 agents, .claude/hooks/ (the kit's files
//      and guard-config.json), scripts/worktree.mjs and the wt npm script.
//      Kept: scripts/verify.mjs and its npm scripts, the notes folder;
//   5. runs kit-init (scripts/kit-init.mjs) for what's new: the project
//      file, the verification guide template, acceptance/, npm scripts,
//      ignore lines, conflicting plugins;
//   6. carries the old CLAUDE.md section's facts into the project file, and
//      into the guide as drafts for /kit-verify-guide to prove.
// A file it changes or removes that git can't restore is backed up first
// (<git dir>/orchestrator-kit-backups/<timestamp>/). It never edits CLAUDE.md,
// except through `claude-md --apply` on the owner's yes.
//
// For tests, ORCH_KIT_GH_SCRIPT names a Node script run in place of gh.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, DEFAULTS, loadConfig } from "../hooks/config.mjs";
import { PatternError, ticketRun } from "../hooks/pr-gate.mjs";
import { inside } from "../hooks/worktrees.mjs";
import { CONFIG_REL, GUIDE_REL, guideTargetProblems, oldKitFiles, PROJECT_REL } from "./kit-init.mjs";
import { findLink, formatJson, isObject, kitNamedAgents, lineDiff, LinkError, readJsonFile, readTextFile, safeWrite, timestamp, WriteError } from "./kit-lib.mjs";
import { latestText, legacyKit, legacyPaths, normalize, textHash, versionName, versionsOf } from "./legacy-kit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, "..");

const OLD_CONFIG = ".claude/hooks/guard-config.json";
const SETTINGS = ".claude/settings.json";
const LOCAL_SETTINGS = ".claude/settings.local.json";
const SIDE_SETTINGS = ".claude/settings.orchestrator.json"; // install.mjs's copy when settings.json existed
const WORKFLOW = "CLAUDE.workflow.md";
const CLAUDE_FILES = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
const STATE = "orchestrator-kit-migrate.json"; // in the git folder
const DEFAULT_BRANCH = "kit-migrate";

const USAGE = `Usage: orchestrator-kit-migrate [--mode just-me|whole-repo] [--proof-pages local|publish] [--branch <name>]
       orchestrator-kit-migrate --apply --expect <plan id> [the same options]
       orchestrator-kit-migrate claude-md [--apply --expect <id>]
       orchestrator-kit-migrate commit`;

// --- small helpers ---------------------------------------------------------------

function git(args, cwd, opts = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return r.status === 0 ? r.stdout.replace(/\s+$/, "") : null;
}
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
const abs = (root, rel) => path.join(root, ...rel.split("/"));
const exists = (root, rel) => fs.existsSync(abs(root, rel));
const indent = (text, by = "      ") => text.split("\n").map((l) => (l ? by + l : l)).join("\n");
const firstLine = (s) => String(s ?? "").trim().split(/\r?\n/)[0] ?? "";
// Lines added and removed in a lineDiff.
const diffCounts = (d) => {
  const lines = d.split("\n");
  return { added: lines.filter((l) => l.startsWith("+ ")).map((l) => l.slice(2)), removed: lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2)) };
};

// The kit's own hook scripts (as named in the old kit), and a settings
// command that runs one of them from the repo's .claude/hooks/.
const KIT_HOOKS = [...new Set(legacyPaths().filter((p) => /^\.claude\/hooks\/[^/]+\.mjs$/.test(p)).map((p) => path.posix.basename(p)))];
const OLD_WIRING = new RegExp(`\\.claude[\\\\/]+hooks[\\\\/]+(${KIT_HOOKS.map((h) => h.replace(/[.]/g, "\\.")).join("|")})`);

// Where a kit file of the repo lives in the plugin now (to compare a local
// change with), or null.
function pluginCounterpart(rel) {
  let m = /^\.claude\/hooks\/([^/]+\.mjs)$/.exec(rel);
  if (m) return `hooks/${m[1]}`;
  m = /^\.claude\/agents\/([^/]+\.md)$/.exec(rel);
  if (m) return `agents/${m[1]}`;
  if (rel === "scripts/worktree.mjs") return "scripts/worktree.mjs";
  if (rel === "scripts/verify.mjs") return "templates/verify.mjs";
  return null;
}

// --- the repo --------------------------------------------------------------------

// { root, gitDir, commonDir } for the main checkout `cwd` is in, or { error }.
function repoAt(cwd) {
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  if (!top) return { error: "Not inside a git repo. Run orchestrator-kit-migrate from inside the repo to migrate." };
  const root = path.resolve(top);
  const gitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], root);
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  if (!gitDir || !commonDir) return { error: `git didn't answer in ${root}.` };
  if (path.resolve(gitDir) !== path.resolve(commonDir))
    return { error: `${root} is a linked worktree. Run orchestrator-kit-migrate in the repo's main checkout (${path.dirname(path.resolve(commonDir))}).` };
  return { root, gitDir: path.resolve(gitDir), commonDir: path.resolve(commonDir) };
}

// Linked worktrees: [{ path, branch, prunable }].
function linkedWorktrees(root) {
  const out = git(["worktree", "list", "--porcelain"], root);
  if (out === null) return null;
  const blocks = out.split(/\r?\n\r?\n/).map((b) => b.split(/\r?\n/));
  return blocks.slice(1).map((lines) => ({
    path: path.resolve((lines.find((l) => l.startsWith("worktree ")) ?? "worktree ").slice(9)),
    branch: (lines.find((l) => l.startsWith("branch ")) ?? "").slice(7).replace(/^refs\/heads\//, "") || null,
    prunable: lines.some((l) => l.startsWith("prunable")),
  }));
}

// The open PRs, from gh: { prs: [{ number, branch }] } or { error }.
export function openPrs(root) {
  const script = process.env.ORCH_KIT_GH_SCRIPT;
  const args = ["pr", "list", "--state", "open", "--json", "number,headRefName", "--limit", "1000"];
  const r = script
    ? spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", timeout: 60000 })
    : spawnSync("gh", args, { cwd: root, encoding: "utf8", timeout: 60000 });
  if (r.error) return { error: r.error.code === "ENOENT" ? "gh isn't on the PATH" : r.error.message };
  if (r.status !== 0) return { error: `gh exited ${r.status}${firstLine(r.stderr) ? `: ${firstLine(r.stderr).slice(0, 200)}` : ""}` };
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return { error: "gh's answer wasn't JSON" };
  }
  if (!Array.isArray(list) || !list.every((p) => isObject(p) && Number.isInteger(p.number) && p.number > 0 && typeof p.headRefName === "string" && p.headRefName))
    return { error: "gh's answer wasn't a list of PRs with a number and a branch" };
  if (list.length >= 1000) return { error: "gh listed 1000 open PRs, the most it lists at once, so some may be missing" };
  const seen = new Set();
  const prs = list
    .map((p) => ({ number: p.number, branch: p.headRefName }))
    .filter((p) => !seen.has(p.number) && seen.add(p.number))
    .sort((a, b) => a.number - b.number);
  return { prs };
}

// --- the old copy ------------------------------------------------------------------

// The old kit's files in the repo, and which kit version each came from.
// Each: { rel, kitRel, text, status: "unchanged" | "changed", version, base, diff }.
// `best` is the kit version most files match exactly (the install's version).
export function oldCopy(root) {
  const present = [];
  for (const kitRel of legacyPaths()) {
    if (kitRel === WORKFLOW) continue;
    if (exists(root, kitRel) && fs.statSync(abs(root, kitRel)).isFile()) present.push({ rel: kitRel, kitRel });
  }
  if (exists(root, SIDE_SETTINGS)) present.push({ rel: SIDE_SETTINGS, kitRel: SETTINGS });
  for (const f of present) f.text = normalize(fs.readFileSync(abs(root, f.rel), "utf8"));

  const kit = legacyKit();
  let best = kit.versions.length - 1;
  let bestScore = -1;
  kit.versions.forEach((v, i) => {
    const score = present.filter((f) => v.files[f.kitRel] === textHash(f.text)).length;
    if (score >= bestScore) [best, bestScore] = [i, score];
  });

  for (const f of present) {
    const versions = versionsOf(f.kitRel);
    const exact = versions.find((v) => v.hash === textHash(f.text));
    if (exact) {
      f.status = "unchanged";
      f.version = exact.versions.includes(best) ? best : exact.versions.at(-1);
      continue;
    }
    // The nearest version is the base: the fewest lines changed.
    let pick = null;
    for (const v of versions) {
      const diff = lineDiff(v.text, f.text, 2);
      const { added, removed } = diffCounts(diff);
      const size = added.length + removed.length;
      const better = !pick || size < pick.size || (size === pick.size && v.versions.includes(best));
      if (better) pick = { v, diff, size };
    }
    f.status = "changed";
    f.base = pick.v;
    f.version = pick.v.versions.includes(best) ? best : pick.v.versions.at(-1);
    f.diff = pick.diff;
  }
  const missing = Object.keys(kit.versions[best].files).filter((k) => k !== WORKFLOW && !present.some((f) => f.kitRel === k));
  return { files: present, best, missing };
}

// What to recommend for a changed code file (agent, hook, worktree script),
// by comparing the change with the plugin's version of the file.
function codeRecommendation(f) {
  const counterpart = pluginCounterpart(f.rel);
  const pluginFile = counterpart && path.join(plugin, ...counterpart.split("/"));
  if (!pluginFile || !fs.existsSync(pluginFile)) return { rec: "decide", why: "The plugin has no file of that name" };
  const pluginLines = new Set(normalize(fs.readFileSync(pluginFile, "utf8")).split("\n").map((l) => l.trim()));
  const { added, removed } = diffCounts(f.diff);
  const addedIn = added.filter((l) => l.trim()).every((l) => pluginLines.has(l.trim()));
  const removedOut = removed.filter((l) => l.trim()).every((l) => !pluginLines.has(l.trim()));
  if (addedIn && removedOut) return { rec: "drop", why: `The plugin's ${counterpart} already has this change` };
  return { rec: "decide", why: `The plugin's ${counterpart} doesn't have this change` };
}

// --- the old CLAUDE.md section -----------------------------------------------------

// The old workflow section (pasted from CLAUDE.workflow.md):
// { rel, read, lines, start, end } (lines [start, end) are the section), or null.
export function workflowSection(root) {
  for (const rel of CLAUDE_FILES) {
    const read = readTextFile(abs(root, rel));
    if (!read.exists || read.error) continue;
    const lines = read.body.split(/\r?\n/);
    const start = lines.findIndex((l) => /^##\s+Agent workflow\s*$/.test(l));
    if (start < 0) continue;
    let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
    if (end < 0) end = lines.length;
    return { rel, read, lines, start, end };
  }
  return null;
}

// "- **Label:** value" bullets under "### Agent workflow facts" (continuation
// lines joined): [{ label, value }].
function factBullets(lines) {
  const at = lines.findIndex((l) => /^###\s+Agent workflow facts\s*$/.test(l));
  if (at < 0) return [];
  const out = [];
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(line)) break;
    const m = /^- \*\*(.+?):\*\*\s*(.*)$/.exec(line);
    if (m) out.push({ label: m[1].trim(), value: m[2].trim() });
    else if (/^- /.test(line)) out.push({ label: null, value: line.slice(2).trim() });
    else if (/^\s+\S/.test(line) && out.length) out.at(-1).value += ` ${line.trim()}`;
  }
  return out;
}

// Where each fact goes. "project": the kit's project file; "guide": the
// verification guide (as a draft for /kit-verify-guide to prove).
const FACTS = {
  tickets: { file: "project", heading: "Tracker" },
  "shared local database": { file: "project", heading: "Shared local database" },
  "owner-only checks": { file: "project", heading: "Owner-only checks" },
  "pr release notes must cover": { file: "project", heading: "PR release notes must cover" },
  "merge style": { file: "project", heading: "Merge style" },
  "never run": { file: "project", heading: "Never run", pick: (v) => v.replace(/\s*Blocked commands and protected branches are enforced[\s\S]*$/, "") },
  "local stack": { file: "guide", heading: "Local stack start" },
  "dev server": { file: "guide", heading: "Dev server per port" },
  "default port": { file: "guide", heading: "Default port and other ports", pick: (v) => `Default port: ${v}` },
  "other ports": { file: "guide", heading: "Default port and other ports", pick: (v) => `Other ports: ${v}` },
  "test account": { file: "guide", heading: "Sign-in" },
  "read-only database command": { file: "guide", heading: "Read-only DB command" },
  verify: { file: "guide", heading: "Single-test command (JSON report)", pick: (v) => /One test file:\s*(.+)$/.exec(v)?.[1] ?? null },
  "notes folder": { config: true },
};
// A value still holding a template placeholder: <words with spaces>.
const PLACEHOLDER = /<[^<>\s][^<>\n]*\s[^<>\n]*>/;

// The section's facts sorted: { carry: [{ file, heading, value, label }],
// unfilled: [label], unplaced: [{ label, value }], otherLines: [line] }.
export function sectionFacts(section) {
  const lines = section.lines.slice(section.start, section.end);
  const templates = versionsOf(WORKFLOW).map((v) => v.text.split("\n"));
  // The template's own value for each fact, exactly as it shipped (an
  // unfilled fact still has it).
  const templateValues = new Map();
  for (const t of templates)
    for (const b of factBullets(t)) {
      const key = b.label?.toLowerCase() ?? `- ${b.value}`;
      if (!templateValues.has(key)) templateValues.set(key, new Set());
      templateValues.get(key).add(b.value);
    }
  // The template's other lines, with each <placeholder> standing for any
  // text (the owner filled in <main branch>, say).
  const templateLines = [...new Set(templates.flat().map((l) => l.trim()).filter(Boolean))].map(
    (l) => new RegExp(`^${l.split(/<[^<>]+>/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+?")}$`),
  );
  const isTemplateLine = (l) => templateLines.some((re) => re.test(l));
  const carry = [];
  const unfilled = [];
  const unplaced = [];
  const bullets = factBullets(lines);
  for (const b of bullets) {
    const key = b.label?.toLowerCase();
    const to = key && FACTS[key];
    if (templateValues.get(key ?? `- ${b.value}`)?.has(b.value)) {
      if (to && !to.config) unfilled.push(b.label);
      continue;
    }
    if (!to) {
      unplaced.push(b);
      continue;
    }
    if (to.config) continue;
    const value = to.pick ? to.pick(b.value) : b.value;
    if (!value || PLACEHOLDER.test(value)) unfilled.push(b.label);
    else carry.push({ file: to.file, heading: to.heading, value: value.trim(), label: b.label });
  }
  // Other lines that aren't the kit's text: something the owner added.
  const factsAt = lines.findIndex((l) => /^###\s+Agent workflow facts\s*$/.test(l));
  const otherLines = lines
    .filter((l, i) => !(factsAt >= 0 && i > factsAt && (/^- /.test(l) || /^\s+\S/.test(l))))
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("<!--") && !isTemplateLine(l));
  return { carry, unfilled, unplaced, otherLines };
}

// The file `text` with the section removed, keeping its line endings and BOM.
function withoutSection(section) {
  const { lines, start, end, read } = section;
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  while (before.length && before.at(-1).trim() === "" && (after.length === 0 || after[0].trim() === "")) before.pop();
  // A section at the end took the final newline with it.
  const tail = after.length === 0 && read.finalNewline && before.length ? read.eol : "";
  return `${read.bom ? "\uFEFF" : ""}${[...before, ...after].join(read.eol)}${tail}`;
}

// `text` (a project file or guide) with `value` put under `heading` in place
// of its first `<fill in>` line, or (draft) above it. Unchanged when the
// heading has no `<fill in>` line.
export function fillHeading(text, heading, value, { draft = false } = {}) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^#{2,3}\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`).test(l));
  if (at < 0) return text;
  for (let i = at + 1; i < lines.length && !/^#{1,3}\s/.test(lines[i]); i++) {
    if (lines[i].trim() !== "<fill in>") continue;
    if (draft) lines.splice(i, 0, `From the old CLAUDE.md workflow section, not proven yet: ${value}`, "");
    else lines[i] = value;
    return lines.join(eol);
  }
  return text;
}

// --- settings and package.json -------------------------------------------------------

// The settings file's data with the old kit's parts taken out, and what was
// taken out (words): { data, removed: [...] }.
function cleanSettings(data, { kitSettings, conflicting, moveConflicting }) {
  const out = structuredClone(data);
  const removed = [];
  if (isObject(out.hooks)) {
    for (const [event, groups] of Object.entries(out.hooks)) {
      if (!Array.isArray(groups)) continue;
      const left = [];
      for (const g of groups) {
        if (!isObject(g) || !Array.isArray(g.hooks)) {
          left.push(g);
          continue;
        }
        const hooks = g.hooks.filter((h) => {
          const old = typeof h?.command === "string" && OLD_WIRING.test(h.command);
          if (old) removed.push(`the ${event} hook running .claude/hooks/${OLD_WIRING.exec(h.command)[1]}`);
          return !old;
        });
        if (hooks.length) left.push({ ...g, hooks });
      }
      if (left.length) out.hooks[event] = left;
      else delete out.hooks[event];
    }
    if (!Object.keys(out.hooks).length) delete out.hooks;
  }
  if (isObject(out.modelSettings)) {
    const kitModels = new Set(kitSettings.flatMap((s) => Object.keys(isObject(s.modelSettings) ? s.modelSettings : {})));
    for (const m of Object.keys(out.modelSettings))
      if (kitModels.has(m)) {
        removed.push(`modelSettings["${m}"] (machine setup sets it now, in the user settings)`);
        delete out.modelSettings[m];
      }
    if (!Object.keys(out.modelSettings).length) delete out.modelSettings;
  }
  if (isObject(out.enabledPlugins)) {
    if (moveConflicting)
      for (const p of conflicting)
        if (out.enabledPlugins[p] === false) {
          removed.push(`enabledPlugins["${p}"]: false (moved to ${LOCAL_SETTINGS}, where just-for-me mode keeps it)`);
          delete out.enabledPlugins[p];
        }
    if (!Object.keys(out.enabledPlugins).length) delete out.enabledPlugins;
  }
  return { data: out, removed };
}

// What a settings file has that none of the kit's versions had: the repo's
// own settings, which stay. Words, one per item.
function ownSettings(data, kitSettings) {
  const own = [];
  const kitJson = (pick) => new Set(kitSettings.flatMap((s) => pick(s)).map((x) => JSON.stringify(x)));
  const kitDeny = kitJson((s) => s.permissions?.deny ?? []);
  const deny = Array.isArray(data.permissions?.deny) ? data.permissions.deny : [];
  const ownDeny = deny.filter((r) => !kitDeny.has(JSON.stringify(r)));
  if (ownDeny.length) own.push(`permissions.deny: ${ownDeny.join(", ")}`);
  for (const k of Object.keys(isObject(data.permissions) ? data.permissions : {})) if (k !== "deny") own.push(`permissions.${k}`);
  const kitPlugins = kitJson((s) => Object.entries(s.enabledPlugins ?? {}));
  for (const e of Object.entries(isObject(data.enabledPlugins) ? data.enabledPlugins : {}))
    if (!kitPlugins.has(JSON.stringify(e))) own.push(`enabledPlugins["${e[0]}"]: ${JSON.stringify(e[1])}`);
  for (const [event, groups] of Object.entries(isObject(data.hooks) ? data.hooks : {}))
    for (const g of Array.isArray(groups) ? groups : [])
      for (const h of Array.isArray(g?.hooks) ? g.hooks : [])
        if (!(typeof h?.command === "string" && OLD_WIRING.test(h.command))) own.push(`a ${event} hook: ${h?.command ?? JSON.stringify(h)}`);
  const kitModels = kitJson((s) => Object.keys(s.modelSettings ?? {}));
  for (const m of Object.keys(isObject(data.modelSettings) ? data.modelSettings : {})) if (!kitModels.has(JSON.stringify(m))) own.push(`modelSettings["${m}"]`);
  for (const k of Object.keys(data)) if (!["hooks", "modelSettings", "enabledPlugins", "permissions"].includes(k)) own.push(`${k}`);
  return own;
}

// JSON with two-space indents, short lists of plain values on one line (as
// the kit's config template writes them).
const configJson = (data) =>
  `${JSON.stringify(data, null, 2).replace(/\[\n\s+([^[\]{}]*?)\n\s*\]/g, (m, inner) => `[${inner.split(/,\n\s*/).join(", ")}]`)}\n`;

// package.json's text with the wt script removed, keeping its formatting
// where it can (checked by parsing); plain JSON otherwise.
function withoutScript(read, name) {
  const expected = structuredClone(read.data);
  delete expected.scripts[name];
  const body = read.body;
  const re = new RegExp(`^[ \\t]*${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*:[ \\t]*"(?:[^"\\\\]|\\\\.)*"[ \\t]*(,?)[ \\t]*\\r?\\n`, "m");
  const m = re.exec(body);
  if (m) {
    let out = body.slice(0, m.index) + body.slice(m.index + m[0].length);
    if (!m[1]) out = out.slice(0, m.index).replace(/,(\s*)$/, "$1") + out.slice(m.index); // it was last: drop the comma before it
    try {
      if (JSON.stringify(JSON.parse(out)) === JSON.stringify(expected)) return `${read.bom ? "\uFEFF" : ""}${out}`;
    } catch {}
  }
  return formatJson(expected, read);
}

// --- the plan ----------------------------------------------------------------------

// Everything the check finds, and the plan: { problems, notes, report, plan, id }.
export function gather(root, { mode, proofPages, branch }) {
  const problems = [];
  const notes = [];

  const old = oldKitFiles(root);
  const copy = oldCopy(root);
  if (!old.length && !copy.files.length) problems.push("No old per-repo kit here (no .claude/hooks/guard-config.json, kit hooks or kit agents). To set up the kit, run /kit-init.");
  if (exists(root, CONFIG_REL))
    problems.push(`${CONFIG_REL} already exists, so this repo is already set up for the plugin, or a migration stopped part way. If it stopped part way, put the repo back as it was (git status shows what changed), delete ${CONFIG_REL}, and run this again.`);

  const dirty = git(["status", "--porcelain=v1", "--untracked-files=no"], root);
  if (dirty === null) problems.push("git status failed here.");
  else if (dirty) problems.push(`Tracked files have uncommitted changes:\n${indent(dirty, "      ")}\n    Commit or stash them first: the migration lands as one commit of its own.`);

  // The old config, read as the old hooks did.
  let oldConfig = {};
  const oldRead = readJsonFile(abs(root, OLD_CONFIG));
  if (oldRead.error) problems.push(`${OLD_CONFIG} ${oldRead.error}. Fix it first: its values become the new config.`);
  else if (oldRead.exists) oldConfig = oldRead.data;
  const lenient = { ...DEFAULTS, ...oldConfig };

  // Ticket worktrees.
  const wts = linkedWorktrees(root);
  if (wts === null) problems.push("git worktree list failed here.");
  else {
    const wtDir = path.resolve(root, typeof lenient.worktreesDir === "string" ? lenient.worktreesDir : DEFAULTS.worktreesDir);
    const isTicket = (w) => {
      if (inside(wtDir, w.path)) return true;
      try {
        return !!w.branch && !!ticketRun(w.branch, lenient);
      } catch (e) {
        if (e instanceof PatternError) return true;
        throw e;
      }
    };
    const tickets = wts.filter(isTicket);
    if (tickets.length)
      problems.push(
        `Ticket worktrees exist:\n${tickets.map((w) => `      ${w.path}${w.branch ? ` (${w.branch})` : ""}${w.prunable ? " (its folder is gone: git worktree prune clears it)" : ""}`).join("\n")}\n    Finish or park those tickets first (push their work, then npm run wt -- remove <ticket>), then run this again. Tickets in flight would be caught between the old rules and the new.`,
      );
    for (const w of wts.filter((x) => !isTicket(x))) notes.push(`Worktree ${w.path} isn't a ticket's, so it doesn't stop the migration.`);
  }

  // Open PRs, recorded as legacyPrs so the new gates don't block pushes to them.
  const gh = openPrs(root);
  if (gh.error)
    problems.push(
      `Couldn't list the open PRs (${gh.error}). The migration records them as legacyPrs, so the new PR gates don't block pushes to them, and it won't guess. Check that gh works here (gh auth status, and a GitHub remote), then run this again.`,
    );
  const legacyPrs = gh.prs ?? [];

  // The branch.
  if (!branch || git(["check-ref-format", "--branch", branch], root) === null) problems.push(`--branch ${branch || "(empty)"} isn't a valid branch name.`);
  else {
    if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root) !== null) problems.push(`The branch ${branch} already exists. Pick another with --branch, or delete it.`);
    let gated = false;
    try {
      gated = !!ticketRun(branch, lenient);
    } catch {}
    if (gated) problems.push(`${branch} looks like a ticket branch, so the PR gates would demand evidence for it. Pick another name with --branch.`);
    if ((Array.isArray(lenient.protectedBranches) ? lenient.protectedBranches : []).includes(branch)) problems.push(`${branch} is a protected branch. Pick another name with --branch.`);
  }
  const startBranch = git(["branch", "--show-current"], root) || null;
  const head = git(["rev-parse", "HEAD"], root);
  if (!head) problems.push("This repo has no commits yet.");
  const base = Array.isArray(lenient.protectedBranches) ? lenient.protectedBranches[0] : null;
  if (startBranch && base && startBranch !== base) notes.push(`The branch starts from ${startBranch}, not ${base}: the migration PR will hold ${startBranch}'s commits too.`);

  // Guard-like files in .claude/hooks that aren't the kit's: kit-init and the
  // doctor would take them for the old kit.
  let hookFiles = [];
  try {
    hookFiles = fs.readdirSync(abs(root, ".claude/hooks"));
  } catch {}
  const kitHookNames = new Set(legacyPaths().filter((p) => p.startsWith(".claude/hooks/")).map((p) => path.posix.basename(p)));
  const strangers = hookFiles.filter((f) => !kitHookNames.has(f));
  const guardLike = strangers.filter((f) => /guard.*\.mjs$/.test(f));
  if (guardLike.length)
    problems.push(
      `.claude/hooks/ has ${guardLike.join(", ")}, which look like the old kit's guards but aren't files the kit shipped. Decide what each is for (bring it into the plugin, or remove it), move or rename it, then run this again.`,
    );
  for (const f of strangers.filter((x) => !guardLike.includes(x))) notes.push(`.claude/hooks/${f} isn't the kit's, so it stays.`);

  // Kit-named agents that aren't the kit's files (another file name).
  const kitAgentFiles = new Set(copy.files.map((f) => f.rel));
  const extraAgents = kitNamedAgents(abs(root, ".claude/agents"))
    .map((f) => path.relative(root, f).split(path.sep).join("/"))
    .filter((rel) => !kitAgentFiles.has(rel));

  // The new config.
  const newConfig = {
    ...oldConfig,
    conflictingPlugins: oldConfig.conflictingPlugins ?? DEFAULTS.conflictingPlugins,
    acceptance: oldConfig.acceptance ?? true,
    proofPages,
    legacyPrs,
  };
  const configText = configJson(newConfig);
  if (!problems.some((p) => p.startsWith(OLD_CONFIG))) {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-migrate-"));
    try {
      fs.mkdirSync(path.join(probe, ".claude"));
      fs.writeFileSync(path.join(probe, ".claude", "orchestrator-kit.json"), configText);
      loadConfig(probe);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      problems.push(`${OLD_CONFIG} can't become the new config: ${e.reason}. Fix it first.`);
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  }

  // Settings files.
  const kitSettings = versionsOf(SETTINGS).map((v) => JSON.parse(v.text));
  const edits = [];
  const settingsWords = {};
  for (const rel of [SETTINGS, LOCAL_SETTINGS]) {
    const read = readJsonFile(abs(root, rel));
    if (read.error) {
      problems.push(`${rel} ${read.error}. Fix it by hand first; it is edited, never replaced.`);
      continue;
    }
    if (!read.exists) continue;
    const clean = cleanSettings(read.data, {
      kitSettings: rel === SETTINGS ? kitSettings : [],
      conflicting: newConfig.conflictingPlugins,
      moveConflicting: rel === SETTINGS && mode === "just-me",
    });
    settingsWords[rel] = { removed: clean.removed, own: ownSettings(read.data, kitSettings) };
    if (JSON.stringify(clean.data) === JSON.stringify(read.data)) continue;
    edits.push({ rel, before: read.text, after: Object.keys(clean.data).length ? formatJson(clean.data, read) : null });
  }

  // package.json: the wt script goes with scripts/worktree.mjs.
  const pkg = readJsonFile(abs(root, "package.json"));
  let wtScript = null;
  if (pkg.error) problems.push(`package.json ${pkg.error}. Fix it first.`);
  else if (pkg.exists && isObject(pkg.data.scripts) && typeof pkg.data.scripts.wt === "string" && /scripts\/worktree\.mjs/.test(pkg.data.scripts.wt)) {
    wtScript = pkg.data.scripts.wt;
    edits.push({ rel: "package.json", before: pkg.text, after: withoutScript(pkg, "wt") });
  }

  // What goes.
  const remove = [
    ...copy.files.filter((f) => f.rel !== SETTINGS && f.rel !== "scripts/verify.mjs").map((f) => f.rel),
    ...(oldRead.exists && !copy.files.some((f) => f.rel === OLD_CONFIG) ? [OLD_CONFIG] : []),
    ...extraAgents,
  ];

  // Links on the way.
  const links = new Set();
  for (const rel of [CONFIG_REL, PROJECT_REL, "package.json", SETTINGS, LOCAL_SETTINGS, ...remove]) {
    const link = findLink(abs(root, rel), root);
    if (link && !links.has(link)) {
      links.add(link);
      problems.push(`${path.relative(root, link).split(path.sep).join("/")} is a symlink or junction; the kit never writes or deletes through one. Replace it with a real file or folder.`);
    }
  }
  problems.push(...guideTargetProblems(root));

  // The CLAUDE.md section's facts.
  const section = workflowSection(root);
  const facts = section ? sectionFacts(section) : null;

  const plan = {
    head,
    branch,
    mode,
    proofPages,
    legacyPrs,
    config: configText,
    remove: remove.map((rel) => ({ rel, hash: sha(fs.readFileSync(abs(root, rel))) })),
    edits: edits.map((e) => ({ rel: e.rel, before: sha(e.before), after: e.after })),
    facts: facts?.carry ?? [],
    claudeMd: section?.rel ?? null,
  };
  return {
    problems,
    notes,
    report: { copy, oldRead, oldConfig, newConfig, settingsWords, wtScript, extraAgents, section, facts, legacyPrs, startBranch, remove, edits, configText },
    plan,
    id: sha(JSON.stringify(plan)),
  };
}

// --- printing ------------------------------------------------------------------------

// The local changes, numbered, each with a recommendation.
function localChanges(root, report) {
  const { copy, oldRead, oldConfig, settingsWords } = report;
  const out = [];
  const kit = legacyKit();
  const changed = copy.files.filter((f) => f.status === "changed");
  for (const f of changed) {
    const from = `kit version ${versionName(f.version)}`;
    if (f.rel === OLD_CONFIG) continue; // below, key by key
    if (f.kitRel === SETTINGS) continue; // below, as settings
    if (f.rel === "scripts/verify.mjs") {
      out.push({ what: `${f.rel}: changed since ${from}`, diff: f.diff, rec: "keep as repo config", why: "scripts/verify.mjs and its npm scripts stay in the repo as they are" });
      continue;
    }
    const { rec, why } = codeRecommendation(f);
    out.push({
      what: `${f.rel}: changed since ${from}`,
      diff: f.diff,
      rec: rec === "drop" ? "drop" : "decide: bring into the plugin, or drop",
      why: rec === "drop" ? why : `${why}. Bring it into the plugin if every repo should have it (as a kit change, before this migration); drop it if the new design already covers it`,
    });
  }
  // guard-config.json, key by key against the version it came from.
  if (oldRead.exists && !oldRead.error) {
    const f = copy.files.find((x) => x.rel === OLD_CONFIG);
    const baseHash = f?.base?.hash ?? kit.versions[copy.best].files[OLD_CONFIG];
    let base = {};
    try {
      base = JSON.parse(kit.contents[baseHash] ?? "{}");
    } catch {}
    const keys = [...new Set([...Object.keys(base), ...Object.keys(oldConfig)])];
    for (const k of keys) {
      const a = JSON.stringify(base[k]);
      const b = JSON.stringify(oldConfig[k]);
      if (a === b) continue;
      const known = Object.hasOwn(DEFAULTS, k);
      out.push({
        what: `${OLD_CONFIG}: ${k} is ${b ?? "removed"}${a !== undefined ? ` (the kit's was ${a})` : " (not a kit key)"}`,
        rec: known ? "keep as repo config" : "decide: keep as repo config, or drop",
        why: known ? `It is carried into ${CONFIG_REL} as it is` : `It is carried into ${CONFIG_REL} as it is, but the plugin doesn't read it`,
      });
    }
  }
  // Settings: what the repo added stays.
  for (const [rel, words] of Object.entries(settingsWords))
    for (const k of words.own) out.push({ what: `${rel}: ${k}`, rec: "keep as repo config", why: `It stays in ${rel}` });
  for (const f of copy.files.filter((x) => x.rel === SIDE_SETTINGS))
    out.push({ what: `${SIDE_SETTINGS}: install.mjs's copy of the kit's settings, left to merge by hand`, rec: "drop", why: "The plugin and machine setup replace it" });
  for (const rel of report.extraAgents)
    out.push({ what: `${rel}: an agent with a kit agent's name`, rec: "drop", why: "A project agent with a kit agent's name is used instead of the plugin's" });
  return out;
}

function printCheck(root, g, opts) {
  const { report, problems, notes, plan, id } = g;
  const { copy, section, facts } = report;
  console.log(`Orchestrator kit migration: check, in ${root} -- nothing written\n`);

  if (copy.files.length) {
    console.log(`Old kit: ${copy.files.length} file(s), installed from kit version ${versionName(copy.best)} (the version most files match)`);
    const unchanged = copy.files.filter((f) => f.status === "unchanged");
    if (unchanged.length) console.log(`  unchanged: ${unchanged.map((f) => `${f.rel}${f.version !== copy.best ? ` (= kit version ${versionName(f.version)})` : ""}`).join(", ")}`);
    if (copy.missing.length) console.log(`  not in the repo (removed locally, or never installed): ${copy.missing.join(", ")}`);
  }

  const changes = localChanges(root, report);
  console.log(`\nLocal changes (${changes.length}). Each needs the owner's decision before anything is removed:`);
  if (!changes.length) console.log("  none: every old kit file is as the kit shipped it");
  changes.forEach((c, i) => {
    console.log(`  ${i + 1}. ${c.what}`);
    if (c.diff) console.log(indent(c.diff));
    console.log(`     Recommendation: ${c.rec}.\n     Why: ${c.why}.`);
  });

  if (section) {
    console.log(`\nOld workflow section: ${section.rel}, lines ${section.start + 1}-${section.end}`);
    for (const c of facts.carry) console.log(`  carry: ${c.label} -> ${c.file === "project" ? `${PROJECT_REL}, "${c.heading}"` : `${GUIDE_REL}/SKILL.md, "${c.heading}" (a draft: /kit-verify-guide proves it)`}: ${c.value}`);
    if (facts.unfilled.length) console.log(`  never filled in there, so nothing to carry: ${facts.unfilled.join(", ")}`);
    for (const u of facts.unplaced) console.log(`  not carried (no place for it yet; decide where it goes): ${u.label ? `${u.label}: ` : ""}${u.value}`);
    for (const l of facts.otherLines) console.log(`  other text that isn't the kit's (decide where it goes): ${l}`);
    console.log(`  ${section.rel} itself is not edited. After --apply, orchestrator-kit-migrate claude-md shows the exact removal of the section, made only on the owner's yes.`);
  } else console.log("\nOld workflow section: none found in CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md.");

  for (const n of notes) console.log(`\nNote: ${n}`);

  if (problems.length) {
    console.log(`\nStopped. Nothing was written:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return;
  }

  console.log(`\nWhat the migration does, on a new branch ${plan.branch} from ${report.startBranch ?? "HEAD"} (mode: ${opts.mode === "just-me" ? "just for me" : "whole repo"}; proof pages: ${opts.proofPages}):`);
  console.log(`  write   ${CONFIG_REL}:\n${indent(report.configText.trimEnd(), "          ")}`);
  console.log(`          legacyPrs: ${report.legacyPrs.length ? report.legacyPrs.map((p) => `#${p.number} ${p.branch}`).join(", ") : "none (no open PRs)"}`);
  for (const rel of report.remove) console.log(`  remove  ${rel}`);
  for (const e of report.edits) {
    if (e.after === null) console.log(`  remove  ${e.rel} (nothing left in it)`);
    else console.log(`  update  ${e.rel}:\n${indent(lineDiff(e.before, e.after), "          ")}`);
    for (const r of report.settingsWords[e.rel]?.removed ?? []) console.log(`          drops ${r}`);
  }
  console.log(`  then    orchestrator-kit-init --mode ${opts.mode} --proof-pages ${opts.proofPages}: the project file, the verification guide template, acceptance/, the acceptance npm script, ignore lines, conflicting plugins off (existing files kept)`);
  if (facts?.carry.length) console.log(`  then    carry the ${facts.carry.length} fact(s) above into the project file and the guide`);
  console.log("  kept    scripts/verify.mjs and its npm scripts, the .env deny rules, the notes folder");
  const tracked = report.remove.filter((rel) => git(["ls-files", "--error-unmatch", "--", rel], root) !== null);
  if (opts.mode === "just-me" && tracked.length)
    console.log(
      `\nNote: the old kit is committed here, so teammates use it today. Once this is merged it's gone for them too, and in just-for-me mode the new config stays on this machine. Whole-repo mode keeps the kit on for everyone. Rolling back in just-for-me mode also means deleting ${CONFIG_REL} by hand (it isn't committed).`,
    );
  console.log(`\nPlan: ${id}`);
  console.log(
    `To make exactly these changes: orchestrator-kit-migrate --apply --expect ${id} --mode ${opts.mode} --proof-pages ${opts.proofPages}${opts.branch !== DEFAULT_BRANCH ? ` --branch ${opts.branch}` : ""}`,
  );
}

// --- apply -------------------------------------------------------------------------

function apply(repo, g, opts) {
  const { root, commonDir, gitDir } = repo;
  const { report, plan } = g;
  const done = [];
  const say = (what) => done.push(what);
  let backupRun = null;
  const backup = (rel) => {
    const tracked = git(["ls-files", "--error-unmatch", "--", rel], root) !== null;
    const clean = tracked && spawnSync("git", ["diff", "--quiet", "HEAD", "--", rel], { cwd: root }).status === 0;
    if (clean || !exists(root, rel)) return null;
    if (!backupRun) {
      const base = path.join(commonDir, "orchestrator-kit-backups", timestamp());
      backupRun = base;
      for (let i = 2; fs.existsSync(backupRun); i++) backupRun = `${base}-${i}`;
    }
    const to = path.join(backupRun, ...rel.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(abs(root, rel), to);
    return to;
  };
  const stopped = (msg) => {
    console.error(
      `${msg}\n\nStopped part way, on branch ${plan.branch}. Done so far:\n${done.map((d) => `  - ${d}`).join("\n") || "  - nothing"}\n${backupRun ? `Backups of files git can't restore: ${backupRun}\n` : ""}To start again: git restore --source=HEAD --staged --worktree -- . ; delete the new files git status lists; git switch ${report.startBranch ?? "-"} ; git branch -D ${plan.branch}`,
    );
    return 1;
  };

  // 1. The branch.
  const sw = spawnSync("git", ["switch", "-c", plan.branch], { cwd: root, encoding: "utf8" });
  if (sw.status !== 0) {
    console.error(`Couldn't create the branch ${plan.branch}: ${firstLine(sw.stderr)}. Nothing was written.`);
    return 1;
  }
  say(`created and switched to ${plan.branch}`);
  try {
    // 2. The config.
    safeWrite(abs(root, CONFIG_REL), report.configText, { stopAt: root });
    say(`wrote ${CONFIG_REL}`);
    // 3. Settings and package.json.
    for (const e of report.edits) {
      const saved = backup(e.rel);
      if (e.after === null) fs.rmSync(abs(root, e.rel));
      else safeWrite(abs(root, e.rel), e.after, { stopAt: root });
      say(`${e.after === null ? "removed" : "updated"} ${e.rel}${saved ? ` (backup: ${saved})` : ""}`);
    }
    // 4. The old copies.
    for (const rel of report.remove) {
      const saved = backup(rel);
      fs.rmSync(abs(root, rel));
      say(`removed ${rel}${saved ? ` (backup: ${saved})` : ""}`);
    }
    for (const dir of [".claude/hooks", ".claude/agents", "scripts"])
      try {
        if (fs.readdirSync(abs(root, dir)).length === 0) fs.rmdirSync(abs(root, dir));
      } catch {}
  } catch (e) {
    if (e instanceof LinkError || e instanceof WriteError) return stopped(e.message);
    return stopped(`orchestrator-kit-migrate failed: ${e?.stack ?? e}`);
  }

  // 5. What's new, by kit-init.
  const init = spawnSync(process.execPath, [path.join(here, "kit-init.mjs"), "--mode", opts.mode, "--proof-pages", opts.proofPages], {
    cwd: root,
    encoding: "utf8",
    timeout: 300000,
  });
  const initOut = `${init.stdout ?? ""}${init.stderr ?? ""}`.trim();
  if (init.status !== 0) return stopped(`orchestrator-kit-init failed${init.error ? ` (${init.error.message})` : ""}:\n${indent(initOut, "    ")}`);
  say("ran orchestrator-kit-init");

  // 6. The CLAUDE.md facts.
  const carried = [];
  for (const file of ["project", "guide"]) {
    const rel = file === "project" ? PROJECT_REL : `${GUIDE_REL}/SKILL.md`;
    const read = readTextFile(abs(root, rel));
    if (!read.exists || read.error) continue;
    let text = read.text;
    const items = [...(report.facts?.carry ?? []).filter((c) => c.file === file)];
    if (file === "project") items.unshift({ heading: "Notes folder", value: `\`${report.newConfig.notesDir ?? DEFAULTS.notesDir}\` (\`notesDir\` in \`${CONFIG_REL}\`)`, label: "notesDir" });
    // Facts for the same heading go together, one per line.
    const byHeading = new Map();
    for (const c of items) byHeading.set(c.heading, [...(byHeading.get(c.heading) ?? []), c.value]);
    for (const [heading, values] of byHeading) {
      const next = fillHeading(text, heading, values.join(file === "guide" ? " " : "\n"), { draft: file === "guide" });
      if (next !== text) carried.push(`${rel}: ${heading}`);
      else if (file !== "project" || heading !== "Notes folder") carried.push(`${rel}: ${heading} NOT carried (that heading is already filled in, or missing)`);
      text = next;
    }
    if (text !== read.text) safeWrite(abs(root, rel), text, { stopAt: root });
  }

  // The state, for claude-md and commit.
  const state = {
    branch: plan.branch,
    start: plan.head,
    startBranch: report.startBranch,
    mode: opts.mode,
    removed: [...report.remove, ...report.edits.filter((e) => e.after === null).map((e) => e.rel)],
    edited: report.edits.filter((e) => e.after !== null).map((e) => e.rel),
    claudeMd: null,
    commit: null,
  };
  fs.writeFileSync(path.join(gitDir, STATE), `${JSON.stringify(state, null, 2)}\n`);

  console.log(`Orchestrator kit migration applied in ${root}, on branch ${plan.branch}\n`);
  for (const d of done) console.log(`  ${d}`);
  console.log(`\nkit-init said:\n${indent(initOut, "    ")}`);
  if (carried.length) console.log(`\nCarried from the old CLAUDE.md section:\n${carried.map((c) => `  ${c}`).join("\n")}`);
  console.log(`\nNext:
  1. Fill in the rest of ${PROJECT_REL}.
  2. Write and prove the verification guide (/kit-verify-guide); the facts carried into it are drafts until its proof run.
  3. Install the acceptance library's tools (kit-init printed the step), on the owner's yes.
  4. Run orchestrator-kit-doctor. Until the migration is merged, the "on base branch" checks fail: ticket worktrees are made from the base branch.
  5. ${report.section ? `Offer to remove the old section from ${report.section.rel}: orchestrator-kit-migrate claude-md shows the exact change.` : "No old CLAUDE.md section to remove."}
  6. orchestrator-kit-migrate commit: one commit on ${plan.branch}, for a PR the owner opens.`);
  return 0;
}

// --- claude-md ------------------------------------------------------------------------

function claudeMd(repo, args) {
  const { root, gitDir } = repo;
  const stateFile = path.join(gitDir, STATE);
  if (!fs.existsSync(stateFile)) return fail("Run the migration first (orchestrator-kit-migrate, then --apply): the section's facts are carried over before it can go.");
  const section = workflowSection(root);
  if (!section) {
    console.log("No old workflow section (## Agent workflow) in CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md. Nothing to remove.");
    return 0;
  }
  const after = withoutSection(section);
  const id = sha(`${section.rel}\0${section.read.text}\0${after}`);
  if (!args.apply) {
    console.log(`The old workflow section in ${section.rel} (lines ${section.start + 1}-${section.end}). Removing it would change ${section.rel} like this:\n`);
    console.log(lineDiff(section.read.text, after));
    console.log(
      `\n${section.rel} shapes every Claude session in this repo, not only the kit's. Remove the section only on the owner's yes; if they say no, it stays and the kit doesn't rely on it.\nTo make exactly this change: orchestrator-kit-migrate claude-md --apply --expect ${id}`,
    );
    return 0;
  }
  if (args.expect !== id)
    return fail(`Refusing to change ${section.rel}: it changed since the diff was shown, or the id is wrong (id ${id}, expected ${args.expect ?? "none"}). Show the diff again (orchestrator-kit-migrate claude-md) and ask again. Nothing was written.`);
  if (findLink(abs(root, section.rel), root)) return fail(`${section.rel} is a symlink or junction; the kit never writes through one.`);
  // The one place the kit writes CLAUDE.md: the owner approved this exact change.
  safeWrite(abs(root, section.rel), after, { stopAt: root });
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.claudeMd = section.rel;
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  console.log(`Removed the old workflow section from ${section.rel}. orchestrator-kit-migrate commit includes it.`);
  return 0;
}

// --- commit ---------------------------------------------------------------------------

function commit(repo) {
  const { root, gitDir } = repo;
  const stateFile = path.join(gitDir, STATE);
  if (!fs.existsSync(stateFile)) return fail("No migration to commit here: run orchestrator-kit-migrate, then --apply, first.");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const current = git(["branch", "--show-current"], root);
  if (current !== state.branch) return fail(`The migration is on ${state.branch}, but ${current || "a detached HEAD"} is checked out. Switch to ${state.branch} first.`);
  const head = git(["rev-parse", "HEAD"], root);
  let amend = false;
  if (head !== state.start) {
    if (state.commit === head && git(["rev-parse", "HEAD^"], root) === state.start) amend = true;
    else return fail(`${state.branch} has commits since the migration started that aren't its own commit. Commit the migration by hand, as one commit.`);
  }

  // Each file meant to be committed, by name (so ignored ones are added
  // with -f and nothing else is swept in).
  const walk = (rel) => {
    const out = [];
    const go = (r) => {
      let entries = [];
      try {
        entries = fs.readdirSync(abs(root, r), { withFileTypes: true });
      } catch {}
      for (const e of entries) {
        const child = `${r}/${e.name}`;
        if (e.isDirectory()) go(child);
        else if (e.isFile()) out.push(child);
      }
    };
    go(rel);
    return out;
  };
  const tracked = (rel) => git(["ls-files", "--error-unmatch", "--", rel], root) !== null;
  // A CLAUDE file git doesn't track (CLAUDE.local.md is personal) stays out.
  const claude = state.claudeMd && tracked(state.claudeMd) ? [state.claudeMd] : [];
  // An edited file goes in only if git tracks it: settings.local.json is
  // this machine's (it can hold tokens), never the repo's.
  const edited = state.edited.filter((rel) => rel !== LOCAL_SETTINGS && tracked(rel));
  const forced = [...walk(GUIDE_REL), ...(state.mode === "whole-repo" ? [CONFIG_REL, PROJECT_REL, SETTINGS] : []), ...edited, ...claude].filter((rel) => exists(root, rel));
  const plain = ["acceptance", "scripts/verify.mjs", "package.json", "package-lock.json", ".gitignore"].filter((rel) => exists(root, rel));
  const gone = [...state.removed].filter((rel) => !exists(root, rel) && tracked(rel));
  const run = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  for (const [args, list] of [
    [["add", "-f", "--"], forced],
    [["add", "-A", "--"], plain],
    [["rm", "-q", "--cached", "--ignore-unmatch", "--"], gone],
  ]) {
    if (!list.length) continue;
    const r = run([...args, ...list]);
    if (r.status !== 0) return fail(`git ${args[0]} failed: ${firstLine(r.stderr)}`);
  }
  if (run(["diff", "--cached", "--quiet"]).status === 0 && !amend) return fail("Nothing staged to commit.");
  const message = [
    "Migrate to the orchestrator-kit plugin",
    "",
    "Removes the old per-repo copy of the orchestrator kit (agents, hooks, hook",
    "wiring, the worktree script) and sets the repo up for the plugin. Made by",
    "/kit-migrate.",
    "",
    "Rolling back: revert this commit.",
  ].join("\n");
  const r = run(["commit", "-q", ...(amend ? ["--amend"] : []), "-m", message]);
  if (r.status !== 0) return fail(`git commit failed: ${firstLine(r.stderr) || firstLine(r.stdout)}`);
  state.commit = git(["rev-parse", "HEAD"], root);
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  const left = git(["status", "--porcelain=v1"], root);
  console.log(`${amend ? "Amended" : "Committed"} the migration as ${state.commit.slice(0, 7)} on ${state.branch}.`);
  if (left) console.log(`\nNot in the commit (check none of it belongs there):\n${indent(left, "  ")}`);
  console.log(
    `\nThe PR is the owner's to open: git push -u origin ${state.branch}, then gh pr create. Rolling back later: revert the commit${state.mode === "just-me" ? `, and delete ${CONFIG_REL} and .claude/orchestrator-kit/ (in just-for-me mode they aren't committed)` : ""}.`,
  );
  return 0;
}

// --- main -----------------------------------------------------------------------------

function fail(msg) {
  console.error(msg);
  return 1;
}

function main() {
  const argv = process.argv.slice(2);
  const sub = ["claude-md", "commit"].includes(argv[0]) ? argv.shift() : null;
  const opts = { mode: "just-me", proofPages: "local", branch: DEFAULT_BRANCH, apply: false, expect: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--expect") opts.expect = argv[++i] ?? "";
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--proof-pages") opts.proofPages = argv[++i];
    else if (a === "--branch") opts.branch = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      return 0;
    } else return fail(`Unknown option: ${a}\n${USAGE}`);
  }
  if (!["just-me", "whole-repo"].includes(opts.mode)) return fail(`--mode must be just-me or whole-repo, not ${opts.mode ?? "nothing"}.\n${USAGE}`);
  if (!["local", "publish"].includes(opts.proofPages)) return fail(`--proof-pages must be local or publish, not ${opts.proofPages ?? "nothing"}.\n${USAGE}`);
  if (opts.apply && !opts.expect) return fail(`--apply needs --expect <plan id>: the id the check printed, for the changes the owner approved.\n${USAGE}`);
  if (!opts.apply && opts.expect) return fail(`--expect goes with --apply.\n${USAGE}`);
  if (sub === "commit" && argv.length) return fail(`commit takes no options.\n${USAGE}`);

  const repo = repoAt(process.cwd());
  if (repo.error) return fail(repo.error);
  if (sub === "claude-md") return claudeMd(repo, opts);
  if (sub === "commit") return commit(repo);

  const g = gather(repo.root, opts);
  if (!opts.apply) {
    printCheck(repo.root, g, opts);
    return g.problems.length ? 1 : 0;
  }
  if (g.problems.length) {
    printCheck(repo.root, g, opts);
    return 1;
  }
  if (opts.expect !== g.id)
    return fail(
      `Refusing to migrate: something changed since the check (the repo's files, its open PRs or the options), so this isn't the plan the owner approved (plan ${g.id}, expected ${opts.expect}). Run the check again with the same options, show the new plan, and ask again. Nothing was written.`,
    );
  return apply(repo, g, opts);
}

const invoked = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`orchestrator-kit-migrate failed: ${e?.stack ?? e}`);
    process.exitCode = 1;
  }
}
