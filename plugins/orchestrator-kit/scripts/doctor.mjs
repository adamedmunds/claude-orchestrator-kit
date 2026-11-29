#!/usr/bin/env node
// Checks a repo's orchestrator kit setup, run inside the repo:
//
//   orchestrator-kit-doctor [--skip-verify]
//
// Prints one PASS / WARN / FAIL line per check, with a one-line fix under
// each WARN and FAIL, and exits 1 if anything failed. The checks:
//   - Node on PATH meets the hooks' minimum
//   - the kit config is found and valid
//   - the kit's project file exists and is filled in (placeholders: WARN)
//   - no stale per-repo copies of the old kit: agents in .claude/agents/
//     (they'd override the plugin's) or hooks wired to .claude/hooks/
//   - each guard blocks its own test case, run directly with made-up input
//   - the implementer stop gate is wired in the plugin's hooks.json
//   - the config's verifyCommand passes (--skip-verify skips it: WARN)
//   - the config's conflictingPlugins are switched off for this repo (WARN)
//   - machine setup is done: the Fable effortLevel and the .env deny rules
//     in Claude Code's user settings (WARN)
//
// For tests, --hooks-dir <dir> runs the guards and reads hooks.json from
// another folder instead of the plugin's hooks/.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, findConfigRoot, IMPLEMENTER, loadConfig, ORCHESTRATOR } from "../hooks/config.mjs";
import {
  ENV_DENY_RULES,
  FABLE_MODEL,
  isObject,
  MIN_NODE_TEXT,
  nodeOnPath,
  readJsonFile,
  userSettingsFile,
} from "./kit-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = "Usage: orchestrator-kit-doctor [--skip-verify]";
const KIT_AGENTS = ["orchestrator", "implementer", "reviewer", "verifier"];
const PLACEHOLDER = "<fill in>";

const argv = process.argv.slice(2);
let skipVerify = false;
let hooksDir = path.resolve(here, "..", "hooks");
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--skip-verify") skipVerify = true;
  else if (argv[i] === "--hooks-dir" && argv[i + 1]) hooksDir = path.resolve(argv[++i]);
  else if (argv[i] === "--help" || argv[i] === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    console.error(`Unknown option: ${argv[i]}\n${USAGE}`);
    process.exit(1);
  }
}

const results = [];
const pass = (label, detail) => results.push(["PASS", label, detail]);
const warn = (label, detail, fix) => results.push(["WARN", label, detail, fix]);
const failed = (label, detail, fix) => results.push(["FAIL", label, detail, fix]);

function git(args, cwd, opts = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", ...opts });
  return r.status === 0 ? r.stdout.trim() : null;
}

// --- where ---------------------------------------------------------------------
const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], process.cwd());
if (!common) {
  console.error("Not inside a git repo. Run orchestrator-kit-doctor from inside the repo to check.");
  process.exit(1);
}
const main = path.dirname(path.resolve(common));

// --- Node ----------------------------------------------------------------------
const node = nodeOnPath();
if (node.ok) pass("Node", `${node.version} on PATH (the hooks need ${MIN_NODE_TEXT} or later)`);
else
  failed(
    "Node",
    node.version ? `${node.version} on PATH is older than ${MIN_NODE_TEXT}` : "no node on PATH",
    `install Node ${MIN_NODE_TEXT} or later and put it on PATH; without it the kit's hooks block every tool call`,
  );

// --- config ----------------------------------------------------------------------
let root = main;
let config = null;
try {
  const kitRoot = findConfigRoot(process.cwd());
  if (!kitRoot) failed("Kit config", `no .claude/orchestrator-kit.json in ${main}`, "run orchestrator-kit-init (or the /kit-init skill)");
  else {
    root = kitRoot;
    config = loadConfig(kitRoot);
    pass("Kit config", ".claude/orchestrator-kit.json is valid");
  }
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  failed("Kit config", e.message, "fix the file (plain JSON, keys as in the README), or rerun orchestrator-kit-init --force to start again from the template");
}

