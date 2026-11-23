// SubagentStop hook (matcher: implementer). Before an implementer may hand
// work back, the project's verify command (guard-config.json, default
// `npm run verify`) must pass. On failure it is sent back to fix (exit 2,
// failures on stderr), at most maxVerifyBounces times per agent; after that it
// may stop and the orchestrator sees the failure when it re-runs verify itself.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, projectRoot, readStdin } from "./config.mjs";

const raw = await readStdin();
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  // run verify anyway
}

const root = projectRoot(input);
const { verifyCommand, maxVerifyBounces } = loadConfig(root);

// Count bounces per implementer. Without an agent_id there's no safe key (a
// shared one would let one agent use up another's budget), so fall back to
// Claude Code's own loop guard: bounce once, unless already continuing.
const id = input.agent_id ? String(input.agent_id).replace(/[^\w-]/g, "") : null;
const slug = path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
const counterFile = id ? path.join(os.tmpdir(), `orch-kit-bounces-${slug}-${id}`) : null;
const bounces = counterFile
  ? Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : 0) || 0
  : input.stop_hook_active
    ? maxVerifyBounces
    : 0;

const res = spawnSync(verifyCommand, {
  cwd: root,
  shell: true,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});

if (res.status === 0) {
  if (counterFile) fs.rmSync(counterFile, { force: true });
  process.exit(0);
}
if (bounces >= maxVerifyBounces) {
  // Give up for now, but reset so a resumed run (e.g. a review fix round via
  // SendMessage) gets a fresh budget instead of an open gate.
  if (counterFile) fs.rmSync(counterFile, { force: true });
  process.exit(0);
}

if (counterFile) fs.writeFileSync(counterFile, String(bounces + 1));
process.stderr.write(
  `\`${verifyCommand}\` failed (attempt ${bounces + 1} of ${maxVerifyBounces}). Fix these before handing back; if a failure is outside your brief, say so in your report instead of working around it.\n\n${res.stdout ?? ""}${res.stderr ?? ""}`,
);
process.exit(2);
