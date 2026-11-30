#!/usr/bin/env node
// Checks a repo's orchestrator kit setup, run inside the repo:
//
//   orchestrator-kit-doctor [--skip-verify]
//
// Prints one PASS / WARN / FAIL line per check, with a one-line fix under
// each WARN and FAIL, and exits 1 if anything failed. The checks:
//   - Node on PATH meets the hooks' minimum
//   - the kit config is found and valid; the default branch is protected
//   - the kit's project file has every heading, each really filled in
//   - nothing stops Claude Code using the plugin's hooks and agents:
//     disableAllHooks, the plugin switched off in enabledPlugins, or a
//     project or user agent with a kit agent's name
//   - no old per-repo hook wiring
//   - each guard script denies its own test case when run directly
//   - the implementer stop gate is wired in the plugin's hooks.json
//   - the config's verifyCommand passes and ran at least one step
//     (--skip-verify skips it: WARN), and what it needs is on the base branch
//   - the acceptance library's config, helper and npm script are there, and
//     on the base branch (with @playwright/test in its devDependencies);
//     @playwright/test resolves from the repo root and its Chromium starts
//     headless (launched and closed at once) (each FAIL when the config has
//     "acceptance": true, WARN when the library isn't set up yet); the
//     library itself isn't run (it needs the app running)
//   - the config's conflictingPlugins are switched off for this repo (WARN)
//   - machine setup is done (WARN)
//
// The guard checks run the hook scripts on disk; Claude Code runs the same
// scripts, unless something above turns them off.
//
// For tests, --hooks-dir <dir> runs the guards and reads hooks.json from
// another folder instead of the plugin's hooks/.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, findConfigRoot, IMPLEMENTER, loadConfig, ORCHESTRATOR, PLUGIN } from "../hooks/config.mjs";
import {
  defaultBranch,
  ENV_DENY_RULES,
  FABLE_MODEL,
  isObject,
  kitNamedAgents,
  MIN_NODE_TEXT,
  nodeOnPath,
  readJsonFile,
  userConfigDir,
  userSettingsFile,
} from "./kit-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = "Usage: orchestrator-kit-doctor [--skip-verify]";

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
const NEEDS_CONFIG = ["not checked: needs a valid kit config", "fix the kit config, then run the doctor again"];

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
  failed(
    "Kit config",
    e.message,
    "fix the file by hand (plain JSON, keys as in the README). Last resort: orchestrator-kit-init --force replaces it with the template, keeping yours as a .bak; your settings in it are lost from the config",
  );
}

if (!config) warn("Protected branches", ...NEEDS_CONFIG);
else {
  const def = defaultBranch(root);
  if (!def.branch) warn("Protected branches", "couldn't tell the default branch (detached HEAD, no origin/HEAD)", "check protectedBranches in .claude/orchestrator-kit.json by hand");
  else if (!config.protectedBranches.includes(def.branch))
    warn(
      "Protected branches",
      `the default branch ${def.branch} (from ${def.source}) isn't in protectedBranches (${JSON.stringify(config.protectedBranches)})`,
      `add "${def.branch}" to protectedBranches in .claude/orchestrator-kit.json`,
    );
  else pass("Protected branches", `the default branch ${def.branch} is protected`);
}

