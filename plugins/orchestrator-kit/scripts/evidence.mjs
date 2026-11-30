#!/usr/bin/env node
// The evidence command: the evidence.json format, and checking a file
// against it.
//
//   orchestrator-kit-evidence format
//       prints the format (reference/evidence-format.md)
//   orchestrator-kit-evidence check <evidence.json>
//       exit 0 when the file is valid; otherwise exit 1 and list each problem
//   orchestrator-kit-evidence ready <evidence.json> --head <sha>
//       exit 0 when the file is enough to open or update a PR at commit
//       <sha> (full SHA); otherwise exit 1 and list what's missing
//
// Exit 2 for a usage error. The rules are in scripts/evidence-format.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prReadiness, readEvidence } from "./evidence-format.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage: orchestrator-kit-evidence format
       orchestrator-kit-evidence check <evidence.json>
       orchestrator-kit-evidence ready <evidence.json> --head <full commit SHA>`;

function usage(msg) {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(USAGE);
  process.exit(0);
}

if (cmd === "format") {
  if (rest.length) usage("format takes no arguments.");
  process.stdout.write(fs.readFileSync(path.join(here, "..", "reference", "evidence-format.md"), "utf8"));
  process.exit(0);
}

if (cmd === "check") {
  if (rest.length !== 1 || !rest[0]) usage("check takes one argument: the evidence file.");
  const { errors } = readEvidence(rest[0]);
  if (errors.length) {
    console.log(`${rest[0]} isn't a valid evidence file (${errors.length} problem${errors.length === 1 ? "" : "s"}):`);
    for (const e of errors) console.log(`  - ${e}`);
    process.exit(1);
  }
  console.log(`${rest[0]} is a valid evidence file.`);
  process.exit(0);
}

if (cmd === "ready") {
  const args = [...rest];
  const i = args.indexOf("--head");
  if (i === -1 || i + 1 >= args.length) usage("ready needs --head <full commit SHA>.");
  const head = args.splice(i, 2)[1];
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) usage(`--head must be a full commit SHA (40 or 64 lowercase hex), not "${head}".`);
  if (args.length !== 1 || !args[0]) usage("ready takes one evidence file.");
  const { data, errors } = readEvidence(args[0]);
  if (!data) {
    console.log(`Not ready: ${errors[0]}`);
    process.exit(1);
  }
  const missing = prReadiness(data, head);
  if (missing.length) {
    console.log(`Not ready for a PR at ${head.slice(0, 7)}:`);
    for (const m of missing) console.log(`  - ${m}`);
    process.exit(1);
  }
  console.log(`Ready for a PR at ${head.slice(0, 7)}.`);
  process.exit(0);
}

usage(cmd ? `Unknown command "${cmd}".` : "No command given.");
