#!/usr/bin/env node
// Install the orchestrator kit into a project.
//
//   node install.mjs <project-path> [--force]
//
// Copies the agents, hooks, guard config, settings, and the verify and
// worktree scripts. Existing
// files are left alone unless --force is given; an existing settings.json is
// never overwritten (the kit's copy is written next to it to merge by hand).
// Prints the steps that need a human.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const force = args.includes("--force");
const target = args.find((a) => !a.startsWith("--"));
if (!target) {
  console.error("Usage: node install.mjs <project-path> [--force]");
  process.exit(1);
}
const root = path.resolve(target);
if (!fs.existsSync(root)) {
  console.error(`No such folder: ${root}`);
  process.exit(1);
}

const tpl = path.join(here, "template");
const copied = [];
const skipped = [];

function copy(rel) {
  const from = path.join(tpl, rel);
  const to = path.join(root, rel);
  if (fs.existsSync(to) && !force) {
    skipped.push(rel);
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  copied.push(rel);
}

for (const dir of [".claude/agents", ".claude/hooks"]) {
  for (const f of fs.readdirSync(path.join(tpl, dir))) copy(`${dir}/${f}`);
}
copy("scripts/verify.mjs");
copy("scripts/worktree.mjs");

const settingsTo = path.join(root, ".claude", "settings.json");
let settingsNote = "";
if (fs.existsSync(settingsTo)) {
  const side = path.join(root, ".claude", "settings.orchestrator.json");
  fs.copyFileSync(path.join(tpl, ".claude", "settings.json"), side);
  settingsNote = `.claude/settings.json already exists: merge .claude/settings.orchestrator.json into it (hooks, modelSettings, permissions.deny, enabledPlugins), then delete the side file.`;
} else {
  fs.copyFileSync(path.join(tpl, ".claude", "settings.json"), settingsTo);
  copied.push(".claude/settings.json");
}

// package.json scripts
let pkgNote = "";
const pkgPath = path.join(root, "package.json");
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.scripts ??= {};
  const added = [];
  if (!pkg.scripts.verify) (pkg.scripts.verify = "node scripts/verify.mjs"), added.push("verify");
  if (!pkg.scripts["verify:full"])
    (pkg.scripts["verify:full"] = "node scripts/verify.mjs --full"), added.push("verify:full");
  if (!pkg.scripts.wt) (pkg.scripts.wt = "node scripts/worktree.mjs"), added.push("wt");
  if (added.length) {
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    pkgNote = `Added npm scripts: ${added.join(", ")}.`;
  }
} else {
  pkgNote =
    "No package.json: set `verifyCommand` in .claude/hooks/guard-config.json to your project's check command, run worktrees with `node scripts/worktree.mjs` instead of `npm run wt --`, and set `worktreeSetup` (default `npm ci`).";
}

// .gitignore advice
const gi = path.join(root, ".gitignore");
const giText = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : "";
const giNotes = [];
if (/^\s*\/?\.claude\/?\s*$/m.test(giText))
  giNotes.push(
    "Your .gitignore ignores all of .claude/. To track the workflow, replace that line with:\n      **/.claude/*\n      !/.claude/agents/\n      !/.claude/hooks/\n      !/.claude/settings.json",
  );
if (!/docs\/agents/.test(giText)) giNotes.push("Add `docs/agents/` to .gitignore (briefs, ledgers, mockups stay local).");
// Ticket worktrees live in .claude/worktrees/; `**/.claude/*` (or `.claude/`) covers them.
const wtIgnored =
  spawnSync("git", ["check-ignore", "-q", "--no-index", ".claude/worktrees/x/y"], { cwd: root }).status === 0;
if (!wtIgnored)
  giNotes.push(
    "Ticket worktrees go in .claude/worktrees/, which must be gitignored. Ignoring the rest of .claude/ with\n      **/.claude/*\n      !/.claude/agents/\n      !/.claude/hooks/\n      !/.claude/settings.json\n    covers it; otherwise add `.claude/worktrees/`.",
  );

// Tools that scan the whole tree would also scan every worktree's copy of the code.
const toolNotes = [];
const hasEslint = fs.readdirSync(root).some((f) => /^eslint\.config\.(m?js|cjs|ts|mts)$/.test(f) || /^\.eslintrc/.test(f));
toolNotes.push(
  `${hasEslint ? "ESLint" : "If you lint (ESLint or other)"}: ignore the ticket worktrees, or lint in the main checkout covers their copies of the code too. ESLint flat config: add \`globalIgnores([".claude/worktrees/**"])\` (from "eslint/config") to the config array. Do the same for any other tool that globs the whole repo (test runners, formatters).`,
);
const di = path.join(root, ".dockerignore");
if (fs.existsSync(di) && !/^\s*\/?\.claude\/?\s*$/m.test(fs.readFileSync(di, "utf8")))
  toolNotes.push("Add `.claude` to .dockerignore, so worktrees and agent files stay out of the image build context.");

console.log(`\nInstalled into ${root}`);
if (copied.length) console.log(`  copied:  ${copied.join(", ")}`);
if (skipped.length) console.log(`  kept existing (use --force to overwrite): ${skipped.join(", ")}`);
console.log("\nNext steps:");
const steps = [
  "Edit scripts/verify.mjs: set the steps to your project's tests, types, lint (fast) and build/e2e (full: true).",
  "Edit .claude/hooks/guard-config.json: blockedCommands (the example blocks supabase db push/reset), protectedBranches, merge rules, notesDir, and for parallel tickets worktreeCopy (gitignored files a worktree needs, e.g. .env files), worktreeSetup (install commands), ticketPattern, branchPrefix, maxTickets.",
  `Paste ${path.join(here, "template", "CLAUDE.workflow.md")} into the project's CLAUDE.md and fill in the <values>.`,
  "Set the test account env vars named there in your OS (not in a .env file), then open a new terminal.",
  "Add any other real .env files to permissions.deny in .claude/settings.json (paths start with / = project root).",
  pkgNote,
  settingsNote,
  ...giNotes,
  ...toolNotes,
  "Start a NEW Claude Code session (agents and hooks load at session start): claude --agent orchestrator",
].filter(Boolean);
steps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
