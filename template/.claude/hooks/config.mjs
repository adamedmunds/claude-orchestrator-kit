// Shared config loader for the orchestrator-kit hooks.
// Reads .claude/hooks/guard-config.json from the project; missing keys fall
// back to the defaults below, so a partial file (or no file) is fine. A file
// that exists but isn't valid JSON is an error, never "use the defaults".
import fs from "node:fs";
import path from "node:path";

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

// Thrown when guard-config.json exists but can't be used (unreadable, invalid
// JSON, not an object). The guards deny on it: falling back to the defaults
// would quietly drop the project's own protected branches and blocked commands.
export class ConfigError extends Error {
  constructor(file, reason) {
    super(
      `guard-config.json can't be read (${reason}), so the hooks can't tell what's allowed. Fix ${file} (it must be a JSON object); a missing file uses the defaults.`,
    );
    this.file = file;
    this.reason = reason;
  }
}

// The project's config over the defaults. No file: defaults only. A file that
// exists but can't be used: throws ConfigError.
export function loadConfig(root) {
  const file = path.join(root, ".claude", "hooks", "guard-config.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return loadFrom({});
    throw new ConfigError(file, e.code ?? e.message);
  }
  let user;
  try {
    user = JSON.parse(text.replace(/^\uFEFF/, "")); // Windows editors may add a BOM
  } catch (e) {
    throw new ConfigError(file, `invalid JSON: ${e.message}`);
  }
  if (!user || typeof user !== "object" || Array.isArray(user))
    throw new ConfigError(file, "not a JSON object");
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
