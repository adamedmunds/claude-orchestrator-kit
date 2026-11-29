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
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it lets the implementer stop. In a kit repo, if the gate itself can't tell (git gives no
// answer, orchestrator-kit.json exists but can't be used, a state file can't
// be read or written), it sends the implementer back instead of letting it
// stop, within the same budget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, findConfigRoot, IMPLEMENTER, loadConfig, projectRoot, readStdin } from "./config.mjs";
import { fromBashPath, GitUnknown, mainRoot, samePath, spawnRetry, worktrees } from "./worktrees.mjs";

const STDERR_LINES = 40; // tail of verify's stderr shown in the bounce message
const BLOCKED = /^[\s>*_-]*BLOCKED:/m;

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

// Keeps the implementer working and hands it `reason` as its next
// instruction: {"decision":"block","reason"} on stdout, exit 0, nothing on
// stderr. Not exit 2 with the reason on stderr: Claude Code reads an exit 2
// with empty stdout whose stderr says a file is missing ("No such file or
// directory", which verify output can easily contain) as a non-blocking
// error, and would let the implementer stop unverified.
function sendBack(reason) {
  // fs.writeSync, not process.stdout.write: a long verify report must be
  // written in full before exit, and stdout to a pipe isn't always synchronous.
  const buf = Buffer.from(JSON.stringify({ decision: "block", reason }));
  for (let off = 0; off < buf.length; ) {
    try {
      off += fs.writeSync(1, buf, off);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // a full pipe: wait for the reader
    }
  }
  process.exit(0);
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

  const res = spawnRetry(config.verifyCommand, [], {
    cwd: dir,
    shell: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status === 0 && !res.error) pass();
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

// The implementer's report, as the texts to search for its WORKTREE (or
// BLOCKED) line, in this order:
//   1. its final message (last_assistant_message);
//   2. the last report it handed over with the SubagentHandback tool in this
//      run. From Claude Code v2.1.271 the report goes there, and
//      last_assistant_message holds only the closing text after it. The last
//      one, so an older report can't stand in for a newer one;
//   3. when the hook input has no final message, the last text in its
//      transcript in this run.
// Never throws: an unreadable transcript just adds nothing, and the gate then
// asks for the line as it would without one.
function reports(input) {
  const own = typeof input.last_assistant_message === "string";
  const entries = currentRun(transcript(input.agent_transcript_path));
  return [own ? input.last_assistant_message : "", lastHandback(entries), own ? "" : lastText(entries)].filter((t) =>
    t.trim(),
  );
}

// The transcript entries after the latest coordinator message. A SendMessage
// resume adds to the same transcript, so a report from an earlier run (a
// BLOCKED handback, say) is still in it and mustn't stand in for this run's.
// Only a coordinator message starts a new run: stop-hook feedback and the
// handback reminder are user entries too, but a report written after them is
// this run's. A WORKTREE line from an earlier run is still remembered in the
// per-agent folder file.
function currentRun(entries) {
  for (let i = entries.length - 1; i >= 0; i--)
    if (entries[i].type === "user" && entries[i].origin?.kind === "coordinator") return entries.slice(i + 1);
  return entries;
}

// The agent's own transcript entries (agent_transcript_path), oldest first.
// A line that isn't JSON is skipped rather than hiding the rest.
function transcript(file) {
  let text;
  try {
    if (typeof file !== "string" || !file) return [];
    text = fs.readFileSync(file, "utf8");
  } catch {
    return []; // no transcript: no entries
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object") entries.push(e);
    } catch {}
  }
  return entries;
}

// What the agent says in its own turns ("assistant" entries; other entries,
// such as api-request-blob, can hold copies of the same blocks). Function
// declarations, not consts: the gate runs at the top of this module, before
// a const further down is set.
function blocks(e) {
  return e.type === "assistant" && Array.isArray(e.message?.content) ? e.message.content : [];
}

// The `message` input of the agent's last SubagentHandback call.
function lastHandback(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const calls = blocks(entries[i]).filter(
      (b) => b?.type === "tool_use" && b.name === "SubagentHandback" && typeof b.input?.message === "string",
    );
    if (calls.length) return calls[calls.length - 1].input.message;
  }
  return "";
}

// The agent's last non-empty text in the transcript.
function lastText(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== "assistant") continue;
    const c = e.message?.content;
    const text = Array.isArray(c)
      ? c
          .filter((b) => b?.type === "text")
          .map((b) => b.text)
          .join("\n")
      : String(c ?? "");
    if (text.trim()) return text;
  }
  return "";
}

// The first WORKTREE line found, going through the reports in order: in each,
// the last `WORKTREE: <path>` line, markdown decoration (bold, code, bullets)
// allowed.
function worktreeLine(texts) {
  for (const text of texts) {
    const m = [...String(text).matchAll(/^[\s>*_`-]*WORKTREE:[\s*_`]*(.+?)[\s*_`]*$/gim)].pop();
    if (m) return m[1].trim();
  }
  return null;
}

function blocked(texts) {
  return texts.some((t) => BLOCKED.test(t));
}