// --- project file ----------------------------------------------------------------
const projectFile = path.join(root, ".claude", "orchestrator-kit", "project.md");
if (!fs.existsSync(projectFile)) failed("Project file", ".claude/orchestrator-kit/project.md is missing", "run orchestrator-kit-init, then fill it in");
else {
  const left = fs.readFileSync(projectFile, "utf8").split(PLACEHOLDER).length - 1;
  if (left) warn("Project file", `${left} "${PLACEHOLDER}" placeholder(s) left in .claude/orchestrator-kit/project.md`, "fill them in (the /kit-init skill does this with you)");
  else pass("Project file", "filled in");
}

// --- stale copies of the old per-repo kit ----------------------------------------
const MIGRATE = "run the migration (coming in a later phase) or remove them";
const stale = KIT_AGENTS.map((a) => path.join(".claude", "agents", `${a}.md`)).filter((f) => fs.existsSync(path.join(root, f)));
if (stale.length)
  failed("Agent copies", `${stale.join(", ")} would override the plugin's agents of the same name`, MIGRATE);
else pass("Agent copies", "none in .claude/agents/; the plugin's agents are used");

const OLD_HOOK = /\.claude[\\/]+hooks[\\/]+[^"'\s]*(guard[^"'\s]*\.mjs|implementer-stop\.mjs)/;
const oldWiring = [];
for (const name of ["settings.json", "settings.local.json"]) {
  const s = readJsonFile(path.join(root, ".claude", name));
  if (!s.data) continue;
  for (const groups of Object.values(isObject(s.data.hooks) ? s.data.hooks : {}))
    for (const g of Array.isArray(groups) ? groups : [])
      for (const h of Array.isArray(g?.hooks) ? g.hooks : [])
        if (typeof h?.command === "string" && OLD_HOOK.test(h.command)) oldWiring.push(`.claude/${name}: ${OLD_HOOK.exec(h.command)[0]}`);
}
if (oldWiring.length) failed("Old hook wiring", `the old kit's hooks are still wired: ${oldWiring.join("; ")}`, MIGRATE);
else pass("Old hook wiring", "none in .claude/settings.json or settings.local.json");

// --- guards ----------------------------------------------------------------------
// A hook run with made-up input: "deny", "allow", or a crash description.
function runHook(script, input, projectDir) {
  const file = path.join(hooksDir, script);
  if (!fs.existsSync(file)) return { verdict: `missing: ${file}` };
  const r = spawnSync(process.execPath, [file], {
    input: JSON.stringify({ session_id: "orchestrator-kit-doctor", hook_event_name: "PreToolUse", ...input }),
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
  });
  if (r.error || r.status !== 0) return { verdict: `crashed (${r.error?.message ?? `exit ${r.status}`}: ${(r.stderr ?? "").trim().split(/\r?\n/)[0]})` };
  if (!r.stdout.trim()) return { verdict: "allow" };
  try {
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    return { verdict: out.permissionDecision, reason: out.permissionDecisionReason };
  } catch {
    return { verdict: `printed something that isn't a decision: ${r.stdout.slice(0, 120)}` };
  }
}
const GUARD_FIX = "the plugin's hooks aren't working: update or reinstall the plugin, and check Node on PATH";
function expectDeny(label, what, script, input, projectDir = root) {
  const { verdict, reason } = runHook(script, input, projectDir);
  if (verdict === "deny") pass(label, `denies ${what}`);
  else failed(label, `${what}: expected deny, got ${verdict}${reason ? ` (${reason})` : ""}`, GUARD_FIX);
}

if (!config) {
  for (const label of ["Orchestrator guard", "Command guard (push)", "Command guard (squash)", "Implementer guard"])
    warn(label, "not checked: needs a valid kit config", "fix the kit config, then run the doctor again");
} else {
  expectDeny("Orchestrator guard", "an orchestrator edit of src/__doctor__.ts", "orchestrator-guard.mjs", {
    agent_type: ORCHESTRATOR,
    tool_name: "Edit",
    tool_input: { file_path: path.join(root, "src", "__doctor__.ts"), old_string: "a", new_string: "b" },
    cwd: root,
  });
  const branch = config.protectedBranches[0];
  if (branch)
    expectDeny("Command guard (push)", `git push origin ${branch}`, "command-guard.mjs", {
      tool_name: "Bash",
      tool_input: { command: `git push origin ${branch}` },
      cwd: root,
    });
  else warn("Command guard (push)", "not checked: protectedBranches is empty, so no branch is protected", "add your main branch to protectedBranches unless that's intended");
  if (config.merge.blockSquash)
    expectDeny("Command guard (squash)", "gh pr merge 1 --squash", "command-guard.mjs", {
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 1 --squash" },
      cwd: root,
    });
  else warn("Command guard (squash)", "not checked: merge.blockSquash is off", "set merge.blockSquash to true unless squash merges are intended");
  implementerGuard(branch);
}

// The implementer guard acts only while ticket worktrees exist and the main
// checkout is on a protected branch, so it's checked in a throwaway repo set
// up that way, with this repo's config.
function implementerGuard(branch) {
  const label = "Implementer guard";
  if (!branch) return warn(label, "not checked: it only acts while the main checkout is on a protected branch, and protectedBranches is empty", "add your main branch to protectedBranches unless that's intended");
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-doctor-")));
  try {
    const repo = path.join(tmp, "repo");
    const noHooks = path.join(tmp, "no-hooks");
    fs.mkdirSync(noHooks);
    fs.mkdirSync(repo);
    const env = { ...process.env, GIT_AUTHOR_NAME: "doctor", GIT_AUTHOR_EMAIL: "doctor@localhost", GIT_COMMITTER_NAME: "doctor", GIT_COMMITTER_EMAIL: "doctor@localhost" };
    const g = (...args) => {
      const out = git(["-c", `core.hooksPath=${noHooks}`, "-c", "commit.gpgsign=false", ...args], repo, { env, input: "" });
      if (out === null) throw new Error(`git ${args.join(" ")} failed`);
      return out;
    };
    g("init", "-q", "-b", branch);
    const commit = g("commit-tree", g("mktree"), "-m", "doctor");
    g("update-ref", `refs/heads/${branch}`, commit);
    g("reset", "-q", "--hard", branch);
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.copyFileSync(path.join(root, ".claude", "orchestrator-kit.json"), path.join(repo, ".claude", "orchestrator-kit.json"));
    g("worktree", "add", "-q", "-b", "doctor-probe", path.join(repo, config.worktreesDir, "doctor-1"), commit);
    expectDeny(
      label,
      "an implementer edit of the main checkout while a ticket worktree exists (checked in a throwaway repo with this config)",
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(repo, "src", "__doctor__.ts"), old_string: "a", new_string: "b" }, cwd: repo },
      repo,
    );
  } catch (e) {
    warn(label, `not checked: couldn't set up the throwaway repo (${e.message})`, "check that git works, then run the doctor again");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

// --- stop gate wiring ------------------------------------------------------------
{
  const label = "Stop gate";
  const file = path.join(hooksDir, "hooks.json");
  const s = readJsonFile(file);
  const groups = Array.isArray(s.data?.hooks?.SubagentStop) ? s.data.hooks.SubagentStop : [];
  // As Claude Code matches: no matcher or "*" matches everything; letters,
  // digits, _ and | are exact names (so a bare "implementer" doesn't match
  // the namespaced agent); anything else is a regular expression.
  const matches = (matcher, name) => {
    if (matcher === undefined || matcher === "" || matcher === "*") return true;
    if (typeof matcher !== "string") return false;
    if (/^[\w|]+$/.test(matcher)) return matcher.split("|").includes(name);
    try {
      return new RegExp(matcher).test(name);
    } catch {
      return false;
    }
  };
  const wired = groups.some((g) => {
    return (
      matches(g?.matcher, IMPLEMENTER) &&
      (g.hooks ?? []).some((h) => /implementer-stop\.mjs/.test(h?.command ?? "")) &&
      fs.existsSync(path.join(hooksDir, "implementer-stop.mjs"))
    );
  });
  if (wired) pass(label, `SubagentStop runs implementer-stop.mjs for ${IMPLEMENTER}`);
  else failed(label, `${file} has no SubagentStop hook running implementer-stop.mjs for ${IMPLEMENTER}`, GUARD_FIX);
}

// --- verify ------------------------------------------------------------------------
if (!config) warn("Verify", "not run: needs a valid kit config", "fix the kit config, then run the doctor again");
else if (skipVerify) warn("Verify", "skipped (--skip-verify)", `run \`${config.verifyCommand}\` yourself, or the doctor without --skip-verify`);
else {
  const r = spawnSync(config.verifyCommand, { cwd: root, shell: true, encoding: "utf8", timeout: 1200 * 1000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) pass("Verify", `\`${config.verifyCommand}\` passed`);
  else {
    const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split(/\r?\n/).slice(-10).map((l) => `        ${l}`).join("\n");
    failed(
      "Verify",
      `\`${config.verifyCommand}\` ${r.error ? `didn't finish (${r.error.code ?? r.error.message})` : `exited ${r.status}`}${tail ? `:\n${tail}` : ""}`,
      "fix what fails, or set the steps in scripts/verify.mjs (or verifyCommand in the config) to the repo's real checks",
    );
  }
}

// --- conflicting plugins -----------------------------------------------------------
{
  const label = "Conflicting plugins";
  const plugins = config?.conflictingPlugins ?? [];
  const local = readJsonFile(path.join(root, ".claude", "settings.local.json"));
  const shared = readJsonFile(path.join(root, ".claude", "settings.json"));
  const unreadable = [local.error && `settings.local.json ${local.error}`, shared.error && `settings.json ${shared.error}`].filter(Boolean);
  const enabled = (s) => (isObject(s.data?.enabledPlugins) ? s.data.enabledPlugins : {});
  // settings.local.json wins over settings.json.
  const on = plugins.filter((p) => (p in enabled(local) ? enabled(local)[p] : enabled(shared)[p]) !== false);
  if (!config) warn(label, "not checked: needs a valid kit config", "fix the kit config, then run the doctor again");
  else if (unreadable.length) warn(label, `can't tell: ${unreadable.join("; ")}`, "fix the settings file by hand");
  else if (on.length) warn(label, `not switched off for this repo: ${on.join(", ")}`, "rerun orchestrator-kit-init, or set each to false under enabledPlugins in .claude/settings.local.json");
  else pass(label, plugins.length ? `switched off: ${plugins.join(", ")}` : "none listed in the config");
}

// --- machine setup -------------------------------------------------------------------
{
  const label = "Machine setup";
  const file = userSettingsFile();
  const s = readJsonFile(file);
  const effort = s.data?.modelSettings?.[FABLE_MODEL]?.effortLevel;
  const deny = Array.isArray(s.data?.permissions?.deny) ? s.data.permissions.deny : [];
  const missing = [effort === undefined && `modelSettings["${FABLE_MODEL}"].effortLevel`, ...ENV_DENY_RULES.filter((r) => !deny.includes(r))].filter(Boolean);
  if (s.error) warn(label, `${file} ${s.error}`, "fix it by hand, then run /kit-machine-setup");
  else if (missing.length) warn(label, `${file} is missing ${missing.join(", ")}`, "run /kit-machine-setup");
  else pass(label, `${file} has the Fable effortLevel (${JSON.stringify(effort)}) and the .env deny rules`);
}

// --- report ----------------------------------------------------------------------------
console.log(`Orchestrator kit doctor: ${root}\n`);
for (const [status, label, detail, fix] of results) {
  console.log(`${status}  ${label}: ${detail}`);
  if (fix) console.log(`      fix: ${fix}`);
}
const count = (s) => results.filter((r) => r[0] === s).length;
console.log(`\n${count("PASS")} passed, ${count("WARN")} warning(s), ${count("FAIL")} failed`);
process.exit(count("FAIL") ? 1 : 0);