// --- project file ----------------------------------------------------------------
// Sections by heading (## and ###): { heading: [lines] }.
function sections(text) {
  const out = {};
  let cur = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (m) out[(cur = m[1])] = [];
    else if (cur) out[cur].push(line);
  }
  return out;
}
{
  const label = "Project file";
  const projectFile = path.join(root, ".claude", "orchestrator-kit", "project.md");
  if (!fs.existsSync(projectFile)) failed(label, ".claude/orchestrator-kit/project.md is missing", "run orchestrator-kit-init, then fill it in");
  else {
    // The facts are the template's headings that hold a placeholder. A
    // heading is filled in when it has a line that isn't the template's own
    // text, with no placeholder, TODO or TBD left. (Parameters like
    // <worktree> or <port> are fine: one word, no spaces.)
    const template = sections(fs.readFileSync(path.join(here, "..", "templates", "project.md"), "utf8"));
    const mine = sections(fs.readFileSync(projectFile, "utf8"));
    const PLACEHOLDER = /<fill[^>]*>|<[^<>\s][^<>\n]*\s[^<>\n]*>|\bTODO\b|\bTBD\b/;
    const missing = [];
    const unfilled = [];
    for (const [heading, lines] of Object.entries(template)) {
      if (!lines.some((l) => l.includes("<fill in>"))) continue;
      if (!(heading in mine)) {
        missing.push(heading);
        continue;
      }
      const own = mine[heading].map((l) => l.trim()).filter((l) => l && !lines.some((t) => t.trim() === l));
      if (!own.length || mine[heading].some((l) => PLACEHOLDER.test(l))) unfilled.push(heading);
    }
    if (missing.length || unfilled.length)
      warn(
        label,
        [unfilled.length && `not filled in: ${unfilled.join(", ")}`, missing.length && `headings missing: ${missing.join(", ")}`].filter(Boolean).join("; "),
        "fill them in (the /kit-init skill does this with you); keep the template's headings",
      );
    else pass(label, "every heading is filled in");
  }
}

// --- what Claude Code actually loads -------------------------------------------------
const layers = [
  ["user", userSettingsFile()],
  ["project", path.join(root, ".claude", "settings.json")],
  ["local", path.join(root, ".claude", "settings.local.json")],
].map(([name, file]) => ({ name, file, ...readJsonFile(file) }));
const unreadable = layers.filter((l) => l.error);
const unreadableText = unreadable.map((l) => `${l.file} ${l.error}`).join("; ");

{
  const label = "Hooks enabled";
  const off = layers.filter((l) => l.data?.disableAllHooks === true);
  if (off.length)
    failed(label, `disableAllHooks is true in ${off.map((l) => l.file).join(", ")}, so none of the kit's hooks run`, "remove disableAllHooks (or set it to false) there");
  else if (unreadable.length) warn(label, `can't tell: ${unreadableText}`, "fix the settings file by hand");
  else pass(label, "no settings file sets disableAllHooks");
}

{
  const label = "Plugin enabled";
  // local wins over project, which wins over user.
  const keys = [...new Set(layers.flatMap((l) => Object.keys(isObject(l.data?.enabledPlugins) ? l.data.enabledPlugins : {})))].filter((k) =>
    k.startsWith(`${PLUGIN}@`),
  );
  const offKeys = [];
  const overridden = [];
  for (const k of keys) {
    const set = layers.filter((l) => isObject(l.data?.enabledPlugins) && k in l.data.enabledPlugins);
    const top = set.at(-1);
    if (top.data.enabledPlugins[k] === false) offKeys.push(`${k} (in ${top.file})`);
    else if (set.some((l) => l.data.enabledPlugins[k] === false)) overridden.push(k);
  }
  if (offKeys.length) failed(label, `switched off: ${offKeys.join(", ")}`, "set it to true there, or remove the line");
  else if (unreadable.length) warn(label, `can't tell: ${unreadableText}`, "fix the settings file by hand");
  else
    pass(
      label,
      overridden.length ? `on (a lower settings layer switches ${overridden.join(", ")} off, but a higher one switches it on)` : `no settings layer switches ${PLUGIN} off`,
    );
}

{
  const label = "Agent names";
  const MIGRATE = "run the migration (coming in a later phase) or remove them";
  const clash = [
    ...kitNamedAgents(path.join(root, ".claude", "agents")).map((f) => path.relative(root, f).split(path.sep).join("/")),
    ...kitNamedAgents(path.join(userConfigDir(), "agents")),
  ];
  if (clash.length) failed(label, `${clash.join(", ")} use a kit agent's name, so they're used instead of the plugin's agents`, MIGRATE);
  else pass(label, "no project or user agent uses a kit agent's name; the plugin's agents are used");
}

