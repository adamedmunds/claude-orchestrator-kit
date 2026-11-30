// PreToolUse hook (Edit|Write|NotebookEdit). The verifier proves behaviour;
// it writes only two kinds of file:
//   - acceptance scripts: <ticket worktree>/acceptance/** (any linked
//     worktree of the repo, never the main checkout);
//   - evidence: <main checkout>/<notesDir>/runs/<run>/evidence/**.
// Everything else is denied: code, the brief, the main checkout's
// acceptance/ folder, files outside the repo. Only the kit's own verifier
// (agent_type "orchestrator-kit:verifier") is checked. Paths are compared
// with links resolved, so a junction inside acceptance/ can't lead a write
// elsewhere, and Windows \\?\ prefixes dropped; a device or volume path,
// which can't be placed, is denied. These guards only see the file tools: the
// verifier's stop gate (verifier-stop.mjs) checks what it changed any other
// way.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it does nothing. In a kit repo, if it can't tell, it
// blocks: unreadable hook input, no file path, an orchestrator-kit.json that
// exists but can't be used, git not giving an answer, or an error in the
// guard itself is a deny, never an allow.
import path from "node:path";
import { ACCEPTANCE_DIR, ConfigError, emitDecision, findConfigRoot, loadConfig, projectRoot, readStdin, VERIFIER } from "./config.mjs";
import { GitUnknown, inside, isEvidence, mainRoot, plainPath, realPath, samePath, worktrees } from "./worktrees.mjs";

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

  // Every path the call names: file_path (Edit, Write) and notebook_path
  // (NotebookEdit). Both given, they must be the same file.
  const given = [input.tool_input?.file_path, input.tool_input?.notebook_path].filter((p) => p !== undefined && p !== null && p !== "");
  if (!given.length || given.some((p) => typeof p !== "string")) return "The verifier guard couldn't tell which file this writes, so it's blocked.";
  const plains = given.map(plainPath);
  const bad = given.find((p, i) => plains[i] === null);
  if (bad !== undefined) return `The verifier guard can't place ${bad} in a folder (a device or volume path), so the write is blocked. Use the file's ordinary absolute path.`;
  const main = mainRoot(root);
  if (!main) return `${root} isn't in a git repo, so the verifier guard can't find the ticket worktrees. The write is blocked.`;
  // The main checkout's config, which is usually the one found above; the one
  // found above if the main checkout has none.
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) return null; // removed since the check above
  const all = worktrees(main);
  if (!all.length) throw new GitUnknown(main, "git listed no checkouts");

  const reals = plains.map((p) => realPath(path.resolve(input.cwd || main, p)));
  if (reals.length === 2 && !samePath(reals[0], reals[1]))
    return `The tool input names two different files (file_path ${given[0]}, notebook_path ${given[1]}), so the write is blocked.`;
  const abs = reals[0];
  // Acceptance scripts, in a ticket worktree.
  if (all.slice(1).some((wt) => inside(realPath(path.join(wt, ACCEPTANCE_DIR)), abs))) return null;
  // Evidence: runs/<run>/evidence/<file...> in the main checkout's notes folder.
  if (isEvidence(main, config.notesDir, abs)) return null;

  const shown = inside(main, abs) ? path.relative(main, abs).split(path.sep).join("/") : abs;
  const notes = config.notesDir.replace(/\\/g, "/").replace(/\/*$/, "/");
  return `The verifier doesn't write ${shown}. It writes only acceptance scripts (${ACCEPTANCE_DIR}/ in a ticket worktree) and evidence (${notes}runs/<ticket>-<slug>/evidence/ in the main checkout, by absolute path). If something else needs changing, say so in your report.`;
}
