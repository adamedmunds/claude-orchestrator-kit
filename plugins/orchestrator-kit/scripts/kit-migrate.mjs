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
//   orchestrator-kit-migrate commit [--apply --expect <id>]
//       Shows what the migration's one commit would hold, or makes it (again:
//       amends it). Only the migration's files: never the owner's untracked
//       files from before, this machine's own files, or anything else staged.
//   orchestrator-kit-migrate rollback [--apply --expect <id>]
//       Shows, or does, the undo: a revert of the migration's commit on a new
//       branch, and the files git never had (the config and project file in
//       just-for-me mode) removed, and the ones it changed put back.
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
import { CONFIG_REL, GUIDE_REL, oldKitFiles, PROJECT_REL, setupProblems } from "./kit-init.mjs";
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
       orchestrator-kit-migrate commit [--apply --expect <id>]
       orchestrator-kit-migrate rollback [--apply --expect <id>]`;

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

// The open PRs, from gh: { prs: [{ number, branch }], forks } or { error }.
// A PR from a fork is left out (its branch isn't in this repo, so no push
// here reaches it), and listed in `forks`.
export function openPrs(root) {
  const script = process.env.ORCH_KIT_GH_SCRIPT;
  const args = ["pr", "list", "--state", "open", "--json", "number,headRefName,isCrossRepository", "--limit", "1000"];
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
  const all = list.filter((p) => !seen.has(p.number) && seen.add(p.number)).sort((a, b) => a.number - b.number);
  return {
    prs: all.filter((p) => p.isCrossRepository !== true).map((p) => ({ number: p.number, branch: p.headRefName })),
    forks: all.filter((p) => p.isCrossRepository === true).map((p) => ({ number: p.number, branch: p.headRefName })),
  };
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
  // The version the most files match; a tie goes to the earliest (a later
  // version only counts once a file it changed matches).
  let best = kit.versions.length - 1;
  let bestScore = -1;
  kit.versions.forEach((v, i) => {
    const score = present.filter((f) => v.files[f.kitRel] === textHash(f.text)).length;
    if (score > bestScore) [best, bestScore] = [i, score];
  });

  for (const f of present) {
    const versions = versionsOf(f.kitRel);
    const exact = versions.find((v) => v.hash === textHash(f.text));
    if (exact) {
      f.status = "unchanged";
      f.version = exact.versions.includes(best) ? best : exact.versions.at(-1);
      f.baseText = exact.text;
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
    f.baseText = pick.v.text;
    f.version = pick.v.versions.includes(best) ? best : pick.v.versions.at(-1);
    f.diff = pick.diff;
  }
  const missing = Object.keys(kit.versions[best].files).filter((k) => k !== WORKFLOW && !present.some((f) => f.kitRel === k));
  return { files: present, best, missing };
}

// A lineDiff's hunks: [{ before, after, lead, trail, atStart, atEnd }]:
// the hunk's lines as the kit had them and as the repo has them, each with
// its context lines; the context before the first change and after the
// last; and whether it starts at the file's first line or ends at its last
// ("  ..." marks the lines left out between and around hunks).
export function diffHunks(d) {
  const hunks = [];
  let cur = null;
  const rows = d.split("\n");
  rows.forEach((line, i) => {
    if (line === "  ...") {
      if (cur) cur.atEnd = false;
      cur = null;
      return;
    }
    if (!cur) hunks.push((cur = { before: [], after: [], ops: [], atStart: i === 0, atEnd: true }));
    const [op, text] = [line.slice(0, 1), line.slice(2)];
    cur.ops.push([op, text]);
    if (op !== "+") cur.before.push(text);
    if (op !== "-") cur.after.push(text);
  });
  for (const h of hunks) {
    const first = h.ops.findIndex(([op]) => op !== " ");
    const last = h.ops.length - 1 - [...h.ops].reverse().findIndex(([op]) => op !== " ");
    h.lead = h.ops.slice(0, Math.max(first, 0)).map(([, t]) => t);
    h.trail = h.ops.slice(last + 1).map(([, t]) => t);
    delete h.ops;
  }
  return hunks.filter((h) => h.before.join("\n") !== h.after.join("\n"));
}
// Whether `lines` appear in `text`'s lines one after another (trailing
// spaces ignored).
function hasRun(textLines, lines) {
  const t = textLines.map((l) => l.trimEnd());
  const want = lines.map((l) => l.trimEnd());
  if (!want.length) return true;
  for (let i = 0; i + want.length <= t.length; i++) if (want.every((l, k) => t[i + k] === l)) return true;
  return false;
}

// What to recommend for a changed code file (agent, hook, worktree script),
// by comparing the change with the plugin's version of the file: "drop" only
// when the plugin has every changed hunk as the repo has it, in order with
// its context lines, and no longer has the hunk as the kit shipped it.
// Anything less is "decide".
export function codeRecommendation(f) {
  const counterpart = pluginCounterpart(f.rel);
  const pluginFile = counterpart && path.join(plugin, ...counterpart.split("/"));
  if (!pluginFile || !fs.existsSync(pluginFile)) return { rec: "decide", why: "The plugin has no file of that name" };
  if (pluginHasChange(fs.readFileSync(pluginFile, "utf8"), f.diff))
    return { rec: "drop", why: `The plugin's ${counterpart} already has this change, with the same lines around it` };
  return { rec: "decide", why: `The plugin's ${counterpart} doesn't have this change as it is here` };
}
// Whether `pluginText` has every hunk of `diff` (a lineDiff) as changed, its
// lines together and in order, and none of them as it was before. A hunk at
// the file's start or end must be at the same edge of the plugin's file,
// and each side of it that isn't at an edge needs a context line with
// something in it besides brackets and punctuation (a lone "}" matches
// anywhere).
const TRIVIAL = /^[\s{}()[\];,]*$/;
export function pluginHasChange(pluginText, diff) {
  const pluginLines = normalize(pluginText).replace(/\n$/, "").split("\n");
  const hunks = diffHunks(diff);
  const at = (lines, i) => lines.every((l, k) => pluginLines[i + k]?.trimEnd() === l.trimEnd());
  const placed = (h) => {
    if (h.atStart && h.atEnd) return h.after.length === pluginLines.length && at(h.after, 0);
    if (h.atStart) return at(h.after, 0);
    if (h.atEnd) return at(h.after, pluginLines.length - h.after.length);
    return hasRun(pluginLines, h.after);
  };
  const anchored = (h) => (h.atStart || h.lead.some((l) => !TRIVIAL.test(l))) && (h.atEnd || h.trail.some((l) => !TRIVIAL.test(l)));
  return hunks.length > 0 && hunks.every((h) => anchored(h) && placed(h) && !hasRun(pluginLines, h.before));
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

// Headings in the CLAUDE files that look like the old section's but aren't
// "## Agent workflow" exactly: ["CLAUDE.md:12: ### Agent Workflow"].
function nearWorkflowHeadings(root) {
  const out = [];
  for (const rel of CLAUDE_FILES) {
    const read = readTextFile(abs(root, rel));
    if (!read.exists || read.error) continue;
    read.body.split(/\r?\n/).forEach((l, i) => {
      if (/^#{1,6}\s.*(agent\s*workflow|workflow facts)/i.test(l)) out.push(`${rel}:${i + 1}: ${l.trim()}`);
    });
  }
  return out;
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

// Values the repo changed in the kit's own settings entries (the hook
// wiring, the Fable modelSettings, the plugin switches), against the kit
// version `base` (its settings.json data). The migration removes or moves
// these entries, so each change needs a decision. [{ what, now }]
export function kitSettingsChanges(data, base) {
  const out = [];
  const handlers = (s) => {
    const list = [];
    for (const [event, groups] of Object.entries(isObject(s?.hooks) ? s.hooks : {}))
      for (const g of Array.isArray(groups) ? groups : [])
        for (const h of Array.isArray(g?.hooks) ? g.hooks : [])
          if (typeof h?.command === "string" && OLD_WIRING.test(h.command)) list.push({ event, matcher: g.matcher, h, script: OLD_WIRING.exec(h.command)[1] });
    return list;
  };
  const kitHandlers = handlers(base);
  for (const mine of handlers(data)) {
    const kitOne = kitHandlers.find((k) => k.event === mine.event && k.script === mine.script);
    const name = `the ${mine.event} hook running .claude/hooks/${mine.script}`;
    if (!kitOne) {
      out.push({ what: `${name} isn't wired that way in the kit`, field: null });
      continue;
    }
    if (JSON.stringify(mine.matcher) !== JSON.stringify(kitOne.matcher))
      out.push({ what: `${name} has matcher ${JSON.stringify(mine.matcher)} (the kit's was ${JSON.stringify(kitOne.matcher)})`, field: "matcher", script: mine.script, event: mine.event });
    for (const k of new Set([...Object.keys(mine.h), ...Object.keys(kitOne.h)]))
      if (k !== "command" && JSON.stringify(mine.h[k]) !== JSON.stringify(kitOne.h[k]))
        out.push({ what: `${name} has ${k} ${JSON.stringify(mine.h[k]) ?? "removed"} (the kit's was ${JSON.stringify(kitOne.h[k]) ?? "unset"})`, field: k, script: mine.script, event: mine.event });
  }
  const models = isObject(base?.modelSettings) ? base.modelSettings : {};
  for (const [m, v] of Object.entries(models)) {
    const mineV = isObject(data?.modelSettings) ? data.modelSettings[m] : undefined;
    if (mineV !== undefined && JSON.stringify(mineV) !== JSON.stringify(v))
      out.push({ what: `modelSettings["${m}"] is ${JSON.stringify(mineV)} (the kit's was ${JSON.stringify(v)})`, field: "modelSettings" });
  }
  for (const [p, v] of Object.entries(isObject(base?.enabledPlugins) ? base.enabledPlugins : {})) {
    const mineV = isObject(data?.enabledPlugins) ? data.enabledPlugins[p] : undefined;
    if (mineV !== undefined && mineV !== v) out.push({ what: `enabledPlugins["${p}"] is ${JSON.stringify(mineV)} (the kit's was ${JSON.stringify(v)})`, field: "enabledPlugins" });
  }
  return out;
}

// What the plugin's hooks.json has for one of the old kit's hook scripts:
// "timeout 1200" and so on, in a few words, or null.
function pluginHookWords(script, field) {
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
    for (const groups of Object.values(hooks))
      for (const g of groups)
        for (const h of g.hooks ?? [])
          if (String(h.command).includes(`/hooks/${script}`)) return field === "matcher" ? `matcher ${JSON.stringify(g.matcher)}` : `${field} ${JSON.stringify(h[field]) ?? "unset"}`;
  } catch {}
  return null;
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
  // Kept hooks that import one of the kit's modules, which go.
  const settingsText = readTextFile(abs(root, SETTINGS)).text ?? "";
  const hookImports = [];
  for (const f of strangers.filter((x) => !guardLike.includes(x) && /\.(m?js|cjs|ts)$/.test(x))) {
    let text = "";
    try {
      text = fs.readFileSync(abs(root, `.claude/hooks/${f}`), "utf8");
    } catch {}
    const imports = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']\.\/([^"'/]+)["']/g)].map((m) => m[1]).filter((i) => kitHookNames.has(i));
    if (imports.length) hookImports.push({ rel: `.claude/hooks/${f}`, imports: [...new Set(imports)], wired: settingsText.includes(`hooks/${f}`) });
  }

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
  if (pkg.error) {
    // kit-init's checks below say so.
  } else if (pkg.exists && isObject(pkg.data.scripts) && typeof pkg.data.scripts.wt === "string" && /scripts\/worktree\.mjs/.test(pkg.data.scripts.wt)) {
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
  // kit-init's own checks, so a plan never stops part way through --apply
  // on something kit-init would refuse.
  for (const p of setupProblems(root, mode, { acceptance: newConfig.acceptance }).problems) if (!problems.includes(p)) problems.push(p);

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
    report: { copy, oldRead, oldConfig, newConfig, settingsWords, wtScript, extraAgents, section, facts, legacyPrs, startBranch, remove, edits, configText, hookImports, forks: gh.forks ?? [] },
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
  // Settings: values changed in the kit's own entries, which go.
  for (const f of copy.files.filter((x) => x.kitRel === SETTINGS)) {
    let data = null;
    let base = null;
    try {
      data = JSON.parse(f.text);
      base = JSON.parse(f.baseText);
    } catch {}
    if (!data || !base) continue;
    for (const c of kitSettingsChanges(data, base)) {
      let why;
      if (c.field === "modelSettings")
        why = `Machine setup sets the Fable effort in each person's user settings now (effortLevel "high"), and the migration removes the repo's value. Bringing it in means changing machine setup`;
      else if (c.field === "enabledPlugins")
        why = `The kit lists the plugin in conflictingPlugins, and /kit-init switches it off. To keep it on, take it out of conflictingPlugins in ${CONFIG_REL} after the migration`;
      else
        why = `The plugin's hooks/hooks.json wires this hook now${c.script && pluginHookWords(c.script, c.field ?? "timeout") ? ` (${pluginHookWords(c.script, c.field ?? "timeout")})` : ""}, and the migration removes the repo's wiring`;
      out.push({ what: `${f.rel}: ${c.what}`, rec: "decide: bring into the plugin, or drop", why });
    }
  }
  // Settings: what the repo added stays.
  for (const [rel, words] of Object.entries(settingsWords))
    for (const k of words.own) out.push({ what: `${rel}: ${k}`, rec: "keep as repo config", why: `It stays in ${rel}` });
  // The repo's own hooks that import a kit module the migration removes.
  for (const h of report.hookImports ?? [])
    out.push({
      what: `${h.rel}: the repo's own hook, kept, imports ${h.imports.map((i) => `./${i}`).join(", ")}, which the migration removes`,
      rec: "decide: bring into the plugin, or drop",
      why: `Once ${h.imports.join(", ")} ${h.imports.length > 1 ? "are" : "is"} gone the hook fails to load${h.wired ? `, and ${SETTINGS} still runs it` : ""}. Bring what it does into the plugin, or remove the hook (and its wiring), before migrating`,
    });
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
  } else {
    const near = nearWorkflowHeadings(root);
    if (near.length)
      console.log(
        `\nOld workflow section: not found under a "## Agent workflow" heading, so nothing is carried from it. These headings look like it:\n${near.map((n) => `  ${n}`).join("\n")}\n  Ask the owner whether one of them is the old section; its facts then go into the project file and the guide by hand.`,
      );
    else console.log(`\nOld workflow section: none found in ${CLAUDE_FILES.join(", ")}.`);
  }

  for (const n of notes) console.log(`\nNote: ${n}`);

  if (problems.length) {
    console.log(`\nStopped. Nothing was written:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return;
  }

  console.log(`\nWhat the migration does, on a new branch ${plan.branch} from ${report.startBranch ?? "HEAD"} (mode: ${opts.mode === "just-me" ? "just for me" : "whole repo"}; proof pages: ${opts.proofPages}):`);
  console.log(`  write   ${CONFIG_REL}:\n${indent(report.configText.trimEnd(), "          ")}`);
  console.log(`          legacyPrs: ${report.legacyPrs.length ? report.legacyPrs.map((p) => `#${p.number} ${p.branch}`).join(", ") : "none (no open PRs)"}`);
  if (report.forks.length) console.log(`          left out, as PRs from forks (no push to this repo reaches their branches): ${report.forks.map((p) => `#${p.number} ${p.branch}`).join(", ")}`);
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
      `\nNote: the old kit is committed here, so teammates use it today. Once this is merged it's gone for them too, and in just-for-me mode the new config stays on this machine. Whole-repo mode keeps the kit on for everyone. In just-for-me mode the config isn't committed, so a plain revert leaves it, and the plugin on: roll back with orchestrator-kit-migrate rollback, which removes it.`,
    );
  console.log(`\nPlan: ${id}`);
  console.log(
    `To make exactly these changes: orchestrator-kit-migrate --apply --expect ${id} --mode ${opts.mode} --proof-pages ${opts.proofPages}${opts.branch !== DEFAULT_BRANCH ? ` --branch ${opts.branch}` : ""}`,
  );
}

// --- what changed --------------------------------------------------------------------

// Where the migration (and kit-init) write. Untracked files here, ignored
// ones included, are either the owner's from before or the migration's.
const SCOPE = ["acceptance", ".claude", "scripts", "package.json", "package-lock.json", ".gitignore", ...CLAUDE_FILES];

// Untracked files under SCOPE (ignored ones too): { rel: content hash },
// or null when git doesn't answer.
function untrackedFiles(root) {
  const r = spawnSync("git", ["ls-files", "--others", "-z", "--", ...SCOPE], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const out = {};
  for (const rel of r.stdout.split("\0").filter(Boolean)) {
    try {
      out[rel] = sha(fs.readFileSync(abs(root, rel)));
    } catch {}
  }
  return out;
}

// What changed in the checkout since commit `start`, with `before` the
// untracked files then (untrackedFiles):
// { created, changed: tracked files changed, deleted: tracked files gone,
//   changedUntracked, deletedUntracked }, each a sorted list of paths.
function changesSince(root, start, before) {
  const now = untrackedFiles(root) ?? {};
  const r = spawnSync("git", ["diff", "--name-status", "--no-renames", "-z", start, "--"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const parts = r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
  const changed = [];
  const deleted = [];
  for (let i = 0; i + 1 < parts.length; i += 2) (parts[i] === "D" ? deleted : changed).push(parts[i + 1]);
  return {
    created: Object.keys(now).filter((p) => !(p in before)).sort(),
    changed: changed.sort(),
    deleted: deleted.sort(),
    changedUntracked: Object.keys(before).filter((p) => p in now && now[p] !== before[p]).sort(),
    deletedUntracked: Object.keys(before).filter((p) => !(p in now)).sort(),
  };
}

// The steps that put the checkout back as it was before `changes`, in words.
export function undoSteps(c, { start, startBranch, branch, backups }) {
  const steps = [];
  if (c.created.length) steps.push(`delete the files it created:\n${c.created.map((p) => `      ${p}`).join("\n")}`);
  if (c.changed.length || c.deleted.length)
    steps.push(`git restore --source=${start.slice(0, 12)} --staged --worktree -- ${[...c.changed, ...c.deleted].join(" ")}`);
  for (const p of [...c.changedUntracked, ...c.deletedUntracked])
    steps.push(backups[p] ? `put back ${p} from its copy, ${backups[p]}` : `${p} changed and git can't restore it (no copy was made)`);
  if (branch) steps.push(`git switch ${startBranch ?? "-"}`, `git branch -D ${branch}`);
  return steps;
}

const statePath = (gitDir) => path.join(gitDir, STATE);
const readState = (gitDir) => (fs.existsSync(statePath(gitDir)) ? JSON.parse(fs.readFileSync(statePath(gitDir), "utf8")) : null);
const writeState = (gitDir, state) => fs.writeFileSync(statePath(gitDir), `${JSON.stringify(state, null, 2)}\n`);

// A backup folder for this run, made on first use, in the git folder (git
// never shows it; a copy of settings.local.json can hold tokens).
function backupMaker(root, commonDir) {
  let run = null;
  const made = {};
  const backup = (rel) => {
    const tracked = git(["ls-files", "--error-unmatch", "--", rel], root) !== null;
    const clean = tracked && spawnSync("git", ["diff", "--quiet", "HEAD", "--", rel], { cwd: root }).status === 0;
    if (clean || !exists(root, rel)) return null;
    if (!run) {
      const base = path.join(commonDir, "orchestrator-kit-backups", timestamp());
      run = base;
      for (let i = 2; fs.existsSync(run); i++) run = `${base}-${i}`;
    }
    const to = path.join(run, ...rel.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(abs(root, rel), to);
    made[rel] = to;
    return to;
  };
  // A copy of `rel` as it is now, under `label` in the same run folder,
  // whatever git knows of it. Returns its path, or null if there's no file.
  const keep = (rel, label) => {
    if (!exists(root, rel)) return null;
    if (!run) {
      const base = path.join(commonDir, "orchestrator-kit-backups", timestamp());
      run = base;
      for (let i = 2; fs.existsSync(run); i++) run = `${base}-${i}`;
    }
    const to = path.join(run, label, ...rel.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(abs(root, rel), to);
    return to;
  };
  return { backup, made, keep, dir: () => run };
}

// What the migration left in the untracked files it changed or made that
// rollback may change again (the config, the project file, and files it
// edited): { rel: { hash, copy } }, so rollback can tell later edits apart.
function leftByMigration(root, applied, keep) {
  const out = {};
  const kitOwn = (rel) => rel === CONFIG_REL || rel.startsWith(`${path.posix.dirname(PROJECT_REL)}/`);
  for (const rel of [...(applied.changedUntracked ?? []), ...(applied.created ?? []).filter(kitOwn)]) {
    const copy = keep(rel, "after-migration");
    if (copy) out[rel] = { hash: sha(fs.readFileSync(copy)), copy };
  }
  return out;
}

// --- apply -------------------------------------------------------------------------

function apply(repo, g, opts) {
  const { root, commonDir, gitDir } = repo;
  const { report, plan } = g;
  const before = untrackedFiles(root);
  if (!before) return fail("git ls-files failed here. Nothing was written.");
  const { backup, made: backups, keep } = backupMaker(root, commonDir);
  // Untracked files kit-init may rewrite get a copy too.
  for (const rel of [LOCAL_SETTINGS]) if (rel in before) backup(rel);
  const done = [];
  const say = (what) => done.push(what);
  const stopped = (msg) => {
    const c = changesSince(root, plan.head, before);
    const steps = undoSteps(c, { start: plan.head, startBranch: report.startBranch, branch: plan.branch, backups });
    console.error(
      `${msg}\n\nStopped part way, on branch ${plan.branch}. Done so far:\n${done.map((d) => `  - ${d}`).join("\n") || "  - nothing"}\n\nTo put the repo back as it was:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`,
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
      say(`${e.after === null ? "removed" : "updated"} ${e.rel}${saved ? ` (copy: ${saved})` : ""}`);
    }
    // 4. The old copies.
    for (const rel of report.remove) {
      const saved = backup(rel);
      fs.rmSync(abs(root, rel));
      say(`removed ${rel}${saved ? ` (copy: ${saved})` : ""}`);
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
  try {
    for (const file of ["project", "guide"]) {
      const rel = file === "project" ? PROJECT_REL : `${GUIDE_REL}/SKILL.md`;
      const read = readTextFile(abs(root, rel));
      if (!read.exists || read.error) continue;
      let text = read.text;
      const items = [...(report.facts?.carry ?? []).filter((c) => c.file === file)];
      if (file === "project") items.unshift({ heading: "Notes folder", value: `\`${report.newConfig.notesDir ?? DEFAULTS.notesDir}\` (\`notesDir\` in \`${CONFIG_REL}\`)`, label: "notesDir" });
      // Facts for the same heading go together.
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
  } catch (e) {
    return stopped(e instanceof LinkError || e instanceof WriteError ? e.message : `orchestrator-kit-migrate failed: ${e?.stack ?? e}`);
  }

  // The state, for claude-md, commit and rollback: what this run changed,
  // and the untracked files that were there before it (the owner's).
  const applied = changesSince(root, plan.head, before);
  writeState(gitDir, {
    branch: plan.branch,
    start: plan.head,
    startBranch: report.startBranch,
    mode: opts.mode,
    before,
    applied,
    backups,
    left: leftByMigration(root, applied, keep),
    claudeMd: null,
    claudeSection: null,
    commit: null,
  });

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
  6. orchestrator-kit-migrate commit shows what one commit on ${plan.branch} would hold; with --apply --expect <id>, on the owner's yes, it makes it.`);
  return 0;
}

// --- claude-md ------------------------------------------------------------------------

function claudeMd(repo, args) {
  const { root, gitDir, commonDir } = repo;
  const state = readState(gitDir);
  if (!state) return fail("Run the migration first (orchestrator-kit-migrate, then --apply): the section's facts are carried over before it can go.");
  const section = workflowSection(root);
  if (!section) {
    console.log(`No old workflow section (## Agent workflow) in ${CLAUDE_FILES.join(", ")}. Nothing to remove.`);
    return 0;
  }
  const tracked = git(["ls-files", "--error-unmatch", "--", section.rel], root) !== null;
  const after = withoutSection(section);
  const id = sha(`${section.rel}\0${section.read.text}\0${after}`);
  if (!args.apply) {
    console.log(`The old workflow section in ${section.rel} (lines ${section.start + 1}-${section.end}). Removing it would change ${section.rel} like this:\n`);
    console.log(lineDiff(section.read.text, after));
    console.log(
      `\n${section.rel} shapes every Claude session in this repo, not only the kit's. Remove the section only on the owner's yes; if they say no, it stays and the kit doesn't rely on it.${tracked ? "" : `\ngit doesn't track ${section.rel}, so the change isn't committed: a copy of the file as it is now is kept first, and rollback puts it back.`}\nTo make exactly this change: orchestrator-kit-migrate claude-md --apply --expect ${id}`,
    );
    return 0;
  }
  if (args.expect !== id)
    return fail(`Refusing to change ${section.rel}: it changed since the diff was shown, or the id is wrong (id ${id}, expected ${args.expect ?? "none"}). Show the diff again (orchestrator-kit-migrate claude-md) and ask again. Nothing was written.`);
  if (findLink(abs(root, section.rel), root)) return fail(`${section.rel} is a symlink or junction; the kit never writes through one.`);
  // A copy first when git can't restore it (an untracked CLAUDE.local.md).
  const saved = backupMaker(root, commonDir).backup(section.rel);
  // The one place the kit writes CLAUDE.md: the owner approved this exact change.
  safeWrite(abs(root, section.rel), after, { stopAt: root });
  state.claudeMd = section.rel;
  if (saved) {
    state.backups = { ...state.backups, [section.rel]: saved };
    // What rollback needs to put the section back into a file that has
    // changed since: the section, and the line it came after.
    const removed = section.lines.slice(section.start, section.end);
    while (removed.length && removed.at(-1).trim() === "") removed.pop();
    state.claudeSection = { rel: section.rel, lines: removed, ...sectionPlace(section.lines, section.start, section.end), afterHash: sha(fs.readFileSync(abs(root, section.rel))) };
  }
  writeState(gitDir, state);
  console.log(
    `Removed the old workflow section from ${section.rel}. ${tracked ? "The migration's commit includes it." : `git doesn't track ${section.rel}, so it isn't committed. A copy of it as it was is in ${saved}; rollback puts it back.`}`,
  );
  return 0;
}

// --- commit ---------------------------------------------------------------------------

// What the migration's commit holds: { add, rm, left, mine } (paths), from
// what --apply changed, what the later steps (the guide, Playwright, the
// CLAUDE.md section) changed where they work, never the owner's untracked
// files from before, nor this machine's own files.
function commitPlan(root, state) {
  const c = changesSince(root, state.start, state.before);
  const ignored = (rel) => spawnSync("git", ["check-ignore", "-q", "--no-index", "--", rel], { cwd: root }).status === 0;
  const under = (rel, dir) => rel === dir || rel.startsWith(`${dir}/`);
  const machineOnly = (rel) =>
    rel === LOCAL_SETTINGS || (state.mode === "just-me" && (rel === CONFIG_REL || under(rel, path.posix.dirname(PROJECT_REL)))) || (CLAUDE_FILES.includes(rel) && rel !== state.claudeMd);
  // Committed even when git ignores them (the old kit's .gitignore hides .claude/).
  const forced = (rel) => under(rel, GUIDE_REL) || (state.mode === "whole-repo" && [CONFIG_REL, SETTINGS].includes(rel)) || (state.mode === "whole-repo" && under(rel, path.posix.dirname(PROJECT_REL)));
  const applied = new Set([...(state.applied?.created ?? []), ...(state.applied?.changed ?? []), ...(state.applied?.deleted ?? [])]);
  const followUp = (rel) =>
    under(rel, GUIDE_REL) || under(rel, "acceptance") || ["package.json", "package-lock.json", "scripts/verify.mjs", ".gitignore", SETTINGS].includes(rel) || rel === state.claudeMd;
  const add = [];
  const rm = [];
  const left = [];
  // Untracked files the migration made: this machine's stay out, and ignored
  // ones go in only where the kit means them to be committed.
  for (const rel of c.created) {
    if (machineOnly(rel)) continue;
    ((applied.has(rel) || followUp(rel)) && (!ignored(rel) || forced(rel)) ? add : left).push(rel);
  }
  // Tracked files the migration changed or removed always go in, ignored or
  // not: with .claude/ ignored (the old kit force-added), the settings change
  // that unwires the removed hooks must go in with the removal.
  for (const rel of c.changed) (applied.has(rel) || followUp(rel) ? add : left).push(rel);
  for (const rel of c.deleted) (applied.has(rel) || followUp(rel) ? rm : left).push(rel);
  const mine = Object.keys(state.before).filter((rel) => exists(root, rel));
  // Removed files that the settings.json being committed still runs.
  let settingsText = "";
  if (add.includes(SETTINGS)) settingsText = readTextFile(abs(root, SETTINGS)).text ?? "";
  else if (!rm.includes(SETTINGS)) settingsText = git(["show", `HEAD:${SETTINGS}`], root) ?? "";
  const commands = settingsCommands(settingsText).join("\n");
  const pattern = (rel) => new RegExp(rel.split("/").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+"));
  const dangling = rm.filter((rel) => pattern(rel).test(commands));
  return { add: add.sort(), rm: rm.sort(), left: left.sort(), mine, dangling };
}

// The commands a settings file runs: every `command` (hooks, statusLine
// and the like) and the helper scripts Claude Code runs (apiKeyHelper,
// awsAuthRefresh, awsCredentialExport, otelHeadersHelper). Permission rules
// only name files; they run nothing. Text that isn't JSON counts whole, so
// the check stays on the safe side.
export function settingsCommands(text) {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^﻿/, ""));
  } catch {
    return text ? [String(text)] : [];
  }
  const out = [];
  const walk = (v, key) => {
    if (key === "permissions") return;
    if (typeof v === "string") {
      if (key === "command" || /^(apiKeyHelper|awsAuthRefresh|awsCredentialExport|otelHeadersHelper)$/.test(key ?? "")) out.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(data, null);
  return out;
}

const danglingWords = (list) =>
  `the commit removes ${list.join(", ")}, but the ${SETTINGS} it commits still runs ${list.length > 1 ? "them" : "it"}: teammates' hooks would fail on every tool call. ${SETTINGS} must lose that wiring in the same commit; check it (git diff -- ${SETTINGS}).`;

function commit(repo, args) {
  const { root, gitDir } = repo;
  const state = readState(gitDir);
  if (!state) return fail("No migration to commit here: run orchestrator-kit-migrate, then --apply, first.");
  const current = git(["branch", "--show-current"], root);
  if (current !== state.branch) return fail(`The migration is on ${state.branch}, but ${current || "a detached HEAD"} is checked out. Switch to ${state.branch} first.`);
  const head = git(["rev-parse", "HEAD"], root);
  let amend = false;
  if (head !== state.start) {
    if (state.commit === head && git(["rev-parse", "HEAD^"], root) === state.start) amend = true;
    else return fail(`${state.branch} has commits since the migration started that aren't its own commit. Commit the migration by hand, as one commit.`);
  }
  const p = commitPlan(root, state);
  const paths = [...p.add, ...p.rm];
  const id = sha(JSON.stringify({ head, amend, add: p.add.map((rel) => [rel, sha(fs.readFileSync(abs(root, rel)))]), rm: p.rm }));
  // Anything staged that isn't the migration's: refuse, never sweep it in.
  const staged = (git(["diff", "--cached", "--name-only", "-z", "HEAD"], root) ?? "").split("\0").filter(Boolean);
  const foreign = staged.filter((rel) => !paths.includes(rel));
  const leftWords = () =>
    [
      p.left.length && `Changed since the migration started, but not the migration's:\n${p.left.map((rel) => `    ${rel}`).join("\n")}`,
      p.mine.length && `Untracked files that were there before the migration (yours):\n${p.mine.map((rel) => `    ${rel}`).join("\n")}`,
    ].filter(Boolean);

  if (!args.apply) {
    console.log(`The migration's commit, ${amend ? "amending" : "on"} ${state.branch}, would hold:\n`);
    for (const rel of p.add) console.log(`  ${exists(root, rel) && git(["ls-files", "--error-unmatch", "--", rel], root) !== null ? "change" : "add   "}  ${rel}`);
    for (const rel of p.rm) console.log(`  remove  ${rel}`);
    if (!paths.length) console.log("  nothing");
    const lw = leftWords();
    if (lw.length) console.log(`\nNot in the commit:\n  ${lw.join("\n  ")}`);
    if (foreign.length) console.log(`\nStaged, and not the migration's (unstage them before committing):\n${foreign.map((rel) => `    ${rel}`).join("\n")}`);
    if (p.dangling.length) console.log(`\n${danglingWords(p.dangling)}`);
    console.log(`\nCommit: ${id}\nTo make exactly this commit: orchestrator-kit-migrate commit --apply --expect ${id}`);
    return 0;
  }
  if (args.expect !== id)
    return fail(`Refusing to commit: the files changed since the list was shown, or the id is wrong (id ${id}, expected ${args.expect ?? "none"}). Show it again (orchestrator-kit-migrate commit) and ask again. Nothing was committed.`);
  if (p.dangling.length) return fail(`Refusing to commit: ${danglingWords(p.dangling)} Nothing was committed.`);
  if (foreign.length)
    return fail(`Refusing to commit: these are staged and aren't the migration's:\n${foreign.map((rel) => `  ${rel}`).join("\n")}\nUnstage them (git restore --staged -- <file>) and run this again. Nothing was committed.`);
  if (!paths.length && !amend) return fail("Nothing to commit.");
  const run = (a) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  if (p.add.length) {
    const r = run(["add", "-f", "--", ...p.add]);
    if (r.status !== 0) return fail(`git add failed: ${firstLine(r.stderr)}`);
  }
  if (p.rm.length) {
    const r = run(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...p.rm]);
    if (r.status !== 0) return fail(`git rm failed: ${firstLine(r.stderr)}`);
  }
  const message = [
    "Migrate to the orchestrator-kit plugin",
    "",
    "Removes the old per-repo copy of the orchestrator kit (agents, hooks, hook",
    "wiring, the worktree script) and sets the repo up for the plugin. Made by",
    "/kit-migrate.",
    "",
    "Rolling back: orchestrator-kit-migrate rollback.",
  ].join("\n");
  // Only these paths, whatever else the index holds. A removal the commit
  // being amended already has isn't a path git knows any more.
  const spec = [...p.add, ...p.rm.filter((rel) => spawnSync("git", ["cat-file", "-e", `HEAD:${rel}`], { cwd: root }).status === 0)];
  const r = run(["commit", "-q", ...(amend ? ["--amend"] : []), "-m", message, ...(spec.length ? ["--", ...spec] : [])]);
  if (r.status !== 0) return fail(`git commit failed: ${firstLine(r.stderr) || firstLine(r.stdout)}`);
  state.commit = git(["rev-parse", "HEAD"], root);
  writeState(gitDir, state);
  console.log(`${amend ? "Amended" : "Committed"} the migration as ${state.commit.slice(0, 7)} on ${state.branch}.`);
  const lw = leftWords();
  if (lw.length) console.log(`\nNot in the commit (check none of it belongs there):\n  ${lw.join("\n  ")}`);
  console.log(`\nThe PR is the owner's to open: git push -u origin ${state.branch}, then gh pr create. Rolling back later: orchestrator-kit-migrate rollback.`);
  return 0;
}

// --- rollback -------------------------------------------------------------------------

// A JSON value with the migration's own change (`before` to `after`) undone
// in `now`, keeping everything changed since: where `now` still has the
// migration's value, it goes back to `before` (undefined: the key goes);
// where `now` differs, objects are undone key by key, and anything else is
// kept as it is and named in `conflicts`.
export function undoJson(before, after, now, at = "", conflicts = []) {
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  if (same(after, now)) return { value: structuredClone(before), conflicts };
  if (same(before, after)) return { value: now, conflicts };
  if ((before === undefined || isObject(before)) && (after === undefined || isObject(after)) && isObject(now)) {
    const out = {};
    for (const k of new Set([...Object.keys(now), ...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
      const r = undoJson(before?.[k], after?.[k], now[k], at ? `${at}.${k}` : k, conflicts);
      if (r.value !== undefined) out[k] = r.value;
    }
    return { value: out, conflicts };
  }
  conflicts.push(at || "the whole file");
  return { value: now, conflicts };
}

// Which lines of `lines` sit inside a code fence (``` or ~~~, CommonMark
// style: closed by a run of the same character at least as long).
function fencedLines(lines) {
  let open = null;
  return lines.map((line) => {
    if (!open) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
        open = { ch: m[1][0], n: m[1].length };
        return true;
      }
      return false;
    }
    const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (m && m[1][0] === open.ch && m[1].length >= open.n) open = null;
    return true;
  });
}

// Where the section stood, recorded when claude-md removes it: the line it
// came after (`anchor`), which of that line's copies it was (`anchorNth`,
// from 1, outside code fences), and the first line with text after it
// (`next`), or null.
export function sectionPlace(lines, start, end) {
  const fenced = fencedLines(lines);
  let a = start - 1;
  while (a >= 0 && (lines[a].trim() === "" || fenced[a])) a--;
  const anchor = a >= 0 ? lines[a] : null;
  const anchorNth = anchor === null ? 0 : lines.slice(0, a + 1).filter((l, i) => l === anchor && !fenced[i]).length;
  const next = lines.slice(end).find((l) => l.trim() !== "") ?? null;
  return { anchor, anchorNth, next };
}

// The heading text of a section heading, lower case: "## Agent Workflow" ->
// "agent workflow".
const headingText = (l) => /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(l)?.[1].toLowerCase() ?? null;

// `text` with the removed workflow section (claudeSection: its lines and
// where it stood) put back: after the copy of the line it followed that has
// the same line after it, else that line's copy by count, else at the end.
// Never inside a code fence. { text, where }, or { text: null, why } when it
// isn't put back (the file has a section with that heading already).
export function reinsertSection(text, cs) {
  const BOM = String.fromCharCode(0xfeff);
  const bom = text.startsWith(BOM);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = (bom ? text.slice(1) : text).split(/\r?\n/);
  const fenced = fencedLines(lines);
  const heading = headingText(cs.lines[0] ?? "");
  const twin = lines.find((l, i) => !fenced[i] && heading && (headingText(l) ?? "").startsWith(heading));
  if (twin) return { text: null, why: `it has a section headed "${twin.trim()}" already, so a second copy isn't added` };
  const nextText = (i) => lines.slice(i + 1).find((l) => l.trim() !== "") ?? null;
  let where;
  let at;
  if (cs.anchor === null) {
    at = 0;
    where = "at the top, where it was";
  } else {
    const copies = lines.map((l, i) => (l === cs.anchor && !fenced[i] ? i : -1)).filter((i) => i >= 0);
    const byNext = cs.next !== undefined ? copies.filter((i) => nextText(i) === cs.next) : [];
    const pick = byNext.length === 1 ? byNext[0] : copies[(cs.anchorNth ?? 1) - 1] ?? (copies.length === 1 ? copies[0] : undefined);
    if (pick !== undefined) {
      at = pick + 1;
      where = `after the line it followed ("${cs.anchor.slice(0, 60)}")`;
    } else {
      at = lines.length && lines.at(-1) === "" ? lines.length - 1 : lines.length;
      where = "at the end (the line it followed is gone)";
    }
  }
  // Not inside a fence: past the end of the one `at` falls in.
  while (at < lines.length && fenced[at] && at > 0 && fenced[at - 1]) at++;
  // A blank line on each side where the neighbouring line has text.
  const insert = [...(at > 0 && lines[at - 1].trim() !== "" ? [""] : []), ...cs.lines, ...(at < lines.length && lines[at].trim() !== "" ? [""] : [])];
  lines.splice(at, 0, ...insert);
  return { text: `${bom ? BOM : ""}${lines.join(eol)}`, where };
}

// What rollback does to the files git never had, after the revert:
// [{ rel, kind: "delete" | "write" | "leave", text, note, diff }].
function rollbackActions(root, state, inCommit) {
  const actions = [];
  const tracked = (rel) => git(["ls-files", "--error-unmatch", "--", rel], root) !== null;
  const readNow = (rel) => (exists(root, rel) ? fs.readFileSync(abs(root, rel), "utf8") : null);
  const left = state.left ?? {};
  const kitOwn = (rel) => rel === CONFIG_REL || rel.startsWith(`${path.posix.dirname(PROJECT_REL)}/`);
  const handled = new Set();

  // The config and the project file: this machine's, never committed. Gone,
  // the plugin goes quiet. Changed since the migration: shown, and copied.
  for (const rel of Object.keys(left).filter(kitOwn)) {
    const now = readNow(rel);
    if (now === null || inCommit.has(rel) || tracked(rel)) continue;
    handled.add(rel);
    const changed = sha(Buffer.from(now)) !== left[rel].hash;
    // The copy of it as the migration left it can be gone (backups cleaned up).
    const afterCopy = left[rel].copy && fs.existsSync(left[rel].copy) ? fs.readFileSync(left[rel].copy, "utf8") : null;
    actions.push({
      rel,
      kind: "delete",
      note: !changed
        ? "this machine's, never committed; as the migration left it"
        : afterCopy === null
          ? "this machine's, never committed; CHANGED SINCE THE MIGRATION, and those changes go with it (the copy of it as the migration left it is gone, so no diff); a copy of it as it is now is kept"
          : "this machine's, never committed; CHANGED SINCE THE MIGRATION (below), and those changes go with it; a copy is kept",
      diff: changed && afterCopy !== null ? lineDiff(afterCopy, now) : null,
    });
  }

  // Untracked files the migration changed: back as they were before it
  // when unchanged since; otherwise only its own edits undone.
  for (const rel of state.applied?.changedUntracked ?? []) {
    if (handled.has(rel) || tracked(rel)) continue;
    handled.add(rel);
    const beforeCopy = state.backups?.[rel];
    const now = readNow(rel);
    if (!beforeCopy || !fs.existsSync(beforeCopy)) {
      actions.push({ rel, kind: "leave", note: "the migration changed it, but no copy from before was kept; left as it is" });
      continue;
    }
    const before = fs.readFileSync(beforeCopy, "utf8");
    if (now === null) {
      actions.push({ rel, kind: "write", text: before, note: "gone now; put back as it was before the migration" });
      continue;
    }
    if (sha(Buffer.from(now)) === left[rel]?.hash) {
      actions.push({ rel, kind: "write", text: before, note: "unchanged since the migration; put back as it was before it", diff: lineDiff(now, before) });
      continue;
    }
    const afterText = left[rel]?.copy && fs.existsSync(left[rel].copy) ? fs.readFileSync(left[rel].copy, "utf8") : null;
    if (rel.endsWith(".json") && afterText !== null) {
      try {
        const parse = (t) => JSON.parse(t.replace(/^﻿/, ""));
        const r = undoJson(parse(before), parse(afterText), parse(now));
        const text = formatJson(r.value, readJsonFile(abs(root, rel)));
        const kept = r.conflicts.length ? ` Changed by both, so left as they are now: ${r.conflicts.join(", ")}.` : "";
        if (text === now) actions.push({ rel, kind: "leave", note: `changed since the migration, and nothing of the migration's own edits is left to undo.${kept}` });
        else
          actions.push({
            rel,
            kind: "write",
            text,
            note: `changed since the migration: only the migration's own edits are undone, and the later changes are kept.${kept}`,
            diff: lineDiff(now, text),
          });
        continue;
      } catch {}
    }
    actions.push({ rel, kind: "leave", note: `changed since the migration; left as it is. Its copy from before the migration: ${beforeCopy}` });
  }

  // Untracked files the migration removed (the old installer's side file).
  for (const rel of state.applied?.deletedUntracked ?? []) {
    if (handled.has(rel)) continue;
    handled.add(rel);
    const beforeCopy = state.backups?.[rel];
    if (exists(root, rel)) actions.push({ rel, kind: "leave", note: "the migration removed it, and there's a new one now; left as it is" });
    else if (beforeCopy && fs.existsSync(beforeCopy)) actions.push({ rel, kind: "write", text: fs.readFileSync(beforeCopy, "utf8"), note: "the migration removed it; put back" });
  }

  // The old workflow section, removed from a file git doesn't track.
  const cs = state.claudeSection;
  if (cs && !handled.has(cs.rel) && !tracked(cs.rel)) {
    const now = readNow(cs.rel);
    const beforeCopy = state.backups?.[cs.rel];
    if (now === null) {
      if (beforeCopy && fs.existsSync(beforeCopy)) actions.push({ rel: cs.rel, kind: "write", text: fs.readFileSync(beforeCopy, "utf8"), note: "gone now; put back as it was before the migration" });
    } else if (sha(Buffer.from(now)) === cs.afterHash && beforeCopy && fs.existsSync(beforeCopy)) {
      const before = fs.readFileSync(beforeCopy, "utf8");
      actions.push({ rel: cs.rel, kind: "write", text: before, note: "unchanged since the migration; the old workflow section is put back", diff: lineDiff(now, before) });
    } else {
      const r = reinsertSection(now, cs);
      if (r.text === null) actions.push({ rel: cs.rel, kind: "leave", note: `the old workflow section isn't put back: ${r.why}. Its copy from before the migration: ${beforeCopy ?? "none kept"}` });
      else
        actions.push({
          rel: cs.rel,
          kind: "write",
          text: r.text,
          note: `changed since the migration: the old workflow section is put back ${r.where}, and the later changes are kept`,
          diff: lineDiff(now, r.text),
        });
    }
  }
  return actions;
}

// Undoing a migration whose commit is in HEAD's history: a revert of that
// commit on a new branch, then the files git never had dealt with (see
// rollbackActions). Every file it changes or deletes is copied first.
function rollback(repo, args) {
  const { root, gitDir, commonDir } = repo;
  const state = readState(gitDir);
  if (!state?.commit) return fail("No committed migration recorded here (orchestrator-kit-migrate commit). Revert the migration's commit by hand.");
  if (spawnSync("git", ["merge-base", "--is-ancestor", state.commit, "HEAD"], { cwd: root }).status !== 0)
    return fail(`The migration's commit ${state.commit.slice(0, 7)} isn't in this branch's history. Switch to the branch it was merged into, then run this again.`);
  // Already undone here: a revert of the migration's commit is in this history.
  const reverted = git(["log", "-F", `--grep=This reverts commit ${state.commit}`, "--format=%h %s", "HEAD"], root);
  if (reverted) {
    console.log(`Already rolled back: ${reverted.split(/\r?\n/)[0]} reverts the migration's commit ${state.commit.slice(0, 7)}. Nothing was changed.`);
    return 0;
  }
  const dirty = git(["status", "--porcelain=v1", "--untracked-files=no"], root);
  if (dirty) return fail(`Tracked files have uncommitted changes:\n${indent(dirty, "  ")}\nCommit or stash them first. Nothing was changed.`);
  const branch = `${state.branch}-rollback`;
  if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root) !== null) return fail(`The branch ${branch} already exists. Delete it first. Nothing was changed.`);
  const inCommit = new Set((git(["show", "--name-only", "--format=", "-z", state.commit], root) ?? "").split("\0").filter(Boolean));
  const actions = rollbackActions(root, state, inCommit);
  const current = (rel) => (exists(root, rel) ? sha(fs.readFileSync(abs(root, rel))) : null);
  // The id covers what each file is now and what it becomes.
  const id = sha(
    JSON.stringify({
      head: git(["rev-parse", "HEAD"], root),
      commit: state.commit,
      actions: actions.map((a) => [a.rel, a.kind, current(a.rel), a.text === undefined ? null : sha(a.text)]),
    }),
  );
  const from = git(["branch", "--show-current"], root) || "HEAD";
  const changes = actions.filter((a) => a.kind !== "leave");
  const describe = (a) => `${a.kind === "delete" ? "delete" : "rewrite"} ${a.rel}: ${a.note}${a.diff ? `\n${indent(a.diff, "        ")}` : ""}`;

  if (!args.apply) {
    console.log(`Rolling back the migration would:`);
    console.log(`  1. create the branch ${branch} from ${from}, and revert the migration's commit ${state.commit.slice(0, 7)} there (the old kit's files come back${state.mode === "whole-repo" ? ", the kit config goes" : ""})`);
    changes.forEach((a, i) => console.log(`  ${i + 2}. ${describe(a)}`));
    const leave = actions.filter((a) => a.kind === "leave");
    if (leave.length) console.log(`\nLeft as they are:\n${leave.map((a) => `  ${a.rel}: ${a.note}`).join("\n")}`);
    if (changes.length) console.log(`\nBefore any of these files is changed or deleted, a copy of it as it is now goes in ${path.join(commonDir, "orchestrator-kit-backups")}, in a folder for this run.`);
    console.log(`\nWithout ${CONFIG_REL}, the plugin's hooks do nothing in this repo, and the old kit's hooks run again.\nRollback: ${id}\nTo do exactly this: orchestrator-kit-migrate rollback --apply --expect ${id}`);
    return 0;
  }
  if (args.expect !== id)
    return fail(`Refusing to roll back: something changed since the steps were shown, or the id is wrong (id ${id}, expected ${args.expect ?? "none"}). Show them again (orchestrator-kit-migrate rollback) and ask again. Nothing was changed.`);
  const run = (a) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  let r = run(["switch", "-c", branch]);
  if (r.status !== 0) return fail(`Couldn't create the branch ${branch}: ${firstLine(r.stderr)}. Nothing was changed.`);
  r = run(["revert", "--no-edit", state.commit]);
  if (r.status !== 0) {
    run(["revert", "--abort"]);
    return fail(`git revert of ${state.commit.slice(0, 7)} failed (${firstLine(r.stderr) || firstLine(r.stdout)}), and was aborted. You're on ${branch}; nothing else was changed. Revert it by hand, resolving the conflicts.`);
  }
  // Copies first, all of them, before anything is changed.
  const { keep } = backupMaker(root, commonDir);
  const copies = {};
  for (const a of changes) copies[a.rel] = keep(a.rel, "before-rollback");
  const done = [];
  try {
    for (const a of changes) {
      if (a.kind === "delete") fs.rmSync(abs(root, a.rel), { force: true });
      else safeWrite(abs(root, a.rel), a.text, { stopAt: root });
      done.push(`${a.kind === "delete" ? "deleted" : "rewrote"} ${a.rel}${copies[a.rel] ? ` (copy of it as it was: ${copies[a.rel]})` : ""}`);
    }
  } catch (e) {
    return fail(`Rolled back part way (${e.message}). Done:\n${done.map((d) => `  ${d}`).join("\n") || "  only the revert"}\nCopies of each file as it was: ${Object.values(copies).filter(Boolean).join(", ") || "none"}`);
  }
  try {
    fs.rmdirSync(abs(root, path.posix.dirname(PROJECT_REL)));
  } catch {}
  console.log(`Rolled back, on ${branch}:\n  reverted the migration's commit ${state.commit.slice(0, 7)}${done.length ? `\n${done.map((d) => `  ${d}`).join("\n")}` : ""}\n\nThe PR is the owner's to open: git push -u origin ${branch}, then gh pr create.`);
  return 0;
}

// --- main -----------------------------------------------------------------------------

function fail(msg) {
  console.error(msg);
  return 1;
}

function main() {
  const argv = process.argv.slice(2);
  const sub = ["claude-md", "commit", "rollback"].includes(argv[0]) ? argv.shift() : null;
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
  if (sub && argv.some((a) => !["--apply", "--expect", opts.expect].includes(a))) return fail(`${sub} takes only --apply --expect <id>.\n${USAGE}`);

  const repo = repoAt(process.cwd());
  if (repo.error) return fail(repo.error);
  if (sub === "claude-md") return claudeMd(repo, opts);
  if (sub === "commit") return commit(repo, opts);
  if (sub === "rollback") return rollback(repo, opts);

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
