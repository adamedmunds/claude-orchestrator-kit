// PreToolUse hook (Edit|Write|NotebookEdit). While ticket worktrees exist,
// implementers build in their ticket's worktree (`worktreesDir`, default
// .claude/worktrees/<ticket>), so an edit to the main checkout is a mistake:
// it would land on the protected branch instead of the ticket branch.
// Allowed in the main checkout: the notes folder (mockups, briefs), but not
// its runs/<run>/evidence/ folders. With no worktrees, or when the main
// checkout is on a branch that isn't protected (single-folder work),
// implementers may work there. Only the kit's own implementer (agent_type
// "orchestrator-kit:implementer") is checked.
// The verifier's files are always off limits to it: the acceptance library
// (acceptance/ in any checkout) and the evidence folders. Those are checked
// on the real path (links resolved, Windows \\?\ prefixes dropped); a path
// that can't be placed, or a file_path and notebook_path naming different
// files, is denied.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it does nothing. In a kit repo, if it can't tell, it blocks: unreadable hook input,
// an orchestrator-kit.json that exists but can't be used, git not giving an
// answer, or an error in the guard itself is a deny, never an allow.
import path from "node:path";
import { ACCEPTANCE_DIR, ConfigError, emitDecision, findConfigRoot, IMPLEMENTER, loadConfig, projectRoot, readStdin } from "./config.mjs";
import { branchOf, GitUnknown, inside, isEvidence, mainRoot, plainPath, realPath, samePath, worktrees } from "./worktrees.mjs";
import { scopeWarningsFile } from "./stop-gate.mjs";

let reason;
try {
  reason = decide(await readStdin());
} catch (e) {
  reason =
    e instanceof GitUnknown
      ? `Couldn't check where this edit belongs: git didn't run in ${e.dir} (${e.reason}). Try the edit again.`
      : e instanceof ConfigError
        ? `${e.message} The edit is blocked until then.`
        : `The implementer guard failed (${e?.message ?? e}), so the edit is blocked. Try it again.`;
}
if (reason) emitDecision("deny", reason);
process.exit(0);

// Why the edit is denied, or null to allow it.
function decide(raw) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {}
  const root = projectRoot(input);
  const kitRoot = findConfigRoot(root);
  if (!kitRoot) return null; // not a kit repo: nothing to guard
  if (!input || typeof input !== "object" || Array.isArray(input))
    return "The implementer guard couldn't read the hook input, so the edit is blocked. Try it again.";
  if (input.agent_type !== IMPLEMENTER) return null;

  const main = mainRoot(root);
  if (!main) return null; // not in a git repo
  // The main checkout's config, which is usually the one found above; the one
  // found above if the main checkout has none.
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) return null; // removed since the check above
  const { notesDir, protectedBranches } = config;
  // Once git has found the main checkout, "not a checkout" or an empty list
  // from the next calls is git contradicting itself: unknown, so block.
  const all = worktrees(main);
  if (!all.length) throw new GitUnknown(main, "git listed no checkouts");
  // The verifier's files: the acceptance library (acceptance/ at the root of
  // any checkout) and the evidence (<notesDir>/runs/<run>/evidence/ in the
  // main checkout). An implementer never writes them, worktrees or not.
  // Checked on the real path (links resolved, \\?\ prefixes dropped), for
  // every path the call names.
  const given = [input.tool_input?.file_path, input.tool_input?.notebook_path].filter((p) => p !== undefined && p !== null && p !== "");
  if (given.some((p) => typeof p !== "string")) throw new Error("a file path in the tool input isn't text");
  const reals = [];
  for (const p of given) {
    const plain = plainPath(p);
    if (plain === null) return `The implementer guard can't place ${p} in a folder (a device or volume path), so the edit is blocked. Use the file's ordinary absolute path.`;
    reals.push(realPath(path.resolve(input.cwd || main, plain)));
  }
  if (reals.length === 2 && !samePath(reals[0], reals[1]))
    return `The tool input names two different files (file_path ${given[0]}, notebook_path ${given[1]}), so the edit is blocked.`;
  // A network path (\\host\share\..., an admin share like \\host\C$\... too)
  // can be any folder, this repo's included, under another name: allowed only
  // when it resolves inside one of the repo's checkouts, where the checks
  // below apply.
  const checkouts = all.map((co) => realPath(co));
  for (const at of reals)
    if (/^[\\/]{2}/.test(at) && !checkouts.some((co) => samePath(co, at) || inside(co, at)))
      return `The implementer guard can't place the network path ${at} (it may be this repo under another name), so the edit is blocked. Use the file's local absolute path.`;
  for (const at of reals) {
    const lib = all.find((co) => inside(realPath(path.join(co, ACCEPTANCE_DIR)), at));
    if (lib)
      return `${path.relative(realPath(lib), at).split(path.sep).join("/")} is in the acceptance library, which only the verifier writes. Leave it alone; if a check there looks wrong after your change, say so in your report.`;
    if (isEvidence(main, notesDir, at))
      return `${path.relative(realPath(main), at).split(path.sep).join("/")} is ticket evidence, which only the verifier writes. Leave it alone.`;
    if (samePath(at, realPath(scopeWarningsFile(main, notesDir))))
      return "The scope warnings file is written by the kit's stop checks and read by the orchestrator; leave it alone. If something in it is about your work, say so in your report.";
  }
  if (all.length <= 1) return null; // only the main checkout
  const branch = branchOf(main);
  if (branch === null) throw new GitUnknown(main, "git said the main checkout isn't a checkout");
  if (!protectedBranches.includes(branch)) return null; // main checkout on a feature branch

  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? "";
  if (!target) return null;
  const abs = path.resolve(input.cwd || main, target);
  if (!inside(main, abs)) return null; // outside the repo (scratchpad etc.)
  if (all.slice(1).some((wt) => inside(wt, abs))) return null; // in a ticket worktree
  if (inside(path.join(main, notesDir), abs)) return null; // notes and mockups

  const rel = path.relative(main, abs).split(path.sep).join("/");
  const list = all.slice(1).map((w) => path.relative(main, w).split(path.sep).join("/"));
  return `${rel} is in the main checkout, which stays on ${branch}. Edit the file in your ticket's worktree instead (one of: ${list.join(", ")}), using that folder's path. If you weren't given a worktree, stop and say so in your report.`;
}
