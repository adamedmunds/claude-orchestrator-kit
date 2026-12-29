#!/usr/bin/env node
// Repo setup for the orchestrator kit, run inside the repo (its main
// checkout):
//
//   orchestrator-kit-init [--mode just-me|whole-repo] [--proof-pages local|publish] [--no-acceptance] [--dry-run] [--force]
//   orchestrator-kit-init --guide-only [--dry-run]
//
// --guide-only copies the verification guide template's missing files into
// .claude/skills/verify-app/ and writes nothing else (the /kit-verify-guide
// skill uses it when the guide is missing).
//
// --proof-pages says where a ticket's proof page goes, written as the
// config's proofPages: local (the default; a personal repo: it stays in the
// notes folder) or publish (a work repo: also published as a private
// claude.ai page to share with teammates). An existing config is kept as it
// is; when it says otherwise, the report says how to change it.
//
// --no-acceptance is for a repo with no web app or HTTP API to drive (a
// server plugin, a package, a CLI): the config says "acceptance": false, so
// PRs don't need the acceptance library to have run, and acceptance/ and its
// npm script aren't added. A later run goes by the config, flag or not.
//
// Both modes write:
//   .claude/orchestrator-kit.json        the kit config (its presence switches the hooks on),
//                                        with protectedBranches set from the default branch
//                                        and proofPages from --proof-pages
//   .claude/orchestrator-kit/project.md  the kit's project file, to fill in
//   .claude/skills/verify-app/           the verification guide template (committed in
//                                        both modes; /kit-verify-guide fills it in)
//   scripts/verify.mjs                   the verify command, steps taken from package.json's scripts
//   package.json                         `verify` and `verify:full` scripts, if missing
//   acceptance/                          the acceptance library's Playwright config and helper
//                                        (templates/acceptance/), file by file, never replacing one
//   package.json                         an `acceptance` script, if missing
//                                        (its own .gitignore keeps its output, .results/, out of git)
// It doesn't install anything: it prints the install step for @playwright/test
// and Chromium.
// just-me (the default): the config, the project file, .claude/settings.local.json,
//   the notes folder and the worktrees folder go in .git/info/exclude (never
//   .gitignore, which stays untouched), and the config's conflictingPlugins
//   are switched off in .claude/settings.local.json.
// whole-repo: the notes folder and the worktrees folder go in .gitignore,
//   and conflictingPlugins are switched off in .claude/settings.json.
//
// Existing files are kept. --force only replaces a kit config that can't be
// used (after a backup); a usable file is never replaced. JSON files
// (settings, package.json) are merged in place, keeping their formatting.
// A file it changes that git can't restore is backed up first
// (in <git dir>/orchestrator-kit-backups/<timestamp>/, which git never shows). Anything it would read or merge is checked
// first, so a problem stops it before it writes anything. It stops in a repo
// that still has the old per-repo kit, never writes through a symlink or
// junction, and never writes CLAUDE.md or CLAUDE.local.md (see writeFile).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, needsLibrary } from "../hooks/config.mjs";
import {
  BOM,
  branchExists,
  findLink,
  defaultBranch,
  formatJson,
  isObject,
  kitNamedAgents,
  LinkError,
  readJsonFile,
  readTextFile,
  safeWrite,
  timestamp,
  WriteError,
} from "./kit-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const templates = path.join(here, "..", "templates");

export const CONFIG_REL = ".claude/orchestrator-kit.json";
export const PROJECT_REL = ".claude/orchestrator-kit/project.md";
export const VERIFY_REL = "scripts/verify.mjs";
export const ACCEPTANCE_REL = "acceptance";
export const ACCEPTANCE_SCRIPT = "playwright test --config acceptance/playwright.config.ts";
export const PLAYWRIGHT_INSTALL = ["npm i -D @playwright/test", "npx playwright install chromium"];

// The acceptance library's files, as paths relative to acceptance/ (posix).
export function acceptanceFiles() {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(templates, "acceptance", rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) out.push(child);
    }
  };
  walk("");
  return out.sort();
}

// The verification guide: a project skill, committed in both modes.
export const GUIDE_REL = ".claude/skills/verify-app";
// Where playwright-cli and the Playwright MCP browser tools leave page
// snapshots and console logs (in the folder they run in): ignored in both
// modes.
const BROWSER_FOLDERS = ["/.playwright-cli/", "/.playwright-mcp/"];