{
  const OLD_HOOK = /\.claude[\\/]+hooks[\\/]+[^"'\s]*(guard[^"'\s]*\.mjs|implementer-stop\.mjs)/;
  const oldWiring = [];
  for (const l of layers.slice(1))
    for (const groups of Object.values(isObject(l.data?.hooks) ? l.data.hooks : {}))
      for (const g of Array.isArray(groups) ? groups : [])
        for (const h of Array.isArray(g?.hooks) ? g.hooks : [])
          if (typeof h?.command === "string" && OLD_HOOK.test(h.command)) oldWiring.push(`${path.basename(l.file)}: ${OLD_HOOK.exec(h.command)[0]}`);
  if (oldWiring.length)
    failed("Old hook wiring", `the old kit's hooks are still wired: ${oldWiring.join("; ")}`, "run the migration (coming in a later phase) or remove them");
  else pass("Old hook wiring", "none in .claude/settings.json or settings.local.json");
}

// --- guards ----------------------------------------------------------------------
// A hook script run directly with made-up input: "deny", "allow", or a crash.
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
const GUARD_FIX = "the plugin's hook scripts aren't working: update or reinstall the plugin, and check Node on PATH";
function expectDeny(label, what, script, input, projectDir = root) {
  const { verdict, reason } = runHook(script, input, projectDir);
  if (verdict === "deny") pass(label, `run directly, denies ${what}`);
  else failed(label, `run directly on ${what}: expected deny, got ${verdict}${reason ? ` (${reason})` : ""}`, GUARD_FIX);
}

const ORCH = "Orchestrator guard script";
const PUSH = "Command guard script (push)";
const SQUASH = "Command guard script (squash)";
const IMPL = "Implementer guard script";
if (!config) for (const label of [ORCH, PUSH, SQUASH, IMPL]) warn(label, ...NEEDS_CONFIG);
else {
  expectDeny(ORCH, "an orchestrator edit of src/__doctor__.ts", "orchestrator-guard.mjs", {
    agent_type: ORCHESTRATOR,
    tool_name: "Edit",
    tool_input: { file_path: path.join(root, "src", "__doctor__.ts"), old_string: "a", new_string: "b" },
    cwd: root,
  });
  const branch = config.protectedBranches[0];
  if (branch)
    expectDeny(PUSH, `git push origin ${branch}`, "command-guard.mjs", {
      tool_name: "Bash",
      tool_input: { command: `git push origin ${branch}` },
      cwd: root,
    });
  else warn(PUSH, "not checked: protectedBranches is empty, so no branch is protected", "add your main branch to protectedBranches unless that's intended");
  if (config.merge.blockSquash)
    expectDeny(SQUASH, "gh pr merge 1 --squash", "command-guard.mjs", {
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 1 --squash" },
      cwd: root,
    });
  else warn(SQUASH, "not checked: merge.blockSquash is off", "set merge.blockSquash to true unless squash merges are intended");
  implementerGuard(branch);
}

// The implementer guard acts only while ticket worktrees exist and the main
// checkout is on a protected branch, so it's checked in a throwaway repo set
// up that way, with this repo's config.
function implementerGuard(branch) {
  if (!branch) return warn(IMPL, "not checked: it only acts while the main checkout is on a protected branch, and protectedBranches is empty", "add your main branch to protectedBranches unless that's intended");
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
      IMPL,
      "an implementer edit of the main checkout while a ticket worktree exists (in a throwaway repo with this config)",
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(repo, "src", "__doctor__.ts"), old_string: "a", new_string: "b" }, cwd: repo },
      repo,
    );
  } catch (e) {
    warn(IMPL, `not checked: couldn't set up the throwaway repo (${e.message})`, "check that git works, then run the doctor again");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

// --- stop gate wiring ------------------------------------------------------------
{
  const label = "Stop gate wiring";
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
  const wired = groups.some(
    (g) =>
      matches(g?.matcher, IMPLEMENTER) &&
      (g.hooks ?? []).some((h) => /implementer-stop\.mjs/.test(h?.command ?? "")) &&
      fs.existsSync(path.join(hooksDir, "implementer-stop.mjs")),
  );
  if (wired) pass(label, `the plugin's hooks.json runs implementer-stop.mjs on SubagentStop for ${IMPLEMENTER}`);
  else failed(label, `${file} has no SubagentStop hook running implementer-stop.mjs for ${IMPLEMENTER}`, GUARD_FIX);
}

// --- verify ------------------------------------------------------------------------
if (!config) warn("Verify", ...NEEDS_CONFIG);
else if (skipVerify) warn("Verify", "skipped (--skip-verify)", `run \`${config.verifyCommand}\` yourself, or the doctor without --skip-verify`);
else {
  const r = spawnSync(config.verifyCommand, { cwd: root, shell: true, encoding: "utf8", timeout: 1200 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const tail = out.trim().split(/\r?\n/).slice(-10).map((l) => `        ${l}`).join("\n");
  const STEPS_FIX = "set the steps in scripts/verify.mjs (or verifyCommand in the config) to the repo's real tests, types and lint";
  if (r.status === 0 && /\ball 0 steps passed\b/.test(out))
    failed("Verify", `\`${config.verifyCommand}\` passed without running a single step`, STEPS_FIX);
  else if (r.status === 0) pass("Verify", `\`${config.verifyCommand}\` passed`);
  else
    failed(
      "Verify",
      `\`${config.verifyCommand}\` ${r.error ? `didn't finish (${r.error.code ?? r.error.message})` : `exited ${r.status}`}${tail ? `:\n${tail}` : ""}`,
      /no fast steps configured/.test(out) ? STEPS_FIX : `fix what fails, or ${STEPS_FIX}`,
    );
}

// Ticket worktrees are made from origin/<base>, so the files verify needs
// must be committed there, not only present in the main checkout.
{
  const label = "Verify on base branch";
  const base = config?.protectedBranches?.[0];
  if (!config) warn(label, ...NEEDS_CONFIG);
  else if (!base) warn(label, "not checked: protectedBranches is empty, so there's no base branch", "add your main branch to protectedBranches");
  else {
    const ref = [`origin/${base}`, base].find((r) => git(["rev-parse", "--verify", "--quiet", `${r}^{commit}`], root) !== null);
    // The npm script verifyCommand runs (`npm run verify`, `npm test`), if any.
    const m = /\bnpm\s+(?:(?:run|run-script)\s+([\w:.-]+)|(test|t)\b)/.exec(config.verifyCommand);
    const npmScript = m?.[1] ?? (m?.[2] ? "test" : null);
    const pkgText = ref ? git(["show", `${ref}:package.json`], root) : null;
    let basePkg = null;
    try {
      basePkg = pkgText ? JSON.parse(pkgText.slice(pkgText.indexOf("{"))) : null; // past any BOM
    } catch {}
    const scriptValue = npmScript ? basePkg?.scripts?.[npmScript] : undefined;
    const localValue = npmScript ? readJsonFile(path.join(root, "package.json")).data?.scripts?.[npmScript] : undefined;
    const needsFile = /scripts\/verify\.mjs/.test(`${config.verifyCommand} ${scriptValue ?? ""} ${localValue ?? ""}`);
    const lacking = [];
    if (ref) {
      if (npmScript && typeof scriptValue !== "string") lacking.push(`the "${npmScript}" script in package.json`);
      if (needsFile && spawnSync("git", ["cat-file", "-e", `${ref}:scripts/verify.mjs`], { cwd: root }).status !== 0) lacking.push("scripts/verify.mjs");
    }
    const FIX = `commit scripts/verify.mjs and the package.json change to ${base} and push it; ticket worktrees are made from origin/${base}, so they have no verify until then`;
    if (!ref) failed(label, `the base branch ${base} has no commits here or on origin`, FIX);
    else if (lacking.length) failed(label, `${ref} doesn't have ${lacking.join(" and ")}, which \`${config.verifyCommand}\` needs`, FIX);
    else pass(label, `${ref} has what \`${config.verifyCommand}\` needs`);
  }
}

// --- acceptance library -------------------------------------------------------------
// Set up, not run: the library needs the app running, so the doctor only
// checks its files and npm script are there and that Playwright resolves.
// A config with "acceptance": true (what kit-init writes) makes a missing
// piece a FAIL; an older config without it only warns.
{
  const LIB = "Acceptance library";
  const PW = "Playwright";
  const INSTALL = "npm i -D @playwright/test, then npx playwright install chromium";
  if (!config) for (const label of [LIB, PW]) warn(label, ...NEEDS_CONFIG);
  else {
    const required = config.acceptance === true;
    const missing = [];
    const configs = fs.statSync(path.join(root, "acceptance"), { throwIfNoEntry: false })?.isDirectory()
      ? fs.readdirSync(path.join(root, "acceptance")).filter((f) => /^playwright\.config\.[cm]?[jt]s$/.test(f))
      : [];
    if (!configs.length) missing.push("acceptance/playwright.config.ts");
    if (!["ac.ts", "ac.mjs", "ac.js"].some((f) => fs.existsSync(path.join(root, "acceptance", "_kit", f)))) missing.push("the helper acceptance/_kit/ac.ts");
    if (typeof readJsonFile(path.join(root, "package.json")).data?.scripts?.acceptance !== "string") missing.push('the "acceptance" npm script');
    const FIX = "run orchestrator-kit-init: it adds what's missing and keeps what's there";
    if (!missing.length) pass(LIB, `acceptance/${configs[0]}, the helper and the "acceptance" npm script are there`);
    else if (required) failed(LIB, `the config says this repo has the acceptance library ("acceptance": true), but it's missing ${missing.join(", ")}`, FIX);
    else if (missing.length === 3) warn(LIB, "not set up yet: no acceptance/ library", `${FIX}, then set "acceptance": true in .claude/orchestrator-kit.json`);
    else warn(LIB, `partly set up: missing ${missing.join(", ")}`, FIX);

    if (!required && missing.length === 3) warn(PW, "not checked: no acceptance library yet", `set up the library first, then ${INSTALL}`);
    else {
      const pw = playwrightAt(root);
      const bad = (detail, fix) => (required ? failed : warn)(PW, detail, fix);
      if (pw.error) bad(`couldn't ask Node where Playwright is (${pw.error})`, INSTALL);
      else if (!pw.version) bad(`@playwright/test doesn't resolve from ${root}`, INSTALL);
      else if (pw.why) bad(`@playwright/test ${pw.version} is there, but its playwright-core can't be loaded (${pw.why})`, INSTALL);
      else if (!pw.launched)
        bad(`@playwright/test ${pw.version} is there, but its Chromium doesn't start headless, as the library runs it (${pw.launchError})`, "npx playwright install chromium");
      else pass(PW, `@playwright/test ${pw.version}; its Chromium started headless and closed`);
    }
  }
}

// Playwright as the repo would load it, asked in a child process (so the
// doctor never loads it): @playwright/test resolved from the repo root, its
// version, and whether its playwright-core can launch Chromium headless, as
// the library does (the headless shell, from PLAYWRIGHT_BROWSERS_PATH if
// set); the browser is closed at once. { version, launched, launchError,
// why } or { error }.
function playwrightAt(dir) {
  const script = `
    const { createRequire } = require("module");
    const fs = require("fs");
    const path = require("path");
    const out = {};
    const line = (e) => String((e && e.message) || e).split("\\n").find((l) => l.trim()) || "";
    (async () => {
      let entry;
      try {
        entry = createRequire(path.join(${JSON.stringify(dir)}, "package.json")).resolve("@playwright/test");
        out.version = createRequire(entry)("@playwright/test/package.json").version;
      } catch {
        return;
      }
      let chromium;
      try {
        chromium = createRequire(createRequire(entry).resolve("playwright"))("playwright-core").chromium;
      } catch (e) {
        out.why = line(e);
        return;
      }
      // The browser the library really launches (headless: Chromium's
      // headless shell), started and closed at once. Playwright's own
      // timeout ends a launch that hangs, browser included.
      try {
        const browser = await chromium.launch({ timeout: 30000 });
        await browser.close();
        out.launched = true;
      } catch (e) {
        out.launchError = line(e);
      }
    })().finally(() => process.stdout.write(JSON.stringify(out)));`;
  const r = spawnSync(process.execPath, ["-e", script], { cwd: dir, encoding: "utf8", timeout: 90 * 1000 });
  try {
    if (r.status === 0) return JSON.parse(r.stdout);
  } catch {}
  return { error: r.error?.message ?? (`${r.stderr ?? ""}`.trim().split(/\r?\n/)[0] || `exit ${r.status}`) };
}

// The library on the base branch: ticket worktrees are made from it, so a
// library that's only in the main checkout isn't there for the verifier.
{
  const label = "Acceptance library on base branch";
  const base = config?.protectedBranches?.[0];
  const here = fs.statSync(path.join(root, "acceptance"), { throwIfNoEntry: false })?.isDirectory();
  if (!config) warn(label, ...NEEDS_CONFIG);
  else if (!config.acceptance && !here) warn(label, "not checked: no acceptance library yet", "set up the library first (orchestrator-kit-init)");
  else if (!base) warn(label, "not checked: protectedBranches is empty, so there's no base branch", "add your main branch to protectedBranches");
  else {
    const ref = [`origin/${base}`, base].find((r) => git(["rev-parse", "--verify", "--quiet", `${r}^{commit}`], root) !== null);
    const lacking = [];
    if (ref) {
      const files = (git(["ls-tree", "-r", "--name-only", ref, "--", "acceptance"], root) ?? "").split(/\r?\n/);
      if (!files.some((f) => /^acceptance\/playwright\.config\.[cm]?[jt]s$/.test(f))) lacking.push("acceptance/playwright.config.ts");
      if (!files.some((f) => /^acceptance\/_kit\/ac\.[cm]?[jt]s$/.test(f))) lacking.push("acceptance/_kit/ac.ts");
      const pkgText = git(["show", `${ref}:package.json`], root);
      let basePkg = null;
      try {
        basePkg = pkgText ? JSON.parse(pkgText.slice(pkgText.indexOf("{"))) : null;
      } catch {}
      if (typeof basePkg?.scripts?.acceptance !== "string") lacking.push('the "acceptance" script in package.json');
      if (!basePkg?.devDependencies?.["@playwright/test"] && !basePkg?.dependencies?.["@playwright/test"])
        lacking.push("@playwright/test in package.json's devDependencies");
    }
    const FIX = `commit acceptance/ and the package.json changes (the acceptance script, @playwright/test) to ${base} and push it; ticket worktrees are made from origin/${base}, so the verifier has no library until then`;
    const bad = config.acceptance ? failed : warn;
    if (!ref) bad(label, `the base branch ${base} has no commits here or on origin`, FIX);
    else if (lacking.length) bad(label, `${ref} doesn't have ${lacking.join(", ")}`, FIX);
    else pass(label, `${ref} has the acceptance library`);
  }
}

// --- conflicting plugins -----------------------------------------------------------
{
  const label = "Conflicting plugins";
  const plugins = config?.conflictingPlugins ?? [];
  const [, shared, local] = layers;
  const enabled = (s) => (isObject(s.data?.enabledPlugins) ? s.data.enabledPlugins : {});
  // settings.local.json wins over settings.json.
  const on = plugins.filter((p) => (p in enabled(local) ? enabled(local)[p] : enabled(shared)[p]) !== false);
  const repoUnreadable = [shared, local].filter((l) => l.error);
  if (!config) warn(label, ...NEEDS_CONFIG);
  else if (repoUnreadable.length) warn(label, `can't tell: ${repoUnreadable.map((l) => `${l.file} ${l.error}`).join("; ")}`, "fix the settings file by hand");
  else if (on.length) warn(label, `not switched off for this repo: ${on.join(", ")}`, "rerun orchestrator-kit-init, or set each to false under enabledPlugins in .claude/settings.local.json");
  else pass(label, plugins.length ? `switched off: ${plugins.join(", ")}` : "none listed in the config");
}

// --- machine setup -------------------------------------------------------------------
{
  const label = "Machine setup";
  const s = layers[0];
  const effort = s.data?.modelSettings?.[FABLE_MODEL]?.effortLevel;
  const deny = Array.isArray(s.data?.permissions?.deny) ? s.data.permissions.deny : [];
  const missing = [effort === undefined && `modelSettings["${FABLE_MODEL}"].effortLevel`, ...ENV_DENY_RULES.filter((r) => !deny.includes(r))].filter(Boolean);
  if (s.error) warn(label, `${s.file} ${s.error}`, "fix it by hand, then run /kit-machine-setup");
  else if (missing.length) warn(label, `${s.file} is missing ${missing.join(", ")}`, "run /kit-machine-setup");
  else pass(label, `${s.file} has the Fable effortLevel (${JSON.stringify(effort)}) and the .env deny rules`);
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
