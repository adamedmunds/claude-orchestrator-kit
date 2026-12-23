#!/usr/bin/env node
// Ticket worktrees for the orchestrator: one per ticket, under `worktreesDir`
// (default .claude/worktrees/<ticket>), each on its own branch, so several
// tickets can be built at once while the main checkout stays on its
// protected branch.
//
//   orchestrator-kit-wt add <ticket> <slug> [--base <ref>]   e.g. add abc-123 login-copy
//   orchestrator-kit-wt list
//   orchestrator-kit-wt remove <ticket>
//
// orchestrator-kit-wt is the plugin's bin/ command (Claude Code puts bin/ on
// the Bash and PowerShell tools' PATH); `node <plugin>/scripts/worktree.mjs`
// is the same thing. It works on the git repo it is run in.
//
// Settings come from .claude/orchestrator-kit.json in the main checkout
// (found through git, so this works from inside a worktree too); whether the
// folder it runs in is in a kit repo at all is decided the way the hooks
// decide it (findConfigRoot), and outside one this refuses to run:
//   worktreesDir, worktreeCopy, worktreeSetup, ticketPattern, branchPrefix,
//   protectedBranches (the first is the default base), notesDir.
//
// `add` fetches, creates <branchPrefix><ticket>-<slug> from origin/<first
// protected branch> (or --base), copies the gitignored files in worktreeCopy
// (contents are never printed) and runs the worktreeSetup commands in it.
// It also records the branch and worktree in the ticket's status file, and
// `remove` takes the worktree out of it (status-lib.mjs).
// `remove` refuses while the worktree has uncommitted changes, commits that
// aren't on the remote, or gitignored files in its notes folder.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, configPath, findConfigRoot, loadConfig } from "../hooks/config.mjs";
import { branchOf, GitUnknown, inside, samePath, worktrees } from "../hooks/worktrees.mjs";
import { changeStatus, moveRecord, readStatus } from "./status-lib.mjs";

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
function git(args, cwd, { quiet = false } = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !quiet) fail(`git ${args.join(" ")} failed in ${cwd}:\n${tail(r)}`);
  return r;
}
const out = (args, cwd) => {
  const r = git(args, cwd, { quiet: true });
  return r.status === 0 ? r.stdout.trim() : null;
};
const tail = (r) =>
  `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`
    .trim()
    .split(/\r?\n/)
    .slice(-25)
    .join("\n");

// --- the repo and its settings ----------------------------------------------
const common = out(["rev-parse", "--path-format=absolute", "--git-common-dir"], process.cwd());
if (!common) fail("Not inside a git repo.");
const main = path.dirname(path.resolve(common));
let config;
try {
  const kitRoot = findConfigRoot(process.cwd());
  config = kitRoot ? (loadConfig(main) ?? loadConfig(kitRoot)) : null;
} catch (e) {
  fail(e instanceof ConfigError ? e.message : `Couldn't read ${configPath(main)}: ${e.message}`);
}
if (!config)
  fail(`This repo isn't set up for the orchestrator kit: there's no ${configPath(main)}.`);
let TICKET;
try {
  TICKET = new RegExp(config.ticketPattern);
} catch {
  fail(`ticketPattern in orchestrator-kit.json isn't a valid regular expression: ${config.ticketPattern}`);
}
const wtRoot = path.resolve(main, config.worktreesDir);
const runs = path.join(main, config.notesDir, "runs");
const defaultBase = config.protectedBranches?.[0] ? `origin/${config.protectedBranches[0]}` : null;
const setup = (config.worktreeSetup ?? []).map((e) =>
  typeof e === "string" ? { dir: ".", command: e } : { dir: e.dir ?? ".", command: e.command },
);

// Ticket key -> its worktree folder, refusing anything that isn't a plain
// folder name directly inside worktreesDir (`..`, `.`, slashes).
function ticketDir(arg) {
  const ticket = String(arg).toLowerCase();
  if (!TICKET.test(ticket) || /[\\/]/.test(ticket))
    fail(`Ticket key looks wrong: ${arg} (must match ${config.ticketPattern}, e.g. abc-123)`);
  const dir = path.join(wtRoot, ticket);
  if (!inside(wtRoot, dir) || !samePath(path.dirname(dir), wtRoot))
    fail(`Ticket key looks wrong: ${arg}`);
  return { ticket, dir };
}