// The guide template's files, relative to templates/verify-app ("SKILL.md",
// "features/README.md", ...), sorted.
export function guideFiles() {
  const dir = path.join(templates, "verify-app");
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

// What kit-init writes for the guide's template file `f`, or null to leave it
// out: the template, except that a partial guide's re-added index doesn't
// get the example link (it would point at a file that isn't there).
export function guideTemplateFile(f, partial) {
  const text = fs.readFileSync(path.join(templates, "verify-app", ...f.split("/")), "utf8");
  return partial && f === "features/README.md" ? text.replace(/^- \[Example feature\].*\r?\n/m, "") : text;
}

// Why the guide's files can't be written where they go, checked before
// anything is written: a symlink or junction on the way, a file where a
// folder must be (`features` as a file), or a folder where a file must be.
export function guideTargetProblems(root) {
  const problems = new Set();
  for (const f of guideFiles()) {
    const rel = `${GUIDE_REL}/${f}`;
    const target = path.join(root, ...rel.split("/"));
    const link = findLink(target, root);
    if (link) {
      problems.add(`${path.relative(root, link).split(path.sep).join("/")} is a symlink or junction; the kit never writes through one. Replace it with a real file or folder.`);
      continue;
    }
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      let st = null;
      try {
        st = fs.statSync(path.join(root, ...parts.slice(0, i)));
      } catch {}
      if (st && !st.isDirectory()) problems.add(`${dir} is a file, but the guide needs a folder there. Move it, then run this again.`);
    }
    let st = null;
    try {
      st = fs.statSync(target);
    } catch {}
    if (st && !st.isFile()) problems.add(`${rel} is a folder, but the guide needs a file there. Move it, then run this again.`);
  }
  return [...problems];
}

// Copies the guide template's files that `root` lacks with `put(rel, text)`;
// reports through `did`. An existing file is never replaced.
function copyGuide(root, put, did) {
  const files = guideFiles();
  const missing = files.filter((f) => !fs.existsSync(path.join(root, ...`${GUIDE_REL}/${f}`.split("/"))));
  const partial = missing.length < files.length;
  for (const f of missing) put(`${GUIDE_REL}/${f}`, guideTemplateFile(f, partial));
  if (!missing.length) did("skipped", `${GUIDE_REL}/`, "exists; kept");
  else if (!partial) did("wrote", `${GUIDE_REL}/`, "the verification guide template; /kit-verify-guide fills it in");
  else did("updated", `${GUIDE_REL}/`, `added the missing ${missing.join(", ")}; existing files kept`);
}

// The kit never writes the files that shape every Claude session in a repo.
const FORBIDDEN = /^claude(\.local)?\.md$/i;
export class ForbiddenWrite extends Error {}

// The one way this script writes a file. It refuses CLAUDE.md and
// CLAUDE.local.md wherever they are, and (through safeWrite) any symlink or
// junction, so no link can lead a write to them either.
export function writeFile(file, content, opts = {}) {
  if (FORBIDDEN.test(path.basename(file)))
    throw new ForbiddenWrite(`Refusing to write ${file}: the orchestrator kit never edits CLAUDE.md or CLAUDE.local.md.`);
  return safeWrite(file, content, opts);
}

// --- verify steps --------------------------------------------------------------

// Why a script would never finish (watch mode), or null.
export function watchMode(cmd) {
  if (/--watch(All)?(?!=false)\b/.test(cmd) && !/--watch(All)?=false/.test(cmd)) return "it runs in watch mode (--watch)";
  if (/\breact-scripts\s+test\b/.test(cmd) && !/--watchAll=false/.test(cmd)) return "react-scripts test watches unless given --watchAll=false";
  if (/\bvitest\b/.test(cmd) && !/\bvitest\s+(run|bench)\b|--run\b/.test(cmd)) return "vitest watches unless run as `vitest run`";
  return null;
}
// Why a test script must never be the verify gate, or null: it changes
// files (updates snapshots), opens a UI, collects coverage, or watches.
export function skipReason(cmd) {
  const m = /(?:^|\s)(-u|--update|--updateSnapshot|--ui|--coverage)(?=[\s=]|$)/.exec(cmd);
  if (m)
    return {
      "--ui": "it opens a UI (--ui)",
      "--coverage": "it collects coverage (--coverage), which is slow and can fail on thresholds",
    }[m[1]] ?? `it updates snapshots (${m[1]}), so a failing test would rewrite its expectation and pass`;
  return watchMode(cmd);
}
const NPM_STUB = /no test specified/;
const isTestLike = (name) => name === "test" || name.startsWith("test:") || name === "check";

