#!/usr/bin/env node
// Changes to existing acceptance cases: which of a ticket's edits to the
// acceptance library change agreed behaviour (flagged at the top of the proof
// page, each needing a reason), and which only change how a check gets there
// (maintenance, folded away).
//
//   orchestrator-kit-changed-cases --worktree <dir> --base <ref> [--evidence <evidence.json>] [--out <file>]
//
// Works from git only, never from what an agent says: diffs the spec files
// in acceptance/ (*.spec.ts, .mts, .js, .mjs; not _kit/ or .results/)
// between the merge base of <ref> and HEAD (committed changes: HEAD is what
// the evidence covers), and reads both versions of each changed file. The
// rules (what is flagged, what is maintenance) are in spec-cases.mjs:
//   flagged       step-renamed, assertion-changed (the locator inside an
//                 expect() included), step-removed, case-removed, case-renamed
//   maintenance   every other change to a test, one entry per test
// A new spec file, test or step isn't flagged: it is new agreed behaviour.
// A file it can't read is flagged whole rather than guessed at.
//
// --evidence: keeps the reasons already written in an evidence file's
// changedCases.flagged for changes that are still there (same file, test,
// change, old and new), so a re-run doesn't wipe them. New flags get
// `reason: null`.
//
// Prints the evidence file's changedCases section (reference/
// evidence-format.md) as JSON, or writes it to --out.
//
// Exit codes: 0 it ran, 1 it couldn't (a git failure, an unreadable
// --evidence file), 2 usage.
import fs from "node:fs";
import path from "node:path";
import { branchPoint, changedFiles, emit, fileAt, GitError, parseArgs } from "./branch-lib.mjs";
import { compareSpecs } from "./spec-cases.mjs";

const USAGE = "Usage: orchestrator-kit-changed-cases --worktree <dir> --base <ref> [--evidence <evidence.json>] [--out <file>]";

// Whether a repo-relative path is an acceptance spec.
const isSpec = (file) => {
  const parts = file.split("/");
  return parts[0] === "acceptance" && /\.spec\.(ts|mts|js|mjs)$/.test(file) && !parts.includes("_kit") && !parts.includes(".results");
};

function usage(msg) {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
}
class CheckError extends Error {}

const argv = process.argv.slice(2);
if (argv.some((a) => a === "--help" || a === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
const parsed = parseArgs(argv, ["--worktree", "--base", "--evidence", "--out"]);
if (parsed.error) usage(parsed.error);
const { opts, rest } = parsed;
if (rest.length) usage(`Unexpected argument "${rest[0]}".`);
if (!opts.worktree) usage("--worktree <dir> is required.");
if (!opts.base) usage("--base <ref> is required.");

// The reasons already written, by change.
function reasonsFrom(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw new CheckError(`can't read the evidence file ${file}: ${e.code ?? e.message}`);
  }
  const flagged = data?.changedCases?.flagged;
  const reasons = new Map();
  if (Array.isArray(flagged))
    for (const f of flagged) if (f && typeof f.reason === "string" && f.reason.trim()) reasons.set(keyOf(f), f.reason);
  return reasons;
}
const keyOf = (f) => JSON.stringify([f.file, f.test, f.change, f.old, f.new]);

function main() {
  const reasons = opts.evidence ? reasonsFrom(path.resolve(opts.evidence)) : new Map();
  const { root, head, base } = branchPoint(path.resolve(opts.worktree), opts.base);
  const section = { commit: head, baseCommit: base, flagged: [], maintenance: [] };
  for (const c of changedFiles(root, base, head, { renames: true, paths: ["acceptance"] })) {
    let oldPath = c.status === "A" ? null : (c.oldPath ?? c.path);
    let newPath = c.status === "D" ? null : c.path;
    if (oldPath && !isSpec(oldPath)) oldPath = null;
    if (newPath && !isSpec(newPath)) newPath = null;
    if (!oldPath && !newPath) continue;
    const oldText = oldPath && fileAt(root, base, oldPath);
    const newText = newPath && fileAt(root, head, newPath);
    const { flagged, maintenance } = compareSpecs(oldText ?? null, newText ?? null, {
      file: newPath ?? oldPath,
      movedFrom: oldPath && newPath && oldPath !== newPath ? oldPath : null,
    });
    for (const f of flagged) section.flagged.push({ ...f, reason: reasons.get(keyOf(f)) ?? null });
    section.maintenance.push(...maintenance);
  }
  const kept = section.flagged.filter((f) => f.reason !== null).length;
  process.stderr.write(
    `${section.flagged.length} flagged change${section.flagged.length === 1 ? "" : "s"} to agreed behaviour${opts.evidence ? ` (${kept} with a reason kept from ${opts.evidence})` : ""}, ${section.maintenance.length} maintenance edit${section.maintenance.length === 1 ? "" : "s"}.\n`,
  );
  return section;
}

try {
  emit(main(), opts.out);
  process.exit(0);
} catch (e) {
  if (e instanceof CheckError || e instanceof GitError) {
    console.error(`The changed-cases check couldn't run: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
