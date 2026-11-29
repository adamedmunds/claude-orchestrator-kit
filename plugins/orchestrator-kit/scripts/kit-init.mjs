#!/usr/bin/env node
// Repo setup for the orchestrator kit, run inside the repo (its main
// checkout):
//
//   orchestrator-kit-init [--mode just-me|whole-repo] [--dry-run] [--force]
//
// Both modes write:
//   .claude/orchestrator-kit.json        the kit config (its presence switches the hooks on)
//   .claude/orchestrator-kit/project.md  the kit's project file, to fill in
//   scripts/verify.mjs                   the verify command, steps taken from package.json's scripts
//   package.json                         `verify` and `verify:full` scripts, if missing
// just-me (the default): the config, the project file, .claude/settings.local.json,
//   the notes folder and the worktrees folder go in .git/info/exclude (never
//   .gitignore, which stays untouched), and the config's conflictingPlugins
//   are switched off in .claude/settings.local.json.
// whole-repo: the notes folder and the worktrees folder go in .gitignore,
//   and conflictingPlugins are switched off in .claude/settings.json.
//
// Existing files are never overwritten without --force; JSON files
// (settings, package.json) are merged, never replaced. Anything it would
// merge is checked first, so a file it can't read stops it before it writes
// anything. It never writes CLAUDE.md or CLAUDE.local.md (see writeFile).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "../hooks/config.mjs";
import { isObject, readJsonFile, toJson } from "./kit-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const templates = path.join(here, "..", "templates");

export const CONFIG_REL = ".claude/orchestrator-kit.json";
export const PROJECT_REL = ".claude/orchestrator-kit/project.md";
export const VERIFY_REL = "scripts/verify.mjs";

// The kit never writes the files that shape every Claude session in a repo.
const FORBIDDEN = /^claude(\.local)?\.md$/i;
export class ForbiddenWrite extends Error {}

