#!/usr/bin/env node
// One command for "is this change sound?". Prints only the failing step's
// tail so the output stays short enough for an agent to act on.
//
//   node scripts/verify.mjs          # fast gate (run after every implementation)
//   node scripts/verify.mjs --full   # fast gate + slow steps (before a PR)
//
// EDIT THE STEPS for your project. Each step: a name, a shell command, and a
// time limit in seconds (a step that runs over counts as a failure). Mark slow
// steps (production build, e2e) with `full: true`.
//
// The limits are generous on purpose: with parallel tickets, several worktrees
// (up to `maxTickets` in .claude/orchestrator-kit.json) may run verify at the
// same time on one machine, and everything gets slower. The implementer stop
// hook's own timeout (1200s in the orchestrator-kit plugin's hooks/hooks.json)
// must stay above the fast steps' total.
import { spawnSync } from "node:child_process";

const steps = [
  { name: "unit tests", cmd: "npm test", limit: 240 },
  { name: "types", cmd: "npx tsc --noEmit", limit: 180 },
  { name: "lint", cmd: "npm run lint", limit: 180 },
  { name: "production build", cmd: "npm run build", limit: 600, full: true },
];

const full = process.argv.includes("--full");
const TAIL_LINES = 60;
const run = steps.filter((s) => full || !s.full);
// A gate that checks nothing must not pass.
if (!steps.some((s) => !s.full)) {
  console.log("verify: no fast steps configured; edit scripts/verify.mjs");
  process.exit(1);
}
let failed = 0;

for (const step of run) {
  const started = Date.now();
  let res;
  // On a busy machine a step sometimes fails to start at all (no pid); that
  // isn't a failure of the code, so try it again after a short pause. A step
  // that started is never run again, whatever its result.
  for (let attempt = 1; attempt <= 4; attempt++) {
    res = spawnSync(step.cmd, {
      shell: true,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: step.limit * 1000,
    });
    if (!res.error || res.pid) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * attempt);
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (res.status === 0) {
    console.log(`PASS  ${step.name} (${secs}s)`);
    continue;
  }
  failed++;
  if (res.error?.code === "ETIMEDOUT") {
    console.log(`FAIL  ${step.name}: took longer than ${step.limit}s (stopped)`);
    continue;
  }
  console.log(
    `FAIL  ${step.name} (${secs}s): \`${step.cmd}\` ${res.pid ? `exited ${res.status ?? res.signal}` : `didn't start: ${res.error?.message}`}`,
  );
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().split(/\r?\n/);
  console.log(
    out
      .slice(-TAIL_LINES)
      .map((l) => `    ${l}`)
      .join("\n"),
  );
}

console.log(failed ? `\nverify: ${failed} step(s) failed` : `\nverify: all ${run.length} steps passed`);
process.exit(failed ? 1 : 0);