const [verb, ...rest] = process.argv.slice(2);
// --name value or --name=value
const opt = (name) => {
  const i = rest.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i === -1) return undefined;
  if (rest[i] !== name) return rest.splice(i, 1)[0].slice(name.length + 1);
  const v = rest[i + 1];
  rest.splice(i, 2);
  return v;
};

if (verb === "add") add();
else if (verb === "remove") remove();
else if (verb === "list") list();
else fail("Usage: orchestrator-kit-wt add <ticket> <slug> [--base <ref>] | list | remove <ticket>");

function add() {
  let base = opt("--base") ?? defaultBase;
  const [ticketArg, slug] = rest;
  if (!ticketArg || !slug) fail("Usage: orchestrator-kit-wt add <ticket> <slug> [--base <ref>]");
  if (!base) fail("No protectedBranches in orchestrator-kit.json to branch from: pass --base <ref>.");
  const { ticket, dir } = ticketDir(ticketArg);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug))
    fail(`Slug must be lowercase words joined by dashes: ${slug}`);
  const branch = `${config.branchPrefix ?? ""}${ticket}-${slug}`;
  if (fs.existsSync(dir)) fail(`${dir} already exists. Use it, or remove it first.`);

  const rel = path.relative(main, dir).split(path.sep).join("/");
  if (git(["check-ignore", "-q", "--no-index", rel], main, { quiet: true }).status !== 0)
    console.warn(
      `warning: ${rel} isn't gitignored. Add ${config.worktreesDir} to .gitignore, or the main checkout will see the worktrees as untracked files.`,
    );

  git(["fetch", "--prune", "origin"], main);
  // Prefer the remote copy of a branch (e.g. an epic): the local one may be stale.
  if (!base.startsWith("origin/") && out(["rev-parse", "--verify", "--quiet", `origin/${base}`], main))
    base = `origin/${base}`;
  git(["worktree", "add", dir, "-b", branch, base], main);
  // Don't track the base: a bare `git push` must never target a protected branch.
  git(["branch", "--unset-upstream", branch], main, { quiet: true });
  console.log(`worktree: ${dir}\nbranch:   ${branch} (from ${base})`);
  const run = `${ticket}-${slug}`;
  onBoard(() => {
    const from = moveRecord({ main, config, runs }, ticket, run);
    if (from) console.log(`board:    ${ticket} was recorded in ${from}; its record is now in ${run}`);
  });
  const { step, base: was } = statusOf(run) ?? {};
  // A worktree got back from the ticket's own pushed branch still builds on
  // what the ticket did before.
  record(run, { branch, worktree: rel, base: was && base === `origin/${branch}` ? was : base, ...(!step || step === "queued" || step === "agree" ? { step: "plan" } : {}) });

  const copied = [];
  for (const f of config.worktreeCopy ?? []) {
    const from = path.resolve(main, f);
    const to = path.resolve(dir, f);
    if (!inside(main, from) || !inside(dir, to) || !fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied.push(f);
  }
  console.log(`copied:   ${copied.join(", ") || "(none found)"}`);

  for (const { dir: sub, command } of setup) {
    const at = path.resolve(dir, sub);
    if (!fs.existsSync(at)) {
      console.log(`setup:    skipped \`${command}\` (no folder ${sub})`);
      continue;
    }
    console.log(`setup:    ${sub}: ${command} ...`);
    // Commands come from orchestrator-kit.json; a shell finds npm.cmd on Windows.
    const r = spawnSync(command, {
      cwd: at,
      shell: true,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status !== 0)
      fail(`\`${command}\` failed in ${at}. The worktree is there; fix and re-run it by hand.\n${tail(r)}`);
  }
  console.log(`ready. Run everything for ${ticket} in ${dir} (git -C, npm --prefix, or cd).`);
}

function remove() {
  const [ticketArg] = rest;
  if (!ticketArg) fail("Usage: orchestrator-kit-wt remove <ticket>");
  const { dir } = ticketDir(ticketArg);
  // The shared helpers throw GitUnknown when git gives no answer: say so in
  // one line and don't remove, rather than print a stack trace.
  const known = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof GitUnknown) fail(`${e.message}; not removing.`);
      throw e;
    }
  };
  if (!known(() => worktrees(main)).some((d) => samePath(d, dir)))
    fail(`${dir} isn't one of this repo's ticket worktrees (see orchestrator-kit-wt list).`);
  const cwd = path.resolve(process.cwd());
  if (samePath(cwd, dir) || inside(dir, cwd)) fail(`Run this from the main checkout (${main}), not from inside ${dir}.`);
  const branch = known(() => branchOf(dir));

  // Every check must succeed; anything we can't read means "don't remove".
  const dirty = out(["status", "--porcelain"], dir);
  if (dirty === null) fail(`Couldn't read git status in ${dir}; not removing.`);
  if (dirty) fail(`${dir} has uncommitted changes; not removing:\n${dirty}`);
  const notes = out(["ls-files", "--others", "--ignored", "--exclude-standard", "--", config.notesDir], dir);
  if (notes === null) fail(`Couldn't check ${config.notesDir} in ${dir}; not removing.`);
  if (notes)
    fail(
      `${path.join(dir, config.notesDir)} has files. They're gitignored, so removing would lose them: move them to the main checkout's ${config.notesDir} first.\n${notes}`,
    );
  git(["fetch", "--prune", "origin"], main, { quiet: true });
  const unpushed = out(["rev-list", "--count", "HEAD", "--not", "--remotes"], dir);
  if (unpushed === null) fail(`Couldn't check whether ${branch}'s commits are on the remote; not removing.`);
  if (unpushed !== "0")
    fail(`${branch} has ${unpushed} commit(s) that aren't on the remote (not pushed or merged); not removing.`);

  // node_modules first, with Node: its paths are too long for git on Windows.
  const subs = new Set([".", ...setup.map((s) => s.dir)]);
  for (const sub of subs) {
    const nm = path.resolve(dir, sub, "node_modules");
    if (inside(dir, nm)) fs.rmSync(nm, { recursive: true, force: true, maxRetries: 3 });
  }
  // --force only covers ignored leftovers (copied env files, build output):
  // the checks above already passed.
  const r = git(["worktree", "remove", "--force", dir], main, { quiet: true });
  if (r.status !== 0) {
    // Usually Windows path length in build output ("Filename too long"). dir
    // is a verified ticket worktree under worktreesDir, so it's safe to delete.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    git(["worktree", "prune"], main);
  }
  if (branch) {
    const del = git(["branch", "-D", branch], main, { quiet: true });
    console.log(del.status === 0 ? `deleted local branch ${branch}` : `kept branch ${branch}`);
  }
  console.log(`removed ${dir}`);
  if (branch) {
    const run = branch.slice((config.branchPrefix ?? "").length);
    if (statusOf(run)) record(run, { worktree: null, port: null });
  }
}

