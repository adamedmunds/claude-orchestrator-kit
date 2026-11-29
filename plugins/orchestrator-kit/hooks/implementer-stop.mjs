// SubagentStop hook (matcher: the kit's implementer, orchestrator-kit:implementer).
// Before an implementer may hand work back, the project's verify command
// (.claude/orchestrator-kit.json, default `npm run verify`) must pass in the
// folder it worked in. On failure it is
// sent back to fix (a "block" decision on stdout; see sendBack), at most maxVerifyBounces
// times per agent; after that it may stop and the orchestrator sees the
// failure when it re-runs verify itself.
//
// Which folder: the implementer ends its report with `WORKTREE: <path>` (its
// ticket worktree, or the main checkout; Git Bash /c/... paths are fine), read
// from its final message or from the report it handed over with
// SubagentHandback in this run (see reports). Without that line it uses the
// folder from this implementer's earlier report, or the main checkout when no
// ticket worktrees exist; otherwise it's sent back to add it. A `BLOCKED:`
// report without the line may stop: there's nothing to verify yet, and the
// orchestrator re-runs verify itself.
//
// Before verify, it checks the implementer left the verifier's files alone,
// by any tool (Bash and PowerShell included; see scope.mjs): nothing changed
// under acceptance/ in its folder since it started, and none of its
// ticket's evidence files (<notesDir>/runs/<ticket>-*/evidence/). If it did,
// it's sent back to put them back, within the same budget.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it lets the implementer stop. In a kit repo, if the gate itself can't tell (git gives no
// answer, orchestrator-kit.json exists but can't be used, a state file can't
// be read or written), it sends the implementer back instead of letting it
// stop, within the same budget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, findConfigRoot, IMPLEMENTER, loadConfig, projectRoot, readStdin } from "./config.mjs";
import { inAcceptance, recordStart, scopeOf } from "./scope.mjs";
import { blocked, reports, sendBack, worktreeLine } from "./stop-gate.mjs";
import { fromBashPath, GitUnknown, mainRoot, samePath, spawnRetry, worktrees } from "./worktrees.mjs";

const STDERR_LINES = 40; // tail of verify's stderr shown in the bounce message

let input = {};
try {
  const parsed = JSON.parse(await readStdin());
  if (parsed && typeof parsed === "object") input = parsed;
} catch {
  // run the gate anyway
}

// Per-agent state lives in the temp folder, keyed by the project (so two
// projects never share it) and the agent_id. Without an agent_id there's no
// safe key (a shared one would let one agent use up another's budget), so the
// gate falls back to Claude Code's own loop guard: bounce once, unless already
// continuing. CLAUDE_PROJECT_DIR is the main checkout, even for agents working
// in a worktree.
const root = projectRoot(input);
// A .git file that can't be read throws; the gate then sends the implementer
// back with the reason (see failed), as for any error in the gate.
let kitRoot;
let kitError = null;
try {
  kitRoot = findConfigRoot(root);
} catch (e) {
  kitError = e;
  kitRoot = root;
}
if (!kitRoot) process.exit(0); // not a kit repo: let it stop
// The matcher only sends the kit's implementer here; a hook input naming some
// other agent (a bare "implementer" from a project's own copy, say) isn't
// the kit's to gate.
if (typeof input.agent_type === "string" && input.agent_type !== IMPLEMENTER) process.exit(0);
const id = input.agent_id ? String(input.agent_id).replace(/[^\w-]/g, "") : null;
const slug = path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
const counterFile = id ? path.join(os.tmpdir(), `orch-kit-bounces-${slug}-${id}`) : null;
// The folder this implementer named last, for follow-up reports without it.
const folderFile = id ? path.join(os.tmpdir(), `orch-kit-worktree-${slug}-${id}`) : null;
// The bounce budget: the default until the project's config has been read
// (first thing in gate()).
let maxBounces = DEFAULTS.maxVerifyBounces;

try {
  if (kitError) throw kitError;
  gate();
} catch (e) {
  failed(e);
}

// Any unexpected error in the gate (reading or writing its state files, an
// unreadable orchestrator-kit.json) sends the implementer back rather than letting
// it stop unverified. Still bounded: it counts against the same budget, and if
// the counter itself can't be used, Claude Code's own loop guard
// (stop_hook_active) stops it bouncing forever. A BLOCKED report without a
// WORKTREE line may still stop, as it can when the gate works.
function failed(e) {
  const texts = reports(input);
  if (blocked(texts) && !worktreeLine(texts)) process.exit(0);
  let bounces = input.stop_hook_active ? maxBounces : 0;
  try {
    if (counterFile && fs.existsSync(counterFile))
      bounces = Number(fs.readFileSync(counterFile, "utf8")) || 0;
  } catch {}
  if (bounces >= maxBounces) {
    try {
      if (counterFile) fs.rmSync(counterFile, { force: true });
    } catch {}
    process.exit(0);
  }
  // The count only rises if the write worked; if it didn't, the counter can't
  // end the bouncing, so the loop guard must.
  let saved = false;
  try {
    if (counterFile) {
      fs.writeFileSync(counterFile, String(bounces + 1));
      saved = true;
    }
  } catch {}
  if (!saved && input.stop_hook_active) process.exit(0);
  sendBack(
    `The stop check failed (${e?.message ?? e}); try again (attempt ${bounces + 1} of ${maxBounces}). Keep the \`WORKTREE:\` line at the end of your report.`,
  );
}

