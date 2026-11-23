// Shared config loader for the orchestrator-kit hooks.
// Reads .claude/hooks/guard-config.json from the project; missing keys fall
// back to the defaults below, so a partial file is fine.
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

export function loadConfig(root) {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(path.join(root, ".claude", "hooks", "guard-config.json"), "utf8"));
  } catch {
    // no file or invalid JSON: defaults only
  }
  return { ...DEFAULTS, ...user, merge: { ...DEFAULTS.merge, ...(user.merge ?? {}) } };
}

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