// The board follows the worktree, but never stops one being made or removed.
function statusOf(run) {
  return readStatus(path.join(runs, run)).status ?? null;
}
function record(run, change) {
  onBoard(() => {
    const session = process.env.CLAUDE_CODE_SESSION_ID;
    const { adopted } = changeStatus({ main, config, runs }, run, { ...change, ...(session ? { session } : {}) });
    if (adopted) console.log(`board:    the one written by hand is now ${adopted}`);
  });
}
function onBoard(fn) {
  try {
    fn();
  } catch (e) {
    console.warn(`warning: the board wasn't updated: ${e.message}`);
  }
}

function list() {
  const porcelain = out(["worktree", "list", "--porcelain"], main) ?? "";
  for (const e of porcelain.split(/\r?\n\r?\n/).filter(Boolean)) {
    const dir = /^worktree (.+)$/m.exec(e)?.[1]?.trim();
    if (!dir) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(e)?.[1] ?? "(detached)";
    const status = out(["status", "--porcelain"], dir);
    const clean = status === null ? "unreadable (missing?)" : status ? "changes" : "clean";
    const unpushed = out(["rev-list", "--count", "HEAD", "--not", "--remotes"], dir) ?? "?";
    const last = out(["log", "-1", "--format=%h %s"], dir) ?? "";
    const name = samePath(dir, main) ? "main checkout" : path.basename(dir);
    console.log(`${name}  ${branch}  ${clean}  ${unpushed} unpushed  ${last}  ${path.resolve(dir)}`);
  }
}
