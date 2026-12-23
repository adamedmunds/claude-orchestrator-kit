// Shared config loader for the orchestrator-kit hooks.
// Reads .claude/orchestrator-kit.json from the repo the project folder is in
// (see findConfigRoot). Its presence is
// what switches the kit on: with none, the folder isn't in a kit repo, and
// every hook allows or does nothing (the plugin's hooks run in every repo).
// In a file that exists, missing keys fall back to the defaults below, so a
// partial file is fine. A file that exists but isn't valid JSON, or a known
// key with a value of the wrong type, is an error, never "use the defaults".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inside, samePath } from "./worktrees.mjs";

// The kit's agents as hooks see them: plugin agents are namespaced
// (<plugin>:<agent>) in agent_type, for the main session and subagents alike.
// A bare "orchestrator" or "implementer" is some other agent (a project's own
// copy, say), not the kit's.
export const PLUGIN = "orchestrator-kit";
export const ORCHESTRATOR = `${PLUGIN}:orchestrator`;
export const IMPLEMENTER = `${PLUGIN}:implementer`;
export const VERIFIER = `${PLUGIN}:verifier`;

// The acceptance library's folder, at the root of every checkout (the main
// checkout and each ticket worktree). Only the verifier writes it.
export const ACCEPTANCE_DIR = "acceptance";

// The config file, relative to the project root.
export const CONFIG_FILE = path.join(".claude", "orchestrator-kit.json");
export const configPath = (root) => path.join(root, CONFIG_FILE);

