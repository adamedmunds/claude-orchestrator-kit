// Shared config loader for the orchestrator-kit hooks.
// Reads .claude/orchestrator-kit.json, found in the project folder or the
// nearest folder above it that has one (see findConfigRoot). Its presence is
// what switches the kit on: with none, the folder isn't in a kit repo, and
// every hook allows or does nothing (the plugin's hooks run in every repo).
// In a file that exists, missing keys fall back to the defaults below, so a
// partial file is fine. A file that exists but isn't valid JSON, or a known
// key with a value of the wrong type, is an error, never "use the defaults".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The kit's agents as hooks see them: plugin agents are namespaced
// (<plugin>:<agent>) in agent_type, for the main session and subagents alike.
// A bare "orchestrator" or "implementer" is some other agent (a project's own
// copy, say), not the kit's.
export const PLUGIN = "orchestrator-kit";
export const ORCHESTRATOR = `${PLUGIN}:orchestrator`;
export const IMPLEMENTER = `${PLUGIN}:implementer`;

// The config file, relative to the project root.
export const CONFIG_FILE = path.join(".claude", "orchestrator-kit.json");
export const configPath = (root) => path.join(root, CONFIG_FILE);

// The folder whose .claude/orchestrator-kit.json applies to `start`: `start`
// itself or the nearest folder above it that has one, or null when none does
// (not a kit repo). Walking up matters: a session can start in a ticket
// worktree (they live inside the main checkout, under worktreesDir) or in a
// subfolder, and a gitignored config, or one not yet on the base branch,
// exists only in the main checkout. No git call, so a broken git can't sway
// it. Anything but "not there" (a permissions error, say) counts as there, so
// loadConfig then fails closed on it instead of the hooks going quiet. The
// home folder is skipped: ~/.claude is Claude Code's user folder, not a
// project's.
export function findConfigRoot(start) {
  const home = path.resolve(os.homedir());
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (dir !== home) {
      try {
        fs.statSync(configPath(dir));
        return dir;
      } catch (e) {
        if (!(e.code === "ENOENT" || e.code === "ENOTDIR")) return dir;
      }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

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
};

export function projectRoot(input) {
  return process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
}

// Thrown when orchestrator-kit.json exists but can't be used (unreadable, invalid
// JSON, not an object, a known key with a value of the wrong type). The guards
// deny on it: falling back to the defaults, or reading `null` as "no protected
// branches", would quietly drop the project's own rules.
export class ConfigError extends Error {
  constructor(file, reason) {
    super(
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
  worktreesDir: [isText, "a non-empty string (a folder)"],
  maxTickets: [(v) => Number.isInteger(v) && v > 0, "a whole number, 1 or more"],
  worktreeCopy: [listOf(isText), "a list of file paths (non-empty strings)"],
  worktreeSetup: [
    listOf((e) => isText(e) || (isObject(e) && isText(e.command) && (e.dir === undefined || isText(e.dir)))),
    'a list of commands, each a string or { "dir": "...", "command": "..." }',
  ],
  ticketPattern: [isText, "a non-empty string (a regular expression)"],
  branchPrefix: [(v) => typeof v === "string", "a string"],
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
