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