// The folder whose .claude/orchestrator-kit.json applies to `start`, or null
// when none does (not a kit repo). A session can start in a subfolder, in a
// ticket worktree (inside the main checkout or anywhere else), or through a
// junction or symlink, and a gitignored config, or one not yet on the base
// branch, exists only in the main checkout. So, without calling git (a broken
// git can't sway it):
//   1. `start` with links resolved (as given if that fails);
//   2. then each folder up from it, in turn:
//      - it has the config: that folder;
//      - it has a .git folder: a repo root with no config, so null (a repo
//        nested in a kit repo isn't the kit's);
//      - it has a .git file: a linked worktree's (gitdir <X>/.git/worktrees/
//        <name>) means its main checkout is <X>, which is the answer if it has
//        the config, else null; any other gitdir (a submodule's) is a repo
//        root with no config, so null.
// The home folder's own .claude is skipped: it's Claude Code's user folder,
// not a project's. Anything but "not there" when checking for the config (a
// permissions error, say) counts as there, so loadConfig then fails closed on
// it; a .git file that can't be read or understood throws ConfigError, so the
// hooks deny instead of going quiet.
export function findConfigRoot(start) {
  const home = os.homedir();
  const hasConfig = (dir) => {
    if (samePath(dir, home)) return false;
    try {
      fs.statSync(configPath(dir));
      return true;
    } catch (e) {
      return !(e.code === "ENOENT" || e.code === "ENOTDIR");
    }
  };
  let dir = path.resolve(start);
  try {
    dir = fs.realpathSync(dir);
  } catch {}
  for (;; dir = path.dirname(dir)) {
    if (hasConfig(dir)) return dir;
    const dotGit = path.join(dir, ".git");
    let st = null;
    try {
      st = fs.statSync(dotGit);
    } catch (e) {
      if (!(e.code === "ENOENT" || e.code === "ENOTDIR")) throw gitfileError(dotGit, e.code ?? e.message);
    }
    if (st?.isDirectory()) return null;
    if (st) {
      let text;
      try {
        text = fs.readFileSync(dotGit, "utf8");
      } catch (e) {
        throw gitfileError(dotGit, e.code ?? e.message);
      }
      const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(text.replace(/^\uFEFF/, ""));
      if (!m) throw gitfileError(dotGit, "no gitdir line");
      const gitdir = path.resolve(dir, m[1]);
      const worktreesDir = path.dirname(gitdir);
      const gitDir = path.dirname(worktreesDir);
      const isLinkedWorktree =
        path.basename(worktreesDir).toLowerCase() === "worktrees" && path.basename(gitDir).toLowerCase() === ".git";
      if (!isLinkedWorktree) return null; // a submodule or other repo root
      const main = path.dirname(gitDir);
      return hasConfig(main) ? main : null;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

const gitfileError = (file, reason) =>
  new ConfigError(
    file,
    reason,
    `${file} can't be read (${reason}), so the hooks can't tell whether this folder is in an orchestrator-kit repo. Fix or remove it.`,
  );

export const DEFAULTS = {
  notesDir: "docs/agents/",
  protectedBranches: ["main"],
  merge: { blockSquash: true, askOwner: true },
  blockedCommands: [],
  verifyCommand: "npm run verify",
  maxVerifyBounces: 2,
  // Parallel tickets: scripts/worktree.mjs and the orchestrator prompt.
  worktreesDir: ".claude/worktrees/", // one worktree per ticket, inside the main checkout
  maxTickets: 3, // tickets in flight at once (read by the orchestrator, not enforced)
  worktreeCopy: [".env", ".env.local"], // gitignored files copied into a new worktree
  worktreeSetup: ["npm ci"], // run in a new worktree; an entry may be { dir, command }
  ticketPattern: "^[a-z][a-z0-9]*-\\d+$", // ticket keys, matched lowercased (e.g. abc-123)
  branchPrefix: "feat/", // ticket branches are <branchPrefix><ticket>-<slug>
  // Plugins with their own workflow (plans, worktrees, implementer agents,
  // review loops) that pull the orchestrator off the kit's flow; repo setup
  // switches them off for the repo (enabledPlugins: false).
  conflictingPlugins: ["superpowers@claude-plugins-official"],
  // true: the repo has the acceptance library (acceptance/, added by repo
  // setup), and the doctor fails without it. false: it has none (no web app
  // to drive), so its PRs don't need the library to have run. Configs from
  // before it existed lack the key: null, "not said", which waives nothing
  // (the doctor only warns). See needsLibrary.
  acceptance: null,
  // Where a ticket's proof page goes: "local" keeps it in the notes folder
  // (personal repos); "publish" also publishes it as a private claude.ai
  // page to share with teammates (work repos). Configs from before it
  // existed lack the key, so the default is "local".
  proofPages: "local",
  // PRs opened before the PR gates (recorded by /kit-migrate): pushes to
  // their branches aren't gated on evidence. Each { "number": 12, "branch": "feat/abc-12-x" }.
  legacyPrs: [],
};

// Whether a ticket's evidence needs a run of the whole acceptance library:
// yes, unless the config says the repo has none.
export const needsLibrary = (config) => config?.acceptance !== false;

// The same, from the config that applies to `dir` (the evidence folder, so
// the main checkout's config, which the PR gates read too). One that isn't
// there or can't be used says nothing, so yes.
export function needsLibraryAt(dir) {
  try {
    const root = findConfigRoot(dir);
    return needsLibrary(root && loadConfig(root));
  } catch (e) {
    if (e instanceof ConfigError) return true;
    throw e;
  }
}

export function projectRoot(input) {
  return process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
}

// Thrown when orchestrator-kit.json exists but can't be used (unreadable, invalid
// JSON, not an object, a known key with a value of the wrong type). The guards
// deny on it: falling back to the defaults, or reading `null` as "no protected
// branches", would quietly drop the project's own rules.
export class ConfigError extends Error {
  constructor(file, reason, message) {
    super(
      message ??
        `orchestrator-kit.json can't be used (${reason}), so the hooks can't tell what's allowed. Fix ${file} (it must be a plain JSON object, no comments); a missing key uses its default.`,
    );
    this.file = file;
    this.reason = reason;
  }
}

// What each known key must hold when it's present. A missing key keeps its
// default; unknown keys are left alone.
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.length > 0;
const listOf = (ok) => (v) => Array.isArray(v) && v.every(ok);
const isCount = (v) => Number.isInteger(v) && v >= 0;
// A relative folder that stays inside the checkout it's resolved from (no
// absolute or drive paths, no climbing out with ..).
const insideCheckout = (v) => {
  const base = path.resolve(os.tmpdir(), "orchestrator-kit-checkout");
  const at = path.resolve(base, v);
  return samePath(at, base) || inside(base, at);
};
const TYPES = {
  notesDir: [isText, "a non-empty string (a folder)"],
  protectedBranches: [listOf(isText), "a list of branch names (non-empty strings)"],
  merge: [
    (v) => isObject(v) && ["blockSquash", "askOwner"].every((k) => v[k] === undefined || typeof v[k] === "boolean"),
    'an object, like { "blockSquash": true, "askOwner": true }',
  ],
  blockedCommands: [
    listOf(
      (r) =>
        isObject(r) &&
        isText(r.command) &&
        (r.args === undefined || listOf((a) => typeof a === "string")(r.args)) &&
        (r.reason === undefined || typeof r.reason === "string"),
    ),
    'a list of objects, each { "command": "...", "args": ["..."] } (args and reason optional)',
  ],
  verifyCommand: [isText, "a non-empty string (a command)"],
  maxVerifyBounces: [isCount, "a whole number, 0 or more"],
  worktreesDir: [
    (v) => isText(v) && insideCheckout(v),
    'a folder inside the main checkout, as a relative path like ".claude/worktrees/" (worktrees outside the checkout aren\'t supported)',
  ],
  maxTickets: [(v) => Number.isInteger(v) && v > 0, "a whole number, 1 or more"],
  worktreeCopy: [listOf(isText), "a list of file paths (non-empty strings)"],
  worktreeSetup: [
    listOf((e) => isText(e) || (isObject(e) && isText(e.command) && (e.dir === undefined || isText(e.dir)))),
    'a list of commands, each a string or { "dir": "...", "command": "..." }',
  ],
  ticketPattern: [isText, "a non-empty string (a regular expression)"],
  branchPrefix: [(v) => typeof v === "string", "a string"],
  conflictingPlugins: [listOf(isText), "a list of plugin names (non-empty strings, like \"name@marketplace\")"],
  acceptance: [(v) => typeof v === "boolean", "true or false"],
  proofPages: [(v) => v === "local" || v === "publish", '"local" or "publish"'],
  legacyPrs: [
    listOf((p) => isObject(p) && Number.isInteger(p.number) && p.number > 0 && isText(p.branch) && Object.keys(p).every((k) => k === "number" || k === "branch")),
    'a list of PRs, each { "number": 12, "branch": "feat/abc-12-x" }',
  ],
};

// A short spelling of a bad value for the error message.
function shown(v) {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

// The project's config over the defaults. No file: null (not a kit repo; the
// hooks allow or do nothing). A file that exists but can't be used: throws
// ConfigError.
export function loadConfig(root) {
  const file = configPath(root);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw new ConfigError(file, e.code ?? e.message);
  }
  let user;
  try {
    user = JSON.parse(text.replace(/^\uFEFF/, "")); // Windows editors may add a BOM
  } catch (e) {
    throw new ConfigError(file, `invalid JSON: ${e.message}`);
  }
  if (!isObject(user)) throw new ConfigError(file, "not a JSON object");
  for (const [key, [ok, want]] of Object.entries(TYPES))
    if (Object.hasOwn(user, key) && !ok(user[key]))
      throw new ConfigError(file, `\`${key}\` must be ${want}, not ${shown(user[key])}`);
  return loadFrom(user);
}

const loadFrom = (user) => ({
  ...DEFAULTS,
  ...user,
  merge: { ...DEFAULTS.merge, ...(user.merge ?? {}) },
});

export function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => resolve(raw));
  });
}

export function emitDecision(decision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    }),
  );
}