// The steps for scripts/verify.mjs from the repo's npm scripts:
//   { steps, unused: [test-like scripts not used], skipped: [{ name, why }] }
// Tests: `test`, else `test:ci`, else `test:unit`, else every other test:*
// script (not e2e-like ones); never one that skipReason rules out.
export function verifySteps(root, pkg) {
  const s = isObject(pkg?.scripts) ? pkg.scripts : {};
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const steps = [];
  const skipped = [];
  const subTests = Object.keys(s).filter((n) => n.startsWith("test:")).sort();
  // Every test-like script is judged, so each one ruled out is listed.
  const ok = new Set();
  for (const name of ["test", ...subTests, "check"]) {
    if (typeof s[name] !== "string") continue;
    const why = name === "test" && NPM_STUB.test(s[name]) ? "it's npm's placeholder" : skipReason(s[name]);
    if (why) skipped.push({ name, why });
    else ok.add(name);
  }
  const run = (name) => (name === "test" ? "npm test" : `npm run ${name}`);
  const used = new Set();
  if (ok.has("test")) {
    steps.push({ name: "unit tests", cmd: "npm test", limit: 240 });
    used.add("test");
  } else {
    const usable = subTests.filter((n) => ok.has(n));
    const pick = ["test:ci", "test:unit"].find((n) => ok.has(n));
    for (const n of pick ? [pick] : usable.filter((x) => !/e2e|playwright|cypress|integration/.test(x))) {
      steps.push({ name: n, cmd: run(n), limit: 240 });
      used.add(n);
    }
  }
  if (ok.has("check")) {
    steps.push({ name: "check", cmd: run("check"), limit: 180 });
    used.add("check");
  }
  if (typeof s.typecheck === "string") steps.push({ name: "types", cmd: "npm run typecheck", limit: 180 });
  else if (deps.typescript && fs.existsSync(path.join(root, "tsconfig.json")))
    steps.push({ name: "types", cmd: "npx tsc --noEmit", limit: 180 });
  if (typeof s.lint === "string") steps.push({ name: "lint", cmd: "npm run lint", limit: 180 });
  if (typeof s.build === "string") steps.push({ name: "production build", cmd: "npm run build", limit: 600, full: true });
  const skippedNames = new Set(skipped.map((x) => x.name));
  const unused = Object.keys(s).filter((n) => isTestLike(n) && !used.has(n) && !skippedNames.has(n));
  return { steps, unused, skipped };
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

// --- package.json, edited in place ------------------------------------------------

// A tiny scanner over JSON text: where each member of the object starting at
// `open` (a "{") sits. { close, members: [{ key, keyStart, valueStart, valueEnd }] }
function scanObject(text, open) {
  const ws = (i) => {
    while (/\s/.test(text[i] ?? "")) i++;
    return i;
  };
  const str = (i) => {
    for (i++; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') return i + 1;
    }
    throw new Error("unterminated string");
  };
  const value = (i) => {
    if (text[i] === '"') return str(i);
    if (text[i] === "{" || text[i] === "[") {
      let depth = 0;
      for (; i < text.length; i++) {
        if (text[i] === '"') i = str(i) - 1;
        else if (text[i] === "{" || text[i] === "[") depth++;
        else if (text[i] === "}" || text[i] === "]") if (--depth === 0) return i + 1;
      }
      throw new Error("unbalanced brackets");
    }
    const m = /^[^,}\]\s]+/.exec(text.slice(i));
    if (!m) throw new Error("bad value");
    return i + m[0].length;
  };
  if (text[open] !== "{") throw new Error("not an object");
  const members = [];
  let i = ws(open + 1);
  if (text[i] === "}") return { close: i, members };
  for (;;) {
    if (text[i] !== '"') throw new Error("expected a key");
    const keyStart = i;
    const keyEnd = str(i);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    i = ws(keyEnd);
    if (text[i] !== ":") throw new Error("expected :");
    const valueStart = ws(i + 1);
    const valueEnd = value(valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = ws(valueEnd);
    if (text[i] === ",") i = ws(i + 1);
    else if (text[i] === "}") return { close: i, members };
    else throw new Error("expected , or }");
  }
}

// The leading whitespace of the line `at` is on.
const lineIndent = (text, at) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1))[0];

