// PreToolUse hook (Edit|Write|NotebookEdit). The verifier proves behaviour;
// it writes only two kinds of file:
//   - acceptance scripts: <ticket worktree>/acceptance/** (any linked
//     worktree of the repo, never the main checkout);
//   - evidence: <main checkout>/<notesDir>/runs/<run>/evidence/**.
// Everything else is denied: code, the brief, the main checkout's
// acceptance/ folder, files outside the repo. Only the kit's own verifier
// (agent_type "orchestrator-kit:verifier") is checked. Paths are compared
// with links resolved, so a junction inside acceptance/ can't lead a write
// elsewhere.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it does nothing. In a kit repo, if it can't tell, it
// blocks: unreadable hook input, no file path, an orchestrator-kit.json that
// exists but can't be used, git not giving an answer, or an error in the
// guard itself is a deny, never an allow.
import fs from "node:fs";
import path from "node:path";
import { ACCEPTANCE_DIR, ConfigError, emitDecision, findConfigRoot, loadConfig, projectRoot, readStdin, VERIFIER } from "./config.mjs";
import { GitUnknown, inside, mainRoot, worktrees } from "./worktrees.mjs";

let reason;
try {
  reason = decide(await readStdin());
} catch (e) {
  reason =
    e instanceof GitUnknown
      ? `Couldn't check where this write belongs: git didn't run in ${e.dir} (${e.reason}). Try it again.`
      : e instanceof ConfigError
        ? `${e.message} The write is blocked until then.`
        : `The verifier guard failed (${e?.message ?? e}), so the write is blocked. Try it again.`;
}
if (reason) emitDecision("deny", reason);
process.exit(0);

// `p` with links resolved: the real path of its deepest folder that exists,
// plus the rest as given.
function real(p) {
  let head = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...rest);
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.resolve(p);
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

// (A function declaration: decide() runs at the top, before any const here.)
function same(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Why the write is denied, or null to allow it.
function decide(raw) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {}
  const root = projectRoot(input);
  const kitRoot = findConfigRoot(root);
  if (!kitRoot) return null; // not a kit repo: nothing to guard
  if (!input || typeof input !== "object" || Array.isArray(input))
    return "The verifier guard couldn't read the hook input, so the write is blocked. Try it again.";
  if (input.agent_type !== VERIFIER) return null;

  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof target !== "string" || !target) return "The verifier guard couldn't tell which file this writes, so it's blocked.";
  const main = mainRoot(root);
  if (!main) return `${root} isn't in a git repo, so the verifier guard can't find the ticket worktrees. The write is blocked.`;
  // The main checkout's config, which is usually the one found above; the one
  // found above if the main checkout has none.
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) return null; // removed since the check above
  const all = worktrees(main);
  if (!all.length) throw new GitUnknown(main, "git listed no checkouts");

  const abs = real(path.resolve(input.cwd || main, target));
  // Acceptance scripts, in a ticket worktree.
  if (all.slice(1).some((wt) => inside(real(path.join(wt, ACCEPTANCE_DIR)), abs))) return null;
  // Evidence: runs/<run>/evidence/<file...> in the main checkout's notes folder.
  const runs = real(path.join(main, config.notesDir, "runs"));
  if (inside(runs, abs)) {
    const parts = path.relative(runs, abs).split(path.sep);
    if (parts.length >= 3 && same(parts[1], "evidence")) return null;
  }

  const shown = inside(main, abs) ? path.relative(main, abs).split(path.sep).join("/") : abs;
  const notes = config.notesDir.replace(/\\/g, "/").replace(/\/*$/, "/");
  return `The verifier doesn't write ${shown}. It writes only acceptance scripts (${ACCEPTANCE_DIR}/ in the ticket's worktree) and evidence (${notes}runs/<ticket>-<slug>/evidence/ in the main checkout, by absolute path). If something else needs changing, say so in your report.`;
}
