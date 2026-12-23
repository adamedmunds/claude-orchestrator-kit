// SubagentStop hook (matcher: the kit's verifier, orchestrator-kit:verifier).
// The verifier may change nothing but acceptance/ in its ticket worktree, and
// nothing in the main checkout. The verifier guard only sees the file tools;
// Bash and PowerShell can write anything (`sed -i`, `git checkout -- src`,
// `npm i`), so this gate checks the result instead (see scope.mjs): every
// path changed since the verifier started in its worktree, and the
// uncommitted files in the main checkout (whose commits move on with every
// merged PR the orchestrator pulls, and aren't the verifier's).
//
// Which worktree: the verifier ends its report with `WORKTREE: <path>`, the
// ticket worktree it checked (read like the implementer's: its final message
// or its SubagentHandback report). The line is required, must name a ticket
// worktree (not the main checkout), and, when its spawn prompt names
// worktrees, one of those. A folder in another repo can't be checked from
// here: the verifier may stop the first time, loudly, unless its prompt names
// a worktree of this repo and not that folder.
//
// What happens:
//   - a path it changed from a clean state: sent back with how to put it
//     back, at most maxVerifyBounces times (the implementer's verify budget);
//   - a path that already had uncommitted changes when it started (maybe not
//     its doing), anything in the main checkout (shared with the orchestrator
//     and the owner: never the agent's to undo), no start record (can't
//     tell), or the budget used up: it may
//     stop, loudly (stop-gate.mjs's warnLoudly: the scope warnings file in the
//     notes folder, read by the orchestrator, and a message to the user).
//
// With no .claude/orchestrator-kit.json (not a kit repo) it lets the verifier
// stop. In a kit repo, if the gate can't tell (git gives no answer, a config
// that can't be used), it sends the verifier back, within the same budget,
// and then lets it stop loudly.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACCEPTANCE_DIR, DEFAULTS, findConfigRoot, loadConfig, projectRoot, readStdin, VERIFIER } from "./config.mjs";
import { inAcceptance, judge, settle } from "./scope.mjs";
import { elsewhereWarning, namedCheckouts, reports, sendBack, spawnPrompt, warnLoudly, worktreeLine } from "./stop-gate.mjs";
import { fromBashPath, GitUnknown, inOtherRepo, mainRoot, samePath, worktrees } from "./worktrees.mjs";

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
// Where a loud stop is written: known once the config and checkouts are.
let loud = { main: root, notesDir: DEFAULTS.notesDir, worktree: null };

const readCount = () => {
  try {
    return counterFile && fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) || 0 : null;
  } catch {
    return null;
  }
};
const clearCount = () => {
  try {
    if (counterFile) fs.rmSync(counterFile, { force: true });
  } catch {}
};
// Lets it stop; with `lines`, loudly.
const stop = (lines = []) => {
  clearCount();
  if (lines.length) warnLoudly({ ...loud, agent: VERIFIER, agentId: id, lines });
  process.exit(0);
};
// Sends it back, or, once the budget is used up, lets it stop loudly with
// `stillWrong`. Without a counter (no agent_id, or it can't be written),
// Claude Code's own loop guard (stop_hook_active) ends it.
const bounce = (message, stillWrong) => {
  const bounces = readCount() ?? (input.stop_hook_active ? maxBounces : 0);
  const giveUp = () => stop([`sent back ${bounces} time(s), and it's still so: ${stillWrong}`]);
  if (bounces >= maxBounces) giveUp();
  let saved = false;
  try {
    if (counterFile) {
      fs.writeFileSync(counterFile, String(bounces + 1));
      saved = true;
    }
  } catch {}
  if (!saved && input.stop_hook_active) giveUp();
  sendBack(message.replace("{n}", `attempt ${bounces + 1} of ${maxBounces}`));
};
const KEEP_LINE = "Keep the `WORKTREE:` line at the end of your report.";

try {
  if (kitError) throw kitError;
  gate();
} catch (e) {
  const why = e instanceof GitUnknown ? `git didn't run (${e.reason})` : String(e?.message ?? e);
  bounce(`The stop check failed (${why}); try again ({n}). ${KEEP_LINE}`, `the stop check couldn't run: ${why}`);
}