// package.json (a readJsonFile result) with `add` ([[name, command]]) added to
// its scripts: spliced into the text, so everything else stays byte for byte.
// { text, reformatted }: reformatted when it couldn't be spliced safely and
// the file was rewritten as plain JSON instead.
export function addScripts(read, add) {
  const expected = structuredClone(read.data);
  expected.scripts = { ...(isObject(read.data.scripts) ? read.data.scripts : {}), ...Object.fromEntries(add) };
  const body = read.body;
  const { eol } = read;
  const unit = typeof read.indent === "string" ? read.indent : " ".repeat(read.indent);
  const entry = ([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  try {
    const top = scanObject(body, body.search(/\S/));
    const scripts = top.members.find((m) => m.key === "scripts");
    let out;
    if (scripts) {
      const inner = scanObject(body, scripts.valueStart);
      const outer = lineIndent(body, scripts.keyStart);
      if (!inner.members.length) {
        const block = `{${eol}${add.map((a) => `${outer}${unit}${entry(a)}`).join(`,${eol}`)}${eol}${outer}}`;
        out = body.slice(0, scripts.valueStart) + block + body.slice(inner.close + 1);
      } else {
        const last = inner.members.at(-1);
        const multiline = body.slice(scripts.valueStart, inner.close).includes("\n");
        const ins = multiline
          ? add.map((a) => `,${eol}${lineIndent(body, last.keyStart)}${entry(a)}`).join("")
          : add.map((a) => `, ${entry(a)}`).join("");
        out = body.slice(0, last.valueEnd) + ins + body.slice(last.valueEnd);
      }
    } else {
      const last = top.members.at(-1);
      if (!last || !body.slice(0, top.close).includes("\n")) throw new Error("no place for scripts");
      const ind = lineIndent(body, last.keyStart);
      const block = `,${eol}${ind}"scripts": {${eol}${add.map((a) => `${ind}${unit}${entry(a)}`).join(`,${eol}`)}${eol}${ind}}`;
      out = body.slice(0, last.valueEnd) + block + body.slice(last.valueEnd);
    }
    if (JSON.stringify(JSON.parse(out)) !== JSON.stringify(expected)) throw new Error("splice changed something else");
    return { text: `${read.bom ? BOM : ""}${out}`, reformatted: false };
  } catch {
    return { text: formatJson(expected, read), reformatted: true };
  }
}

// --- ignore lines and the old kit ----------------------------------------------------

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

// The old per-repo kit's files (install.mjs), which this doesn't replace.
export function oldKitFiles(root) {
  const hooks = path.join(root, ".claude", "hooks");
  let hookFiles = [];
  try {
    hookFiles = fs.readdirSync(hooks).filter((f) => f === "guard-config.json" || /guard.*\.mjs$/.test(f));
  } catch {}
  return [
    ...hookFiles.map((f) => `.claude/hooks/${f}`),
    ...kitNamedAgents(path.join(root, ".claude", "agents")).map((f) => path.relative(root, f).split(path.sep).join("/")),
  ];
}

// Why setup in `mode` can't write what it writes, checked before anything is
// written (the kit config itself is checked separately): package.json or the
// mode's settings file unreadable, a file where the acceptance library needs
// a folder, a symlink or junction on the way, or the guide's own problems.
// kit-migrate runs the same checks before it changes anything.
// `acceptance: false` leaves the library out (accFiles is then empty).
// { problems, pkg, settingsRel, settings, ignoreRel, accFiles }
export function setupProblems(root, mode, { acceptance = true } = {}) {
  const abs = (rel) => path.join(root, ...rel.split("/"));
  const problems = [];
  const pkg = readJsonFile(abs("package.json"));
  if (pkg.error) problems.push(`package.json ${pkg.error}. Fix it first.`);
  const settingsRel = mode === "just-me" ? ".claude/settings.local.json" : ".claude/settings.json";
  const settings = readJsonFile(abs(settingsRel));
  if (settings.error) problems.push(`${settingsRel} ${settings.error}. Fix it by hand first; it is merged, never replaced.`);
  else if (settings.exists && settings.data.enabledPlugins !== undefined && !isObject(settings.data.enabledPlugins))
    problems.push(`\`enabledPlugins\` in ${settingsRel} isn't an object. Fix it by hand first.`);
  const ignoreRel =
    mode === "just-me"
      ? path.relative(root, path.resolve(root, git(["rev-parse", "--git-path", "info/exclude"], root) ?? ".git/info/exclude")).split(path.sep).join("/")
      : ".gitignore";
  const accFiles = acceptance ? acceptanceFiles().map((f) => `${ACCEPTANCE_REL}/${f}`) : [];
  for (const rel of new Set(accFiles.flatMap((f) => [ACCEPTANCE_REL, path.posix.dirname(f)]))) {
    const st = fs.statSync(abs(rel), { throwIfNoEntry: false });
    if (st && !st.isDirectory()) problems.push(`${rel} exists but isn't a folder, so the acceptance library can't go there. Move it aside first.`);
  }
  const links = new Set(); // each link once, however many files sit behind it
  for (const rel of [CONFIG_REL, PROJECT_REL, VERIFY_REL, "package.json", ignoreRel, settingsRel, ...accFiles]) {
    const link = findLink(abs(rel), root);
    if (link && !links.has(link) && links.add(link)) problems.push(`${path.relative(root, link) || rel} is a symlink or junction; the kit never writes through one. Replace it with a real file or folder.`);
  }
  // A file where one of its files' folders must be.
  for (const rel of [CONFIG_REL, PROJECT_REL, VERIFY_REL, settingsRel]) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const st = fs.statSync(abs(dir), { throwIfNoEntry: false });
      if (st && !st.isDirectory()) problems.push(`${dir} is a file, but ${rel} goes in a folder of that name. Move it aside first.`);
    }
  }
  problems.push(...guideTargetProblems(root));
  return { problems: [...new Set(problems)], pkg, settingsRel, settings, ignoreRel, accFiles };
}

// --- main ------------------------------------------------------------------------

