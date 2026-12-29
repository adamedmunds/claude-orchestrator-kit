#!/usr/bin/env node
// The PR body command: prints a ticket's pull request description, in
// Markdown, from its evidence.json (design §10). It stands on its own for a
// reviewer who never opens the proof page: why, what changed, scope,
// tradeoffs, risk, one verification line per checklist item, release notes,
// changes to agreed behaviour, the proof page link and follow-ups. At most 40
// lines; scripts/pr-body-md.mjs says how a longer one is shortened and what
// is never dropped.
//
//   orchestrator-kit-pr-body <evidence.json> [--page <url-or-path>] [--out <file>]
//
// --page  the proof page: its URL, or its path. Default: the evidence's
//         pageUrl, else index.html next to the evidence (the proof-page
//         command's default), shown relative to the repo.
// --out   write the body to this file (for `gh pr create --body-file`)
//         instead of printing it.
//
// Exit 0 when the body is printed or written (with a warning on stderr if
// what may never be dropped is itself over 40 lines); 1 when the evidence
// file can't be read or isn't valid, or the file can't be written; 2 for a
// usage error.
import fs from "node:fs";
import path from "node:path";
import { needsLibraryAt } from "../hooks/config.mjs";
import { readEvidence } from "./evidence-format.mjs";
import { repoRoot } from "./evidence-text.mjs";
import { MAX_LINES, renderPrBody } from "./pr-body-md.mjs";

const USAGE = "Usage: orchestrator-kit-pr-body <evidence.json> [--page <url-or-path>] [--out <file>]";

function usage(msg) {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
const opts = {};
const files = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const m = /^--(page|out)(?:=(.*))?$/.exec(a);
  if (m) {
    const v = m[2] ?? args[++i];
    if (!v) usage(`--${m[1]} needs a value.`);
    opts[m[1]] = v;
  } else if (a.startsWith("-")) usage(`Unknown option "${a}".`);
  else files.push(a);
}
if (files.length !== 1 || !files[0]) usage("Give one evidence file.");

const evidenceFile = path.resolve(files[0]);
const { data, errors } = readEvidence(evidenceFile);
if (errors.length) {
  console.error(data ? `${files[0]} isn't a valid evidence file (${errors.length} problem${errors.length === 1 ? "" : "s"}):` : "Can't write the PR body:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

// Where the proof page is: a URL, or a path shown relative to the repo.
let page;
const given = opts.page ?? data.pageUrl;
if (given && /^https:\/\//.test(given)) page = { url: given };
else {
  const dir = path.dirname(evidenceFile);
  const file = path.resolve(given ?? path.join(dir, "index.html"));
  const root = repoRoot(dir);
  const rel = root ? path.relative(root, file) : "";
  page = { path: (root && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file).split(path.sep).join("/") };
}

const { text, lines, over } = renderPrBody(data, { page, libraryRequired: needsLibraryAt(path.dirname(evidenceFile)) });
if (over)
  console.error(
    `warning: the PR body is ${lines.length} lines, over ${MAX_LINES}. Its failing checks, owner checks, changes to agreed behaviour (one line for each file, and for each change with no reason) and not-ready list alone need that many, and none of them is dropped.`,
  );

if (!opts.out) process.stdout.write(text);
else {
  const out = path.resolve(opts.out);
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, out);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    console.error(`Couldn't write ${out}: ${e.message}`);
    process.exit(1);
  }
  console.log(`Wrote ${out} (${lines.length} lines).`);
}