function gate() {
  try {
    maxBounces = loadConfig(kitRoot)?.maxVerifyBounces ?? maxBounces;
  } catch {}
  const claimed = worktreeLine(reports(input));

  const main = mainRoot(root);
  const all = main ? worktrees(main) : [];
  if (!main || !all.length) throw new GitUnknown(root, main ? "git listed no checkouts" : "not a checkout");
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) stop(); // removed since the check at the start
  maxBounces = config.maxVerifyBounces;
  loud = { main, notesDir: config.notesDir, worktree: claimed ?? null };

  const tickets = all.slice(1);
  // The worktrees it was sent to, if its spawn prompt names any.
  const prompt = spawnPrompt(input);
  const given = namedCheckouts(prompt, tickets);
  if (!claimed)
    bounce(
      `End your report with a line \`WORKTREE: <absolute path>\` naming the ticket worktree you checked, so the stop check can confirm you changed nothing outside ${ACCEPTANCE_DIR}/ there ({n}). ${given.length ? `You were given: ${given.join(", ")}` : `Ticket worktrees: ${tickets.join(", ") || "none"}`}`,
      "its report has no WORKTREE line, so nothing was checked",
    );
  const want = path.resolve(main, fromBashPath(claimed));
  const dir = tickets.find((w) => samePath(w, want)) ?? null;
  const elsewhere = !dir && inOtherRepo(want, main) ? want : null; // the folder it checked, when that's in another repo
  if (!dir && !elsewhere)
    bounce(
      `Your report says WORKTREE: ${want}, which isn't a ticket worktree of this repo ({n}). Name the worktree you were given (not the main checkout). ${given.length ? `You were given: ${given.join(", ")}` : `Ticket worktrees: ${tickets.join(", ") || "none"}`}`,
      `its WORKTREE line names ${want}, which isn't a ticket worktree, so nothing was checked`,
    );
  const sentThere = dir ? given.some((g) => samePath(g, dir)) : namedCheckouts(prompt, [elsewhere]).length > 0;
  if (given.length && !sentThere)
    bounce(
      `Your report says WORKTREE: ${want}, but you were sent to ${given.join(", ")} ({n}). Check the worktree you were given, and name it on the WORKTREE line; if you worked somewhere else by mistake, say so in your report.`,
      `its WORKTREE line names ${want}, but its brief names ${given.join(", ")}; checked neither`,
    );
  loud.worktree = want;

  const { recorded, findings, heads } = judge({
    root,
    agentId: id,
    main,
    notesDir: config.notesDir,
    checks: [
      ...(dir ? [{ dir, allowed: inAcceptance }] : []),
      { dir: main, allowed: () => false, uncommittedOnly: true },
    ],
  });
  const where = (f) => `${f.path}${samePath(f.dir, main) ? " (main checkout)" : ""}`;
  // The main checkout is shared with the orchestrator and the owner: what
  // changed there is never the verifier's to undo, only to report (loudly).
  const inMain = findings.filter((f) => samePath(f.dir, main));
  const mine = findings.filter((f) => f.before === "clean" && !samePath(f.dir, main));
  const unsure = findings.filter((f) => f.before !== "clean" && !samePath(f.dir, main));
  const warnings = elsewhere ? [elsewhereWarning(elsewhere)] : [];
  if (!recorded) warnings.push("no start record (SubagentStart didn't record one), so commits weren't checked and uncommitted files couldn't be told apart");
  if (inMain.length)
    warnings.push(
      `uncommitted changes in the main checkout appeared or changed during the run (the verifier changes nothing there; whose they are needs checking, and nobody was told to undo them): ${inMain.map((f) => f.path).join(", ")}`,
    );
  if (unsure.length)
    warnings.push(
      `changed during the run, but ${recorded ? "they already had uncommitted changes when it started, so they may not be its doing" : "whose they are is unknown"}: ${unsure.map(where).join(", ")}`,
    );

  if (mine.length) {
    const byDir = {};
    for (const f of mine) (byDir[f.dir] ??= []).push(f.path);
    const undo = Object.entries(byDir)
      .map(([d, ps]) => `in ${d}: ${ps.join(", ")}. Put ${ps.length > 1 ? "them" : "it"} back as at your start (\`git -C '${d}' checkout ${heads[d]} -- '<path>'\`, or remove a file you created)`)
      .join("; ");
    const leave = unsure.length || inMain.length
      ? ` These you must not touch (they had uncommitted changes before you started, or they're in the main checkout); say in your report that they changed: ${[...unsure, ...inMain].map(where).join(", ")}.`
      : "";
    bounce(
      `You changed files you mustn't ({n}): the verifier changes nothing but ${ACCEPTANCE_DIR}/ in its ticket worktree, and nothing in the main checkout, by any tool. ${undo}.${leave} If the app needs a change for a check to pass, that's a FAIL for your report, not a fix. ${KEEP_LINE}`,
      [`changed from a clean state: ${mine.map(where).join(", ")}`, ...warnings].join("; "),
    );
  }
  if (warnings.length) stop(warnings);
  // Clean: the records move on (scope.mjs's settle).
  try {
    settle(root, id, dir);
  } catch {}
  stop();
}
