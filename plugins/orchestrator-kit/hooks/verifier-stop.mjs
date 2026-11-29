// SubagentStop hook (matcher: the kit's verifier, orchestrator-kit:verifier).
// The verifier may change nothing in its ticket worktree but acceptance/.
// The verifier guard only sees the file tools; Bash and PowerShell can write
// anything (`sed -i`, `git checkout -- src`, `npm i`), so this gate checks the
// result instead: before the verifier may hand back, every path changed in
// its worktree since it started (commits and uncommitted files; see
// scope.mjs) must be under acceptance/. Otherwise it's sent back to put them
// back, at most maxVerifyBounces times per agent (the same budget as the
// implementer's verify bounces); after that it may stop, and its report is
// what the orchestrator has to go on.
//
// Which worktree: the verifier ends its report with `WORKTREE: <path>`, the
// ticket worktree it checked (read like the implementer's: its final message
// or its SubagentHandback report). The line is required, and must name a
// ticket worktree, not the main checkout.
//
// With no .claude/orchestrator-kit.json (not a kit repo) it lets the verifier
// stop. In a kit repo, if the gate can't tell (git gives no answer, a config
// that can't be used, a state file it can't use), it sends the verifier back,
// within the same budget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACCEPTANCE_DIR, DEFAULTS, findConfigRoot, loadConfig, projectRoot, readStdin, VERIFIER } from "./config.mjs";
import { inAcceptance, recordStart, scopeOf } from "./scope.mjs";
import { reports, sendBack, worktreeLine } from "./stop-gate.mjs";
import { fromBashPath, GitUnknown, mainRoot, samePath, worktrees } from "./worktrees.mjs";

let input = {};
try {
  const parsed = JSON.parse(await readStdin());
  if (parsed && typeof parsed === "object") input = parsed;
} catch {
  // run the gate anyway
}

const root = projectRoot(input);
let kitRoot;
let kitError = null;
try {
  kitRoot = findConfigRoot(root);
} catch (e) {
  kitError = e;
  kitRoot = root;
}
if (!kitRoot) process.exit(0); // not a kit repo: let it stop
if (typeof input.agent_type === "string" && input.agent_type !== VERIFIER) process.exit(0);
const id = input.agent_id ? String(input.agent_id).replace(/[^\w-]/g, "") : null;
const slug = path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
const counterFile = id ? path.join(os.tmpdir(), `orch-kit-vbounces-${slug}-${id}`) : null;
let maxBounces = DEFAULTS.maxVerifyBounces;

const readCount = () => {
  try {
    return counterFile && fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) || 0 : null;
  } catch {
    return null;
  }
};
// Lets it stop, clearing the count; after a clean run, the start record moves
// to now, so a resumed run is judged on its own changes.
const pass = (clean) => {
  try {
    if (counterFile) fs.rmSync(counterFile, { force: true });
  } catch {}
  if (clean && id)
    try {
      recordStart(root, id);
    } catch {}
  process.exit(0);
};
// Sends it back, or lets it stop once the budget is used up. Without a
// counter (no agent_id, or it can't be written), Claude Code's own loop guard
// (stop_hook_active) ends it.
const bounce = (message) => {
  const bounces = readCount() ?? (input.stop_hook_active ? maxBounces : 0);
  if (bounces >= maxBounces) pass(false);
  let saved = false;
  try {
    if (counterFile) {
      fs.writeFileSync(counterFile, String(bounces + 1));
      saved = true;
    }
  } catch {}
  if (!saved && input.stop_hook_active) pass(false);
  sendBack(message.replace("{n}", `attempt ${bounces + 1} of ${maxBounces}`));
};

try {
  if (kitError) throw kitError;
  gate();
} catch (e) {
  bounce(`The stop check failed (${e?.message ?? e}); try again ({n}). Keep the \`WORKTREE:\` line at the end of your report.`);
}

function gate() {
  try {
    maxBounces = loadConfig(kitRoot)?.maxVerifyBounces ?? maxBounces;
  } catch {}
  const claimed = worktreeLine(reports(input));

  let main;
  let all = [];
  try {
    main = mainRoot(root);
    if (main) all = worktrees(main);
  } catch (e) {
    if (!(e instanceof GitUnknown)) throw e;
    bounce(`Couldn't list the checkouts: git didn't run (${e.reason}); try again ({n}). Keep the \`WORKTREE:\` line at the end of your report.`);
  }
  if (!main || !all.length)
    bounce(`Couldn't list the checkouts (${main ? "git listed none" : `git says ${root} isn't a checkout`}); try again ({n}). Keep the \`WORKTREE:\` line at the end of your report.`);
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) pass(false); // removed since the check at the start
  maxBounces = config.maxVerifyBounces;

  const tickets = all.slice(1);
  if (!claimed)
    bounce(
      `End your report with a line \`WORKTREE: <absolute path>\` naming the ticket worktree you checked, so the stop check can confirm you changed nothing outside ${ACCEPTANCE_DIR}/ there ({n}). Ticket worktrees: ${tickets.join(", ") || "none"}`,
    );
  const want = path.resolve(main, fromBashPath(claimed));
  const dir = tickets.find((w) => samePath(w, want));
  if (!dir)
    bounce(
      `Your report says WORKTREE: ${want}, which isn't a ticket worktree of this repo ({n}). Name the worktree you were given (not the main checkout). Ticket worktrees: ${tickets.join(", ") || "none"}`,
    );

  const { outside, checkedCommits, startHead } = scopeOf({ root, agentId: id, dir, main, notesDir: config.notesDir, allowed: inAcceptance });
  if (!outside.length) pass(true);
  const shown = outside.slice(0, 30).join(", ") + (outside.length > 30 ? `, and ${outside.length - 30} more` : "");
  const undo = startHead
    ? `Put each back as it was when you started: \`git -C ${dir} checkout ${startHead} -- <path>\` (or \`git -C ${dir} restore <path>\`), and remove files you created.`
    : `Put each back (\`git -C ${dir} restore <path>\`), and remove files you created.`;
  bounce(
    `You changed files outside ${ACCEPTANCE_DIR}/ in ${dir}${checkedCommits ? " since you started" : " (uncommitted)"} ({n}): ${shown}. The verifier changes nothing but ${ACCEPTANCE_DIR}/, by any tool. ${undo} If the app needs a change to pass a check, that's a FAIL for your report, not a fix. Keep the \`WORKTREE:\` line at the end of your report.`,
  );
}