// The one way this script writes a file. It refuses CLAUDE.md and
// CLAUDE.local.md wherever they are, by name or through a link.
export function writeFile(file, content) {
  const targets = [file];
  try {
    targets.push(fs.realpathSync(file));
  } catch {}
  for (const t of targets)
    if (FORBIDDEN.test(path.basename(t)))
      throw new ForbiddenWrite(`Refusing to write ${file}: the orchestrator kit never edits CLAUDE.md or CLAUDE.local.md.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// The steps for scripts/verify.mjs from the repo's npm scripts. Empty when
// nothing fits, and the template's example steps stay for the owner to edit.
export function verifySteps(root, pkg) {
  const s = isObject(pkg?.scripts) ? pkg.scripts : {};
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const steps = [];
  if (typeof s.test === "string" && !/no test specified/.test(s.test))
    steps.push({ name: "unit tests", cmd: "npm test", limit: 240 });
  if (s.typecheck) steps.push({ name: "types", cmd: "npm run typecheck", limit: 180 });
  else if (deps.typescript && fs.existsSync(path.join(root, "tsconfig.json")))
    steps.push({ name: "types", cmd: "npx tsc --noEmit", limit: 180 });
  if (s.lint) steps.push({ name: "lint", cmd: "npm run lint", limit: 180 });
  if (s.build) steps.push({ name: "production build", cmd: "npm run build", limit: 600, full: true });
  return steps;
}

const STEPS_BLOCK = /^const steps = \[\n[\s\S]*?\n\];$/m;

// The verify template with its steps replaced.
export function renderVerify(template, steps) {
  if (!steps.length) return template;
  if (!STEPS_BLOCK.test(template)) throw new Error("templates/verify.mjs has no `const steps = [ ... ];` block");
  const lines = steps.map(
    (st) =>
      `  { name: ${JSON.stringify(st.name)}, cmd: ${JSON.stringify(st.cmd)}, limit: ${st.limit}${st.full ? ", full: true" : ""} },`,
  );
  return template.replace(STEPS_BLOCK, () => `const steps = [\n${lines.join("\n")}\n];`);
}

// A folder from the config as an anchored ignore pattern: "docs/agents/" ->
// "/docs/agents/".
const dirPattern = (dir) => `/${dir.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/*$/, "/")}`;

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// Whether git already ignores `pattern` (an anchored path; a trailing slash
// means a folder). For whole-repo mode only a .gitignore counts, since
// teammates don't share this machine's exclude files.
function alreadyIgnored(root, pattern, sharedOnly) {
  const rel = pattern.replace(/^\//, "");
  const probe = rel.endsWith("/") ? `${rel}orchestrator-kit-probe` : rel;
  const r = spawnSync("git", ["check-ignore", "-v", "--no-index", "--", probe], { cwd: root, encoding: "utf8" });
  if (r.status !== 0) return false;
  const m = /^(.*?):\d+:(.*?)\t/.exec(r.stdout);
  if (!m || m[2].startsWith("!")) return false;
  return !sharedOnly || path.basename(m[1]) === ".gitignore";
}

function main() {
  const USAGE = "Usage: orchestrator-kit-init [--mode just-me|whole-repo] [--dry-run] [--force]";
  const argv = process.argv.slice(2);
  let mode = "just-me";
  let dryRun = false;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--force") force = true;
    else if (a === "--mode") mode = argv[++i];
    else if (a.startsWith("--mode=")) mode = a.slice(7);
    else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      return 0;
    } else return fail(`Unknown option: ${a}\n${USAGE}`);
  }
  if (!["just-me", "whole-repo"].includes(mode)) return fail(`--mode must be just-me or whole-repo, not ${mode ?? "nothing"}.\n${USAGE}`);

  // --- the repo ---------------------------------------------------------------
  const top = git(["rev-parse", "--show-toplevel"], process.cwd());
  if (!top) return fail("Not inside a git repo. Run orchestrator-kit-init from inside the repo to set up.");
  const root = path.resolve(top);
  const gitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], root);
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  if (!gitDir || !commonDir) return fail(`git didn't answer in ${root}.`);
  if (path.resolve(gitDir) !== path.resolve(commonDir))
    return fail(`${root} is a linked worktree. Run orchestrator-kit-init in the repo's main checkout (${path.dirname(path.resolve(commonDir))}).`);
  const abs = (rel) => path.join(root, ...rel.split("/"));

  // --- check everything it will read or merge, before writing anything --------
  const problems = [];
  let config;
  try {
    config = force || !fs.existsSync(abs(CONFIG_REL)) ? null : loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    problems.push(`${e.message} (or run with --force to replace it with the template)`);
  }
  const configTemplate = fs.readFileSync(path.join(templates, "orchestrator-kit.json"), "utf8");
  config ??= { ...JSON.parse(configTemplate) };
  const pkgFile = abs("package.json");
  const pkg = readJsonFile(pkgFile);
  if (pkg.error) problems.push(`package.json ${pkg.error}. Fix it first.`);
  const settingsRel = mode === "just-me" ? ".claude/settings.local.json" : ".claude/settings.json";
  const settings = readJsonFile(abs(settingsRel));
  if (settings.error) problems.push(`${settingsRel} ${settings.error}. Fix it by hand first; it is merged, never replaced.`);
  else if (settings.exists && settings.data.enabledPlugins !== undefined && !isObject(settings.data.enabledPlugins))
    problems.push(`\`enabledPlugins\` in ${settingsRel} isn't an object. Fix it by hand first.`);
  if (problems.length) {
    console.error(`Nothing was written:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    return 1;
  }

  // --- the changes ----------------------------------------------------------------
  const report = []; // [status, path, detail]
  const did = (status, rel, detail) => report.push([dryRun && status !== "skipped" ? `would ${status === "wrote" ? "write" : status === "overwrote" ? "overwrite" : "update"}` : status, rel, detail]);
  const put = (rel, content) => {
    if (!dryRun) writeFile(abs(rel), content);
  };

  // New files from the templates.
  const newFile = (rel, content, detail) => {
    if (fs.existsSync(abs(rel)) && !force) return did("skipped", rel, "exists; --force replaces it");
    const existed = fs.existsSync(abs(rel));
    put(rel, content);
    did(existed ? "overwrote" : "wrote", rel, detail);
  };
  newFile(CONFIG_REL, configTemplate);
  newFile(PROJECT_REL, fs.readFileSync(path.join(templates, "project.md"), "utf8"), "fill it in");
  const steps = pkg.exists ? verifySteps(root, pkg.data) : [];
  newFile(
    VERIFY_REL,
    renderVerify(fs.readFileSync(path.join(templates, "verify.mjs"), "utf8"), steps),
    steps.length ? `steps from package.json: ${steps.map((s) => s.name).join(", ")}` : "example steps; edit them",
  );

  // npm scripts.
  if (pkg.exists) {
    const next = structuredClone(pkg.data);
    if (next.scripts !== undefined && !isObject(next.scripts)) next.scripts = undefined;
    next.scripts ??= {};
    const added = [];
    if (!next.scripts.verify) (next.scripts.verify = "node scripts/verify.mjs"), added.push("verify");
    if (!next.scripts["verify:full"]) (next.scripts["verify:full"] = "node scripts/verify.mjs --full"), added.push("verify:full");
    if (added.length) {
      put("package.json", toJson(next, pkg.indent));
      did("updated", "package.json", `added npm scripts: ${added.join(", ")}`);
    } else did("skipped", "package.json", "has the verify and verify:full scripts");
  }

  // Ignore lines.
  const ignore =
    mode === "just-me"
      ? [`/${CONFIG_REL}`, `/${path.posix.dirname(PROJECT_REL)}/`, "/.claude/settings.local.json", dirPattern(config.notesDir), dirPattern(config.worktreesDir)]
      : [dirPattern(config.notesDir), dirPattern(config.worktreesDir)];
  const excludeRel =
    mode === "just-me"
      ? path.relative(root, path.resolve(root, git(["rev-parse", "--git-path", "info/exclude"], root) ?? ".git/info/exclude")).split(path.sep).join("/")
      : ".gitignore";
  const missing = [...new Set(ignore)].filter((p) => !alreadyIgnored(root, p, mode === "whole-repo"));
  if (missing.length) {
    const file = abs(excludeRel);
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const nl = old.includes("\r\n") ? "\r\n" : "\n";
    const sep = old && !old.endsWith("\n") ? nl : "";
    const header = `# orchestrator kit${mode === "just-me" ? " (just for me)" : ""}`;
    put(excludeRel, `${old}${sep}${[header, ...missing].join(nl)}${nl}`);
    did("updated", excludeRel, `ignores ${missing.join(", ")}`);
  } else did("skipped", excludeRel, `already ignores ${ignore.join(", ")}`);

  // Conflicting plugins off.
  const plugins = config.conflictingPlugins ?? [];
  if (plugins.length) {
    const data = structuredClone(settings.exists ? settings.data : {});
    data.enabledPlugins ??= {};
    const changed = plugins.filter((p) => data.enabledPlugins[p] !== false);
    const was = changed.filter((p) => p in data.enabledPlugins).map((p) => `${p} was ${JSON.stringify(data.enabledPlugins[p])}`);
    for (const p of changed) data.enabledPlugins[p] = false;
    if (changed.length) {
      put(settingsRel, toJson(data, settings.indent ?? 2));
      did(settings.exists ? "updated" : "wrote", settingsRel, `switched off ${changed.join(", ")}${was.length ? ` (${was.join("; ")})` : ""}`);
    } else did("skipped", settingsRel, `already switches off ${plugins.join(", ")}`);
  }

  // --- report ---------------------------------------------------------------------
  const label = mode === "just-me" ? "just for me" : "whole repo";
  console.log(`Orchestrator kit setup (${label}) in ${root}${dryRun ? " -- dry run, nothing written" : ""}\n`);
  const width = Math.max(...report.map(([s]) => s.length));
  for (const [status, rel, detail] of report) console.log(`  ${status.padEnd(width)}  ${rel}${detail ? ` (${detail})` : ""}`);

  const left = [
    `Fill in ${PROJECT_REL}: every "<fill in>" (the /kit-init skill does this with you, from CLAUDE.md, package.json and the repo).`,
    "Test account: set the env vars named in the project file in the OS (Windows: Edit environment variables for your account; macOS/Linux: your shell profile), never in a .env file. Open a new terminal afterwards.",
    `Linter: ignore ${config.worktreesDir.replace(/\/*$/, "")}/** (ESLint flat config: globalIgnores([".claude/worktrees/**"])), and the same for any tool that globs the whole repo.`,
    ".dockerignore: add .claude, if the repo has a Docker build.",
  ];
  if (!steps.length) left.push(`Edit the steps in ${VERIFY_REL} to the repo's real tests, types and lint (mark slow ones full: true).`);
  if (!pkg.exists)
    left.push(`No package.json: set verifyCommand in ${CONFIG_REL} to the repo's check command (e.g. "node scripts/verify.mjs"), and worktreeSetup to its install step.`);
  console.log(`\nLeft for you:\n${left.map((l, i) => `  ${i + 1}. ${l}`).join("\n")}`);
  console.log(
    mode === "just-me"
      ? `\n${VERIFY_REL} and the package.json scripts are meant to be committed; the config and project file stay on this machine (${excludeRel}).`
      : `\nCommit the config, the project file, ${VERIFY_REL}, package.json, .gitignore and ${settingsRel}.`,
  );
  console.log("Then run orchestrator-kit-doctor to check the setup.");
  return 0;
}

function fail(msg) {
  console.error(msg);
  return 1;
}

const invoked = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(e instanceof ForbiddenWrite ? e.message : `orchestrator-kit-init failed: ${e?.stack ?? e}`);
    process.exitCode = 1;
  }
}