function gate() {
  // The budget first, from the config found above, so a configured budget holds
  // even when git fails below. If the config can't be used, keep the default
  // for now: loadConfig(main) below throws again and that bounces.
  try {
    maxBounces = loadConfig(kitRoot)?.maxVerifyBounces ?? maxBounces;
  } catch {}
  const counted = counterFile
    ? Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : 0) || 0
    : null;

  const pass = () => {
    // A lock (antivirus, the indexer) mustn't turn a pass into a bounce.
    try {
      if (counterFile) fs.rmSync(counterFile, { force: true });
    } catch {}
    process.exit(0);
  };
  const bounce = (message) => {
    // Read at bounce time: maxBounces may have changed once the config loaded.
    const bounces = counted ?? (input.stop_hook_active ? maxBounces : 0);
    // Give up for now, but reset so a resumed run (e.g. a review fix round via
    // SendMessage) gets a fresh budget instead of an open gate.
    if (bounces >= maxBounces) pass();
    if (counterFile) fs.writeFileSync(counterFile, String(bounces + 1));
    sendBack(message.replace("{n}", `attempt ${bounces + 1} of ${maxBounces}`));
  };

  const texts = reports(input);
  let claimed = worktreeLine(texts);
  if (!claimed && folderFile && fs.existsSync(folderFile))
    claimed = fs.readFileSync(folderFile, "utf8").trim();
  else if (!claimed && blocked(texts)) pass();

  // The checkouts. If git can't list them, don't guess (verifying the main
  // checkout or the project folder instead would let unverified work
  // through): send it back. When git works it always lists at least the main
  // checkout.
  let main;
  let all = [];
  let failure = null;
  try {
    main = mainRoot(root);
    if (main) all = worktrees(main);
  } catch (e) {
    failure = e instanceof GitUnknown ? e.reason : String(e?.message ?? e);
  }
  if (!main || !all.length) {
    const why = failure
      ? `git didn't run (${failure})`
      : main
        ? "git listed no checkouts"
        : `git says ${root} isn't a checkout`;
    bounce(
      `Couldn't list the checkouts: ${why}; try again ({n}). Keep the \`WORKTREE:\` line at the end of your report.`,
    );
  }

  // The main checkout's config (usually the same file as above; the one found
  // above if the main checkout has none). Throws ConfigError on a file that
  // can't be used; loadConfig has checked that maxVerifyBounces is a whole
  // number.
  const config = loadConfig(main) ?? loadConfig(kitRoot);
  if (!config) pass(); // removed since the check at the start: not a kit repo
  maxBounces = config.maxVerifyBounces;

  let dir;
  if (claimed) {
    const want = path.resolve(main, fromBashPath(claimed));
    dir = all.find((w) => samePath(w, want));
    if (!dir)
      bounce(
        `Your report says WORKTREE: ${want}, which isn't a checkout of this repo ({n}). Use the absolute path of the worktree you were given. Checkouts: ${all.join(", ")}`,
      );
  } else if (all.length > 1) {
    bounce(
      `End your report with a line \`WORKTREE: <absolute path>\` naming the folder you worked in, so verify runs there ({n}). Checkouts: ${all.join(", ")}`,
    );
  } else dir = main;
  if (folderFile) fs.writeFileSync(folderFile, dir);

  // The verifier's files, changed by any tool since the implementer started
  // (scope.mjs): acceptance/ in its folder, and the evidence of its ticket's
  // runs (every run's when it worked in the main checkout).
  const ticket = samePath(dir, main) ? null : path.basename(dir).toLowerCase();
  const { outside, evidence, startHead } = scopeOf({
    root,
    agentId: id,
    dir,
    main,
    notesDir: config.notesDir,
    allowed: (p) => !inAcceptance(p),
    evidenceRuns: (run) => !ticket || run.toLowerCase() === ticket || run.toLowerCase().startsWith(`${ticket}-`),
  });
  if (outside.length || evidence.length) {
    const lines = [
      outside.length &&
        `in ${dir}, the acceptance library: ${outside.join(", ")}. Put ${outside.length > 1 ? "them" : "it"} back as ${startHead ? `it was when you started (\`git -C ${dir} checkout ${startHead} -- <path>\`, or revert your commit)` : `it was (\`git -C ${dir} restore <path>\`)`}, and remove files you created there; if a check there needs changing for your work, say so in your report`,
      evidence.length &&
        `the ticket evidence in ${path.join(main, config.notesDir, "runs")}: ${evidence.join(", ")}. Only the verifier writes evidence; say in your report what happened`,
    ].filter(Boolean);
    bounce(`You changed files only the verifier changes ({n}):\n- ${lines.join("\n- ")}\nKeep the \`WORKTREE:\` line at the end of your report.`);
  }

  const res = spawnRetry(config.verifyCommand, [], {
    cwd: dir,
    shell: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status === 0 && !res.error) {
    // A clean run: a resumed one is judged from here.
    try {
      if (id) recordStart(root, id);
    } catch {}
    pass();
  }
  // The report from stdout, the end of stderr (a crash, say), and why the
  // command didn't run, if it didn't.
  const details = [
    String(res.stdout ?? "").trim(),
    String(res.stderr ?? "")
      .trim()
      .split(/\r?\n/)
      .slice(-STDERR_LINES)
      .join("\n"),
    res.error ? `(the verify command didn't run: ${res.error.message})` : "",
  ]
    .filter(Boolean)
    .join("\n");
  bounce(
    `\`${config.verifyCommand}\` failed in ${dir} ({n}). Fix these before handing back, and keep the \`WORKTREE:\` line at the end of your report; if a failure is outside your brief, say so in your report instead of working around it.\n\n${details}`,
  );
}
