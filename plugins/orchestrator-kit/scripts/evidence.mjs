#!/usr/bin/env node
// The evidence command: the evidence.json format, checking a file against
// it, and building one from the verifier's draft.
//
//   orchestrator-kit-evidence format
//       prints the format (reference/evidence-format.md)
//   orchestrator-kit-evidence check <evidence.json>
//       exit 0 when the file is valid; otherwise exit 1 and list each problem
//   orchestrator-kit-evidence ready <evidence.json> --head <sha>
//       exit 0 when the file is enough to open or update a PR at commit
//       <sha> (full SHA); otherwise exit 1 and list what's missing. The
//       repo's kit config says whether a library run is needed
//   orchestrator-kit-evidence draft-format
//       prints the draft's format (reference/evidence-draft.md)
//   orchestrator-kit-evidence build --draft <draft.json> --worktree <dir>
//       --evidence-dir <dir> --app-url <url | none> [--app-url <url> ...]
//       [--service-url <url> ...]
//       [--acceptance <acceptance/.results dir>]
//       [--tests-fail-before <file>] [--changed-cases <file>] [--library <file>]
//       [--decisions <decisions.tsv>]
//       writes <evidence-dir>/evidence.json from the draft, the worktree's
//       HEAD and branch, the acceptance results (copying their videos and
//       results files into the folder), the scripts' section files and the
//       decision log. --app-url is an app the acceptance results ran
//       against, given once for each app process the verification guide
//       starts (a backend on another port, say): each must be on this
//       machine, the one process listening on its port must have started
//       after HEAD last moved and after every tracked file was written, and
//       every result (and a library run at HEAD) must have started after
//       them and been answered only by them ("The app" in
//       scripts/evidence-build.mjs). "none" is for a build with no app
//       checks; without --app-url the build is refused. --service-url is a
//       service of the shared local stack the verification guide lists (a
//       Supabase gateway, say): results may reach its port, and nothing
//       else is checked about it, so it must never be the ticket's own app. Exit 0 when
//       written; exit 1, writing nothing, when it can't be (every problem
//       is listed).
//
// Exit 2 for a usage error. The rules are in scripts/evidence-format.mjs;
// the build in scripts/evidence-build.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needsLibraryAt } from "../hooks/config.mjs";
import { EVIDENCE_FILE, planBuild, tally, writeBuild } from "./evidence-build.mjs";
import { prReadiness, readEvidence } from "./evidence-format.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage: orchestrator-kit-evidence format
       orchestrator-kit-evidence check <evidence.json>
       orchestrator-kit-evidence ready <evidence.json> --head <full commit SHA>
       orchestrator-kit-evidence draft-format
       orchestrator-kit-evidence build --draft <draft.json> --worktree <dir> --evidence-dir <dir>
           --app-url <the ticket's app URL, or none> [--app-url <another app's URL> ...]
           [--service-url <a shared local stack service's URL> ...]
           [--acceptance <acceptance/.results dir>] [--tests-fail-before <file>]
           [--changed-cases <file>] [--library <file>] [--decisions <decisions.tsv>]`;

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

if (cmd === "draft-format") {
  if (rest.length) usage("draft-format takes no arguments.");
  process.stdout.write(fs.readFileSync(path.join(here, "..", "reference", "evidence-draft.md"), "utf8"));
  process.exit(0);
}

if (cmd === "build") process.exit(build(rest));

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
  const missing = prReadiness(data, head, { libraryRequired: needsLibraryAt(path.dirname(path.resolve(args[0]))) });
  if (missing.length) {
    console.log(`Not ready for a PR at ${head.slice(0, 7)}:`);
    for (const m of missing) console.log(`  - ${m}`);
    process.exit(1);
  }
  console.log(`Ready for a PR at ${head.slice(0, 7)}.`);
  process.exit(0);
}

usage(cmd ? `Unknown command "${cmd}".` : "No command given.");

function build(argv) {
  const flags = {
    "--draft": "draft",
    "--worktree": "worktree",
    "--evidence-dir": "evidenceDir",
    "--acceptance": "acceptance",
    "--tests-fail-before": "testsFailBefore",
    "--changed-cases": "changedCases",
    "--library": "library",
    "--decisions": "decisions",
  };
  const o = {};
  // --app-url and --service-url may be given more than once: one for each
  // app process, and one for each service of the shared local stack.
  const appUrls = [];
  const serviceUrls = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] === "--app-url" ? "appUrl" : argv[i] === "--service-url" ? "serviceUrl" : flags[argv[i]];
    if (!k) usage(`build doesn't take "${argv[i]}".`);
    if (k !== "appUrl" && k !== "serviceUrl" && o[k] !== undefined) usage(`${argv[i]} is given twice.`);
    if (i + 1 >= argv.length || !argv[i + 1]) usage(`${argv[i]} needs a value.`);
    if (k === "appUrl") appUrls.push(argv[++i]);
    else if (k === "serviceUrl") serviceUrls.push(argv[++i]);
    else o[k] = argv[++i];
  }
  const portOfUrl = (u) => {
    try {
      const p = new URL(u);
      return ["http:", "https:", "ws:", "wss:"].includes(p.protocol) ? Number(p.port || (p.protocol === "https:" || p.protocol === "wss:" ? 443 : 80)) : null;
    } catch {
      return null;
    }
  };
  for (const u of serviceUrls) if (portOfUrl(u) === null) usage(`--service-url must be an http(s) or ws(s) URL, not "${u}".`);
  for (const u of appUrls) {
    const clash = serviceUrls.find((s) => u !== "none" && portOfUrl(s) === portOfUrl(u));
    if (clash) usage(`--app-url ${u} and --service-url ${clash} name the same port: a service of the shared stack isn't the ticket's app.`);
  }
  for (const k of ["draft", "worktree", "evidenceDir"]) if (!o[k]) usage(`build needs --${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}.`);
  // A missing --app-url isn't a usage error: the build lists it with every
  // other problem.
  for (const u of appUrls) {
    if (u === "none") {
      if (appUrls.length > 1) usage("--app-url none can't be given with another --app-url.");
      continue;
    }
    let ok = false;
    try {
      ok = ["http:", "https:"].includes(new URL(u).protocol);
    } catch {}
    if (!ok) usage(`--app-url must be an http(s) URL or none, not "${u}".`);
  }

  let draft;
  try {
    draft = JSON.parse(fs.readFileSync(o.draft, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    console.log(`Not written: can't read the draft ${o.draft}: ${e.code ?? e.message}`);
    return 1;
  }
  const evidenceDir = path.resolve(o.evidenceDir);
  const file = path.join(evidenceDir, EVIDENCE_FILE);
  // The file already there: what the owner said, the PR and the page carry over.
  let existing = null;
  if (fs.existsSync(file)) {
    const { data } = readEvidence(file);
    if (data) existing = data;
    else console.log(`${file} is there but isn't JSON: it will be replaced, with nothing carried over.`);
  }
  const plan = planBuild({
    draft,
    worktree: path.resolve(o.worktree),
    evidenceDir,
    acceptanceDir: o.acceptance ? path.resolve(o.acceptance) : null,
    sections: { testsFailBefore: o.testsFailBefore, changedCases: o.changedCases, library: o.library },
    decisionsFile: o.decisions ?? null,
    existing,
    appUrl: appUrls.length ? appUrls : undefined,
    serviceUrl: serviceUrls,
  });
  for (const n of plan.notes) console.error(`Note: ${n}`);
  if (plan.problems.length) {
    console.log(`Not written: ${plan.problems.length} problem${plan.problems.length === 1 ? "" : "s"} (paths like checklist[0].evidence[1] are in the built file, where each item's acceptance entries come first):`);
    for (const p of plan.problems) console.log(`  - ${p}`);
    return 1;
  }
  try {
    writeBuild(plan, evidenceDir);
  } catch (e) {
    console.log(`Not written: ${e.message}`);
    return 1;
  }
  const d = plan.data;
  console.log(`Wrote ${file} for ${d.ticket} at ${d.commit.slice(0, 7)}: ${d.checklist.length} item${d.checklist.length === 1 ? "" : "s"} (${tally(d.checklist)}), ${plan.copies.length} file${plan.copies.length === 1 ? "" : "s"} copied in.`);
  return 0;
}
