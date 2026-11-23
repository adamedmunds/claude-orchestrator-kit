// PreToolUse hook (Edit|Write|NotebookEdit). While ticket worktrees exist,
// implementers build in their ticket's worktree (`worktreesDir`, default
// .claude/worktrees/<ticket>), so an edit to the main checkout is a mistake:
// it would land on the protected branch instead of the ticket branch.
// Allowed in the main checkout: the notes folder (mockups, briefs). With no
// worktrees, or when the main checkout is on a branch that isn't protected
// (single-folder work), implementers may work there.
import path from "node:path";
import { emitDecision, loadConfig, projectRoot, readStdin } from "./config.mjs";
import { branchOf, inside, mainRoot, worktrees } from "./worktrees.mjs";

const raw = await readStdin();
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}
if (input.agent_type !== "implementer") process.exit(0);

const main = mainRoot(projectRoot(input));
if (!main) process.exit(0);
const all = worktrees(main);
if (all.length <= 1) process.exit(0); // only the main checkout
const { notesDir, protectedBranches } = loadConfig(main);
if (!protectedBranches.includes(branchOf(main))) process.exit(0); // main checkout on a feature branch

const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? "";
if (!target) process.exit(0);
const abs = path.resolve(input.cwd || main, target);
if (!inside(main, abs)) process.exit(0); // outside the repo (scratchpad etc.)
if (all.slice(1).some((wt) => inside(wt, abs))) process.exit(0); // in a ticket worktree
if (inside(path.join(main, notesDir), abs)) process.exit(0); // notes and mockups

const rel = path.relative(main, abs).split(path.sep).join("/");
const list = all.slice(1).map((w) => path.relative(main, w).split(path.sep).join("/"));
emitDecision(
  "deny",
  `${rel} is in the main checkout, which stays on ${branchOf(main)}. Edit the file in your ticket's worktree instead (one of: ${list.join(", ")}), using that folder's path. If you weren't given a worktree, stop and say so in your report.`,
);
process.exit(0);
