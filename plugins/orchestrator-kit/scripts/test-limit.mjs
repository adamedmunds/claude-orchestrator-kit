#!/usr/bin/env node
// How many acceptance cases may run at once on this computer, whichever
// tickets, repos and runs they belong to.
//
//   orchestrator-kit-test-limit            says what the limit is
//   orchestrator-kit-test-limit 6          sets it
//   orchestrator-kit-test-limit default    goes back to half the computer's threads
//
// The number is in the folder where the cases queue. The acceptance helper
// (templates/acceptance/_kit/ac.ts, caseLimit) reads it there each time a
// case looks for a place. It can't import this file, so the folder, the
// file's name and the default are written down in both.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeWrite, userConfigDir } from "./kit-lib.mjs";

const USAGE = "Usage: orchestrator-kit-test-limit [<number, 1 to 999> | default]";
const NUMBER = /^[1-9]\d{0,2}$/;
const file = path.join(userConfigDir(), "orchestrator-kit", "acceptance", "limit");
const threads = os.availableParallelism?.() ?? os.cpus().length;
const usual = Math.max(1, Math.floor(threads / 2));

// The number set on this computer, or null.
function setNumber() {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return NUMBER.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const [want, ...extra] = args;
if (extra.length || (want !== undefined && want !== "default" && !NUMBER.test(want))) {
  console.error(USAGE);
  process.exit(1);
}
const before = setNumber() ?? usual;
try {
  if (want === "default") fs.rmSync(file, { force: true });
  else if (want) safeWrite(file, `${want}\n`);
} catch (e) {
  console.error(`Couldn't change the limit: ${e.message}`);
  process.exit(1);
}
const own = setNumber();
const limit = own ?? usual;
const was = want && before !== limit ? ` (it was ${before})` : "";
console.log(`Up to ${limit} acceptance ${limit === 1 ? "case runs" : "cases run"} at once on this computer${was}, counting every ticket and repo.`);
console.log(own ? `Set on this computer. The default is ${usual}, half its ${threads} threads.` : `That is the default, half this computer's ${threads} threads.`);
