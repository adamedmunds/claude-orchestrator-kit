#!/usr/bin/env node
// Appends one row to a decision log, a tab-separated file:
//
//   orchestrator-kit-log-decision <logfile> <phase> <decision> <why> <principle> <evidence> <result>
//
// Columns: ts, phase, decision, why, principle, evidence, result. The script
// stamps ts (UTC, ISO 8601, to the second), creates the log's folder, and
// writes the header row when the file is missing or empty. It only ever
// appends: a wrong row is superseded by a later one, never edited.
//
// Each cell is cleaned so a row stays one line of seven fields: tabs,
// newlines and carriage returns become spaces. A cell that starts with =, +,
// -, @ or " (after any leading spaces) gets a leading ' so a spreadsheet
// opening the log shows it as text
// instead of running it as a formula (cells can hold generated text, such as
// PR titles and file names).
//
// Exactly seven arguments, or it exits 1. Port of log.sh from pstack's
// show-me-your-work skill (MIT, Copyright (c) 2026 Lauren Tan; see
// THIRD_PARTY_NOTICES), with a principle column added.
import fs from "node:fs";
import path from "node:path";

const COLUMNS = ["ts", "phase", "decision", "why", "principle", "evidence", "result"];
const USAGE = "Usage: orchestrator-kit-log-decision <logfile> <phase> <decision> <why> <principle> <evidence> <result>";

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length !== COLUMNS.length) {
  console.error(`Expected ${COLUMNS.length} arguments, got ${args.length}.\n${USAGE}`);
  process.exit(1);
}
const [logfile, ...cells] = args;
if (!logfile) {
  console.error(`The log file path is empty.\n${USAGE}`);
  process.exit(1);
}

const clean = (value) => {
  const v = value.replace(/[\t\n\r]/g, " ");
  // Spreadsheets may trim leading spaces on import, so look past them.
  return /^[=+\-@"]/.test(v.trimStart()) ? `'${v}` : v;
};
const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const row = [ts, ...cells.map(clean)].join("\t") + "\n";

try {
  fs.mkdirSync(path.dirname(path.resolve(logfile)), { recursive: true });
  let empty = true;
  try {
    empty = fs.statSync(logfile).size === 0;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  // Always append, never truncate: if the size check is wrong (say, on a
  // network drive), the cost is one stray header line, not the rows.
  fs.appendFileSync(logfile, (empty ? COLUMNS.join("\t") + "\n" : "") + row);
} catch (e) {
  console.error(`Couldn't write to ${logfile}: ${e.message}`);
  process.exit(1);
}