function main() {
  const USAGE = "Usage: orchestrator-kit-init [--mode just-me|whole-repo] [--proof-pages local|publish] [--no-acceptance] [--dry-run] [--force]\n       orchestrator-kit-init --guide-only [--dry-run]";
  const argv = process.argv.slice(2);
  let mode = "just-me";
  let proofPages = null;
  let dryRun = false;
  let force = false;
  let guideOnly = false;
  let noAcceptance = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--guide-only") guideOnly = true;
    else if (a === "--no-acceptance") noAcceptance = true;
    else if (a === "--force") force = true;
    else if (a === "--mode") mode = argv[++i];
    else if (a.startsWith("--mode=")) mode = a.slice(7);
    else if (a === "--proof-pages") proofPages = argv[++i] ?? "";
    else if (a.startsWith("--proof-pages=")) proofPages = a.slice(14);
    else if (a === "--help" || a === "-h") {
      console.log(
        `${USAGE}\n  --proof-pages  local (default): proof pages stay in the notes folder; publish: also published as private claude.ai pages (work repos)\n  --no-acceptance  this repo has no web app or HTTP API to drive: no acceptance library, and PRs don't need one to have run\n  --force       replaces .claude/orchestrator-kit.json only if it can't be used (the old file is kept as a .bak); files that work are never replaced\n  --guide-only  copies only the verification guide template's missing files into ${GUIDE_REL}/; writes nothing else`,
      );
      return 0;
    } else return fail(`Unknown option: ${a}\n${USAGE}`);
  }
  if (guideOnly && (force || noAcceptance || argv.some((a) => a.startsWith("--mode") || a.startsWith("--proof-pages")))) return fail(`--guide-only takes only --dry-run.\n${USAGE}`);
  if (!["just-me", "whole-repo"].includes(mode)) return fail(`--mode must be just-me or whole-repo, not ${mode ?? "nothing"}.\n${USAGE}`);
  if (proofPages !== null && !["local", "publish"].includes(proofPages))
    return fail(`--proof-pages must be local or publish, not ${proofPages || "nothing"}.\n${USAGE}`);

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

  // --- only the guide's template ----------------------------------------------------
  if (guideOnly) {
    const targetProblems = guideTargetProblems(root);
    if (targetProblems.length) return fail(`Nothing was written:\n${targetProblems.map((p) => `  - ${p}`).join("\n")}`);
    const lines = [];
    copyGuide(
      root,
      (rel, text) => dryRun || writeFile(abs(rel), text, { stopAt: root }),
      (status, rel, detail) => lines.push(`  ${dryRun && status !== "skipped" ? `would ${{ wrote: "write", updated: "update" }[status]}` : status}  ${rel} (${detail})`),
    );
    console.log(`Orchestrator kit: verification guide template only, in ${root}${dryRun ? " -- dry run, nothing written" : ""}\n\n${lines.join("\n")}`);
    const seen = BROWSER_FOLDERS.filter((f) => !alreadyIgnored(root, f, false));
    if (seen.length)
      console.log(
        `\nHint: git doesn't ignore ${seen.join(" or ")}, where browser tools leave page snapshots and logs. orchestrator-kit-init (without --guide-only) adds what's missing to the mode's ignore lines; or add it yourself.`,
      );
    return 0;
  }

  const old = oldKitFiles(root);
  if (old.length)
    return fail(
      `This repo has the old per-repo kit (${old.join(", ")}); migrate it with /kit-migrate (orchestrator-kit-migrate) instead of running kit-init. Nothing was written.`,
    );

  // --- check everything it will read or merge, before writing anything --------
  const problems = [];
  let config = null;
  let replaceConfig = false;
  const existedBefore = fs.existsSync(abs(CONFIG_REL));
  if (existedBefore) {
    try {
      config = loadConfig(root);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      if (force) replaceConfig = e.reason;
      else
        problems.push(
          `${e.message} Fix it by hand, then run this again. As a last resort, --force replaces it with the template (your file is kept as a .bak, and your settings in it are lost from the config).`,
        );
    }
  }
  const branches = defaultBranch(root);
  const protectedBranches = [branches.branch ?? "main"];
  if (protectedBranches[0] !== "main" && branchExists(root, "main")) protectedBranches.push("main");
  const configText = fs
    .readFileSync(path.join(templates, "orchestrator-kit.json"), "utf8")
    .replace(/"protectedBranches": \[[^\]]*\]/, `"protectedBranches": [${protectedBranches.map((b) => JSON.stringify(b)).join(", ")}]`)
    .replace(/"proofPages": "[a-z]*"/, `"proofPages": "${proofPages ?? "local"}"`)
    .replace(/"acceptance": true/, `"acceptance": ${!noAcceptance}`);
  config ??= JSON.parse(configText);
  const acceptance = !noAcceptance && needsLibrary(config);
  const setup = setupProblems(root, mode, { acceptance });
  problems.push(...setup.problems);
  const { pkg, settingsRel, settings, ignoreRel, accFiles } = setup;
  if (problems.length) {
    // Each problem once: a link on the way to both the guide and other files is one link.
    console.error(`Nothing was written:\n${[...new Set(problems)].map((p) => `  - ${p}`).join("\n")}`);
    return 1;
  }

  // --- the changes ----------------------------------------------------------------
  const report = []; // [status, path, detail]
  const warnings = [];
  const did = (status, rel, detail) =>
    report.push([
      dryRun && status !== "skipped" ? `would ${{ wrote: "write", replaced: "replace", updated: "update" }[status]}` : status,
      rel,
      detail,
    ]);
  // A file git can restore exactly (tracked, no changes) needs no backup.
  const restorable = (file) => {
    const rel = path.relative(root, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    return (
      spawnSync("git", ["ls-files", "--error-unmatch", "--", rel], { cwd: root }).status === 0 &&
      spawnSync("git", ["diff", "--quiet", "HEAD", "--", rel], { cwd: root }).status === 0
    );
  };
  // Backups go in the git folder, where git never shows them (a copy of
  // settings.local.json can hold tokens): one folder per run,
  // <git common dir>/orchestrator-kit-backups/<timestamp>/<repo path>.
  let backupRun = null;
  const backupPath = (file) => {
    if (!backupRun) {
      const base = path.join(path.resolve(commonDir), "orchestrator-kit-backups", timestamp());
      backupRun = base;
      for (let i = 2; fs.existsSync(backupRun); i++) backupRun = `${base}-${i}`;
    }
    const rel = path.relative(root, file);
    return path.join(backupRun, rel.startsWith("..") || path.isAbsolute(rel) ? path.join("_outside", path.basename(file)) : rel);
  };
  // Writes `rel`; returns a note about the backup, if one was made.
  const put = (rel, content) => {
    if (dryRun) return "";
    const file = path.resolve(root, rel);
    const saved = writeFile(file, content, { backupTo: restorable(file) ? null : backupPath(file), stopAt: root });
    return saved ? `; old file kept as ${path.relative(root, saved).split(path.sep).join("/")}` : "";
  };

  // The config.
  if (replaceConfig) {
    const note = put(CONFIG_REL, configText);
    did("replaced", CONFIG_REL, `it couldn't be used: ${replaceConfig}${note}`);
  } else if (fs.existsSync(abs(CONFIG_REL))) did("skipped", CONFIG_REL, "exists and works; kept");
  else {
    put(CONFIG_REL, configText);
    did("wrote", CONFIG_REL, `protectedBranches: ${protectedBranches.join(", ")}${branches.source ? ` (default branch from ${branches.source})` : ""}; proofPages: ${proofPages ?? "local"}${noAcceptance ? "; acceptance: false" : ""}`);
    if (branches.warning) warnings.push(branches.branch ? branches.warning : `${branches.warning} For now it's ["main"].`);
  }

  // The project file.
  if (fs.existsSync(abs(PROJECT_REL))) did("skipped", PROJECT_REL, "exists; kept");
  else {
    put(PROJECT_REL, fs.readFileSync(path.join(templates, "project.md"), "utf8"));
    did("wrote", PROJECT_REL, "fill it in");
  }

  // The verification guide: the template's files that aren't there yet. An
  // existing file is never replaced.
  copyGuide(root, put, did);

  // npm scripts and the verify script.
  const scripts = pkg.exists && isObject(pkg.data.scripts) ? pkg.data.scripts : {};
  const ownVerify = typeof scripts.verify === "string" && !scripts.verify.includes("scripts/verify.mjs");
  const detected = pkg.exists ? verifySteps(root, pkg.data) : { steps: [], unused: [], skipped: [] };
  const hasFast = detected.steps.some((s) => !s.full);
  if (ownVerify) did("skipped", VERIFY_REL, "the repo has its own verify script");
  else if (fs.existsSync(abs(VERIFY_REL))) did("skipped", VERIFY_REL, "exists; kept");
  else {
    const template = fs.readFileSync(path.join(templates, "verify.mjs"), "utf8");
    put(VERIFY_REL, hasFast ? renderVerify(template, detected.steps) : template);
    did("wrote", VERIFY_REL, hasFast ? `steps from package.json: ${detected.steps.map((s) => s.name).join(", ")}` : "EXAMPLE steps; edit them");
    if (!hasFast)
      warnings.push(
        `No fast check (tests, types or lint) was found in package.json, so ${VERIFY_REL} keeps the template's EXAMPLE steps, which probably don't fit this repo. Edit them before relying on verify; it fails until it has at least one fast step that works.`,
      );
  }
  for (const s of detected.skipped) warnings.push(`npm script "${s.name}" not used for verify: ${s.why}.`);
  if (detected.unused.length && !ownVerify)
    warnings.push(`Test-like npm scripts not used for verify: ${detected.unused.join(", ")}. Add them to ${VERIFY_REL} if they should run.`);

  // The acceptance library: each template file not already there.
  if (!acceptance) did("skipped", `${ACCEPTANCE_REL}/`, `this repo has no acceptance library${config.acceptance === false ? ': "acceptance": false' : ""}`);
  else {
    const wrote = [];
    const kept = [];
    for (const f of accFiles) {
      if (fs.existsSync(abs(f))) kept.push(f);
      else {
        put(f, fs.readFileSync(path.join(templates, ...f.split("/")), "utf8"));
        wrote.push(f);
      }
    }
    const short = (list) => list.map((f) => f.slice(ACCEPTANCE_REL.length + 1)).join(", ");
    if (!wrote.length) did("skipped", `${ACCEPTANCE_REL}/`, `has ${short(kept)}; kept`);
    else did(kept.length ? "updated" : "wrote", `${ACCEPTANCE_REL}/`, `added ${short(wrote)}${kept.length ? `; kept ${short(kept)}` : ""}`);
  }

  if (pkg.exists) {
    const add = [];
    if (ownVerify)
      warnings.push(
        `package.json already has its own verify script (${JSON.stringify(scripts.verify)}); it and verify:full are left alone, and the stop gate runs the config's verifyCommand (\`${config.verifyCommand}\`).`,
      );
    else {
      if (scripts.verify === undefined) add.push(["verify", "node scripts/verify.mjs"]);
      if (scripts["verify:full"] === undefined) add.push(["verify:full", "node scripts/verify.mjs --full"]);
    }
    if (acceptance && scripts.acceptance === undefined) add.push(["acceptance", ACCEPTANCE_SCRIPT]);
    else if (acceptance && !String(scripts.acceptance).includes("acceptance/playwright.config"))
      warnings.push(
        `package.json already has an acceptance script (${JSON.stringify(scripts.acceptance)}); it's left alone. The kit's acceptance library runs with \`${ACCEPTANCE_SCRIPT}\`.`,
      );
    if (add.length) {
      const { text, reformatted } = addScripts(pkg, add);
      const note = put("package.json", text);
      did("updated", "package.json", `added npm scripts: ${add.map((a) => a[0]).join(", ")}${note}`);
      if (reformatted) warnings.push("package.json couldn't be edited in place, so it was rewritten as plain JSON; check the diff.");
    } else did("skipped", "package.json", ownVerify ? `has its own verify script${acceptance ? ", and an acceptance script" : ""}` : `has the verify${acceptance ? ", verify:full and acceptance" : " and verify:full"} scripts`);
  }

  // Ignore lines.
  const ignore =
    mode === "just-me"
      ? [`/${CONFIG_REL}`, `/${path.posix.dirname(PROJECT_REL)}/`, "/.claude/settings.local.json", dirPattern(config.notesDir), dirPattern(config.worktreesDir), ...BROWSER_FOLDERS]
      : [dirPattern(config.notesDir), dirPattern(config.worktreesDir), ...BROWSER_FOLDERS];
  const missing = [...new Set(ignore)].filter((p) => !alreadyIgnored(root, p, mode === "whole-repo"));
  if (missing.length) {
    const t = readTextFile(abs(ignoreRel));
    const before = t.exists && !t.error ? t.text : "";
    const nl = t.exists ? t.eol : "\n";
    const sep = before && !before.endsWith("\n") ? nl : "";
    const header = `# orchestrator kit${mode === "just-me" ? " (just for me)" : ""}`;
    const note = put(ignoreRel, `${before}${sep}${[header, ...missing].join(nl)}${nl}`);
    did("updated", ignoreRel, `ignores ${missing.join(", ")}${note}`);
  } else did("skipped", ignoreRel, `already ignores ${ignore.join(", ")}`);

  // Conflicting plugins off.
  const plugins = config.conflictingPlugins ?? [];
  if (plugins.length) {
    const data = structuredClone(settings.exists ? settings.data : {});
    data.enabledPlugins ??= {};
    const changed = plugins.filter((p) => data.enabledPlugins[p] !== false);
    const was = changed.filter((p) => p in data.enabledPlugins).map((p) => `${p} was ${JSON.stringify(data.enabledPlugins[p])}`);
    for (const p of changed) data.enabledPlugins[p] = false;
    if (changed.length) {
      const note = put(settingsRel, formatJson(data, settings));
      did(settings.exists ? "updated" : "wrote", settingsRel, `switched off ${changed.join(", ")}${was.length ? ` (${was.join("; ")})` : ""}${note}`);
    } else did("skipped", settingsRel, `already switches off ${plugins.join(", ")}`);
  }

  // Whole repo: files meant to be committed that .gitignore would hide.
  const toCommit = [CONFIG_REL, PROJECT_REL, ...(ownVerify ? [] : [VERIFY_REL]), ...(mode === "whole-repo" ? [settingsRel] : []), ...accFiles];
  const hidden =
    mode === "whole-repo" ? toCommit.filter((rel) => spawnSync("git", ["check-ignore", "-q", "--no-index", "--", rel], { cwd: root }).status === 0) : [];
  // The guide is committed in both modes.
  const guideHidden = spawnSync("git", ["check-ignore", "-q", "--no-index", "--", `${GUIDE_REL}/SKILL.md`], { cwd: root }).status === 0;
  if (guideHidden)
    warnings.push(
      `git ignores ${GUIDE_REL}/, which is meant to be committed in both modes (ticket worktrees need it). Add it anyway with: git add -f ${GUIDE_REL}`,
    );
  if (hidden.length)
    warnings.push(
      `.gitignore ignores ${hidden.join(", ")}, so a plain \`git add\` won't commit them. Add them anyway with: git add -f ${hidden.join(" ")}`,
    );
  if (force && !replaceConfig) warnings.push("--force: nothing to replace. It only replaces a kit config that can't be used; files that work are kept.");

  // --- report ---------------------------------------------------------------------
  const label = mode === "just-me" ? "just for me" : "whole repo";
  console.log(`Orchestrator kit setup (${label}) in ${root}${dryRun ? " -- dry run, nothing written" : ""}\n`);
  const width = Math.max(...report.map(([s]) => s.length));
  for (const [status, rel, detail] of report) console.log(`  ${status.padEnd(width)}  ${rel}${detail ? ` (${detail})` : ""}`);
  if (warnings.length) console.log(`\n${warnings.map((w) => `WARNING: ${w}`).join("\n")}`);

  const base = config.protectedBranches?.[0] ?? protectedBranches[0];
  const commitFiles = ownVerify ? "package.json" : `${VERIFY_REL} and package.json`;
  const left = [
    `Fill in ${PROJECT_REL}: every "<fill in>" (the /kit-init skill does this with you, from CLAUDE.md, package.json and the repo).`,
    `Commit ${commitFiles}${mode === "whole-repo" ? `, ${CONFIG_REL}, ${PROJECT_REL}, .gitignore and ${settingsRel}` : ""} to ${base}${mode === "whole-repo" ? "" : " (the config and project file stay on this machine, in " + ignoreRel + ")"}, and push it: ticket worktrees are made from origin/${base}, so they have no verify until then.`,
    `Write and prove the verification guide, ${GUIDE_REL}/ (the /kit-verify-guide skill), then commit it to ${base} and push it, in both modes: ticket worktrees need it.`,
    "Test account: set the env vars named in the verification guide in the OS (Windows: Edit environment variables for your account; macOS/Linux: your shell profile), never in a .env file. Open a new terminal afterwards.",
    `Linter: ignore ${config.worktreesDir.replace(/\/*$/, "")}/** (ESLint flat config: globalIgnores([".claude/worktrees/**"])), and the same for any tool that globs the whole repo.`,
    ".dockerignore: add .claude, if the repo has a Docker build.",
  ];
  if (acceptance) {
    const deps = pkg.exists ? { ...(pkg.data.dependencies ?? {}), ...(pkg.data.devDependencies ?? {}) } : {};
    const steps = deps["@playwright/test"] ? PLAYWRIGHT_INSTALL.slice(1) : PLAYWRIGHT_INSTALL;
    left.push(
      `Acceptance library: install its tools with ${steps.map((s) => `\`${s}\``).join(" then ")}, and commit ${ACCEPTANCE_REL}/ (and the package.json change) to ${base} with the rest. It runs against the app named by ACCEPTANCE_BASE_URL: \`npm run acceptance\`. Keep ${ACCEPTANCE_REL}/ out of the unit test runner's and the linter's globs (vitest or jest \`exclude\`, ESLint ignores): its specs only run under Playwright.`,
    );
  }
  // A kept config that says otherwise than --proof-pages isn't changed.
  if (proofPages && existedBefore && !replaceConfig && (config.proofPages ?? "local") !== proofPages)
    left.push(`Proof pages: ${CONFIG_REL} was kept, and it says "proofPages": "${config.proofPages ?? "local"}". To use ${proofPages}, set "proofPages": "${proofPages}" in it.`);
  if (noAcceptance && needsLibrary(config))
    left.push(`No acceptance library: ${CONFIG_REL} was kept, and it doesn't say so. Set "acceptance": false in it, or PRs still need the library to have run.`);
  if (!pkg.exists)
    left.push(`No package.json: set verifyCommand in ${CONFIG_REL} to the repo's check command (e.g. "node scripts/verify.mjs"), and worktreeSetup to its install step.`);
  console.log(`\nLeft for you:\n${left.map((l, i) => `  ${i + 1}. ${l}`).join("\n")}`);
  console.log("\nThen run orchestrator-kit-doctor to check the setup.");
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
    console.error(
      e instanceof ForbiddenWrite || e instanceof LinkError || e instanceof WriteError ? `${e.message} Stopped part way; check git status.` : `orchestrator-kit-init failed: ${e?.stack ?? e}`,
    );
    process.exitCode = 1;
  }
}
