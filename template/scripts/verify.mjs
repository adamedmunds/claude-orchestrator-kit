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
import { spawnSync } from "node:child_process";

const steps = [
  { name: "unit tests", cmd: "npm test", limit: 120 },
  { name: "types", cmd: "npx tsc --noEmit", limit: 60 },
  { name: "lint", cmd: "npm run lint", limit: 60 },
  { name: "production build", cmd: "npm run build", limit: 300, full: true },
];

const full = process.argv.includes("--full");
const TAIL_LINES = 60;
const run = steps.filter((s) => full || !s.full);
let failed = 0;

for (const step of run) {
  const started = Date.now();
  const res = spawnSync(step.cmd, {
    shell: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: step.limit * 1000,
  });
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
  console.log(`FAIL  ${step.name} (${secs}s): \`${step.cmd}\` exited ${res.status ?? res.signal}`);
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
