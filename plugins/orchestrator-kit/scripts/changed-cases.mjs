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
//                 expect() included, and any change that isn't of a safe
//                 shape), step-removed, case-removed, case-renamed
//   maintenance   changes of a safe shape only (actions, locators,
//                 navigation, waits), one entry per test
// A new spec file, test or step isn't flagged: it is new agreed behaviour,
// unless it is switched off or switches checks off (a skip, or a return that
// can skip a check: an early or conditional one with anything after it but
// a bare `return;`, one in a finally or catch, or one the parser can't
// place; likewise a break or continue in a loop; a return that ends its
// function skips nothing). A file it can't read is flagged whole rather
// than guessed at.
//
// Other files in acceptance/ (not .results/): any change to the kit's
// helper (_kit/) or the Playwright config (playwright.config.*), added
// ones included, is flagged, since they decide whether every check passes;
// so is a changed, moved or removed shared helper, data file or screenshot.
// Each is one entry with `test: null` and a short summary as old and new.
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
import { branchPoint, changedFiles, emit, fileAt, git, GitError, parseArgs } from "./branch-lib.mjs";
import { compareSpecs } from "./spec-cases.mjs";

const USAGE = "Usage: orchestrator-kit-changed-cases --worktree <dir> --base <ref> [--evidence <evidence.json>] [--out <file>]";

// Whether a repo-relative path is an acceptance spec.
const isSpec = (file) => {
  const parts = file.split("/");
  return parts[0] === "acceptance" && /\.spec\.(ts|mts|js|mjs)$/.test(file) && !parts.includes("_kit") && !parts.includes(".results");
};

// The kit's helper and the library's Playwright config decide whether every
// check passes: any change to them is flagged.
const isKit = (file) => file.split("/")[1] === "_kit" || /^acceptance\/playwright\.config\.[^/]+$/.test(file);

// A flagged entry for a changed file in acceptance/ that isn't a spec: the
// kit's helper, the config, a shared helper, test data, screenshots to
// compare against. Its old and new are a short summary.
function otherFileChange(root, base, head, c, file) {
  const why = isKit(file)
    ? "it decides whether every check passes"
    : "a file the specs use";
  let size = "";
  const numstat = git(["diff", "--numstat", "-M", base, head, "--", ...new Set([c.oldPath ?? c.path, c.path])], root, { allowFail: true }).stdout?.split(/\r?\n/)[0];
  const m = /^(\d+|-)\t(\d+|-)\t/.exec(numstat ?? "");
  if (m) size = m[1] === "-" ? " (a binary file)" : ` (${m[1]} line${m[1] === "1" ? "" : "s"} added, ${m[2]} removed)`;
  if (c.status === "A") return { file, test: null, change: "assertion-changed", old: null, new: `${file} added: ${why}` };
  if (c.status === "D") return { file, test: null, change: "assertion-changed", old: `${file}: ${why}`, new: null };
  const moved = c.oldPath && c.oldPath !== c.path ? `, moved from ${c.oldPath}` : "";
  return { file, test: null, change: "assertion-changed", old: `${c.oldPath ?? file} as it was`, new: `${file} changed${size}${moved}: ${why}` };
}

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
    const other = [oldPath, newPath].find((p) => p && !isSpec(p) && !p.split("/").includes(".results"));
    if (other && (isKit(other) || c.status !== "A")) section.flagged.push(withReason(otherFileChange(root, base, head, c, other)));
    if (oldPath && !isSpec(oldPath)) oldPath = null;
    if (newPath && !isSpec(newPath)) newPath = null;
    if (!oldPath && !newPath) continue;
    const oldText = oldPath && fileAt(root, base, oldPath);
    const newText = newPath && fileAt(root, head, newPath);
    const { flagged, maintenance } = compareSpecs(oldText ?? null, newText ?? null, {
      file: newPath ?? oldPath,
      movedFrom: oldPath && newPath && oldPath !== newPath ? oldPath : null,
    });
    for (const f of flagged) section.flagged.push(withReason(f));
    section.maintenance.push(...maintenance);
  }
  function withReason(f) {
    return { ...f, reason: reasons.get(keyOf(f)) ?? null };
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
