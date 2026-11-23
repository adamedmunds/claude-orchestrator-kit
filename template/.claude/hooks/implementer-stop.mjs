// SubagentStop hook (matcher: implementer). Before an implementer may hand
// work back, the project's verify command (guard-config.json, default
// `npm run verify`) must pass in the folder it worked in. On failure it is
// sent back to fix (exit 2, failures on stderr), at most maxVerifyBounces
// times per agent; after that it may stop and the orchestrator sees the
// failure when it re-runs verify itself.
//
// Which folder: the implementer ends its report with `WORKTREE: <path>` (its
// ticket worktree, or the main checkout; Git Bash /c/... paths are fine).
// Without that line it uses the folder from this implementer's earlier
// report, or the main checkout when no ticket worktrees exist; otherwise it's
// sent back to add it. A `BLOCKED:` report without the line may stop: there's
// nothing to verify yet, and the orchestrator re-runs verify itself.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, projectRoot, readStdin } from "./config.mjs";
import { fromBashPath, mainRoot, samePath, worktrees } from "./worktrees.mjs";

const raw = await readStdin();
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  // run verify anyway
}

// CLAUDE_PROJECT_DIR is the main checkout, even for agents working in a worktree.
const root = projectRoot(input);
const main = mainRoot(root) ?? root;
const all = worktrees(main);
const { verifyCommand, maxVerifyBounces } = loadConfig(main);

// Count bounces per implementer. Without an agent_id there's no safe key (a
// shared one would let one agent use up another's budget), so fall back to
// Claude Code's own loop guard: bounce once, unless already continuing.
const id = input.agent_id ? String(input.agent_id).replace(/[^\w-]/g, "") : null;
const slug = path.resolve(main).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
const counterFile = id ? path.join(os.tmpdir(), `orch-kit-bounces-${slug}-${id}`) : null;
// The folder this implementer named last, for follow-up reports without it.
const folderFile = id ? path.join(os.tmpdir(), `orch-kit-worktree-${slug}-${id}`) : null;
const bounces = counterFile
  ? Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : 0) || 0
  : input.stop_hook_active
    ? maxVerifyBounces
    : 0;

function pass() {
  if (counterFile) fs.rmSync(counterFile, { force: true });
  process.exit(0);
}
function bounce(message) {
  // Give up for now, but reset so a resumed run (e.g. a review fix round via
  // SendMessage) gets a fresh budget instead of an open gate.
  if (bounces >= maxVerifyBounces) pass();
  if (counterFile) fs.writeFileSync(counterFile, String(bounces + 1));
  process.stderr.write(`${message.replace("{n}", `attempt ${bounces + 1} of ${maxVerifyBounces}`)}\n`);
  process.exit(2);
}

const message = lastMessage(input);
let claimed = worktreeLine(message);
if (claimed) claimed = path.resolve(main, fromBashPath(claimed));
else if (folderFile && fs.existsSync(folderFile)) claimed = fs.readFileSync(folderFile, "utf8").trim();
else if (/^[\s>*_-]*BLOCKED:/m.test(message)) pass();

let dir;
if (claimed) {
  dir = all.find((w) => samePath(w, claimed));
  if (!dir)
    bounce(
      `Your report says WORKTREE: ${claimed}, which isn't a checkout of this repo ({n}). Use the absolute path of the worktree you were given. Checkouts: ${all.join(", ")}`,
    );
} else if (all.length > 1) {
  bounce(
    `End your report with a line \`WORKTREE: <absolute path>\` naming the folder you worked in, so verify runs there ({n}). Checkouts: ${all.join(", ")}`,
  );
} else dir = main;
if (folderFile) fs.writeFileSync(folderFile, dir);

const res = spawnSync(verifyCommand, {
  cwd: dir,
  shell: true,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (res.status === 0) pass();
bounce(
  `\`${verifyCommand}\` failed in ${dir} ({n}). Fix these before handing back, and keep the \`WORKTREE:\` line at the end of your report; if a failure is outside your brief, say so in your report instead of working around it.\n\n${res.stdout ?? ""}${res.stderr ?? ""}`,
);

// The implementer's final message: from the hook input, else the transcript.
function lastMessage(input) {
  if (typeof input.last_assistant_message === "string") return input.last_assistant_message;
  try {
    const lines = fs.readFileSync(input.agent_transcript_path, "utf8").trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const e = JSON.parse(lines[i]);
      if (e.type !== "assistant") continue;
      const c = e.message?.content;
      const text = Array.isArray(c)
        ? c
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n")
        : String(c ?? "");
      if (text.trim()) return text;
    }
  } catch {
    // no transcript: no message
  }
  return "";
}

// The last `WORKTREE: <path>` line, markdown decoration (bold, code, bullets) allowed.
function worktreeLine(text) {
  const m = [...String(text).matchAll(/^[\s>*_`-]*WORKTREE:[\s*_`]*(.+?)[\s*_`]*$/gim)].pop();
  return m ? m[1].trim() : null;
}
