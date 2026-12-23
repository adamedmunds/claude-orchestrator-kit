#!/usr/bin/env node
// The proof-page command: turns a ticket's evidence.json into its proof page,
// one self-contained HTML file a reviewer can judge the ticket from without
// reading the diff (design §9). The page is written next to the evidence, so
// the paths in evidence.json (videos, screenshots, results, diagrams) work
// both when the file is opened locally and when it is published as a
// claude.ai Artifact with those files beside it at the same paths.
//
//   orchestrator-kit-proof-page <evidence.json> [--out <file>] [--files-json]
//
// --out        where to write the page (default: index.html in the evidence
//              folder). It must be in the evidence folder, or the page's
//              links to the videos and screenshots would break.
// --files-json print only the supporting files to publish with the page, as
//              a JSON object { "<published path>": "<absolute source path>" }
//              (every file the page points at that exists and is small
//              enough), ready for the Artifact tool's `files` parameter.
//
// Warns on stderr about a referenced file that is missing (the page says so
// instead of showing a broken player) or over 15 MB (an Artifact's per-file
// limit; it is left out of the files to publish). A file reached through a
// link, a file with hard links, or one lying outside the evidence folder, is
// left out and not shown.
//
// Exit 0 when the page is written; 1 when the evidence file can't be read or
// isn't valid (each problem listed), or the page can't be written; 2 for a
// usage error.
import fs from "node:fs";
import path from "node:path";
import { needsLibraryAt } from "../hooks/config.mjs";
import { readEvidence } from "./evidence-format.mjs";
import { githubPrUrl } from "./evidence-text.mjs";
import { PUBLISH_LIMIT, referencedFiles, renderProofPage } from "./proof-page-html.mjs";

const USAGE = "Usage: orchestrator-kit-proof-page <evidence.json> [--out <file>] [--files-json]";

function usage(msg) {
  console.error(`${msg}\n${USAGE}`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
let out = null;
let filesJson = false;
const files = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--out") {
    if (i + 1 >= args.length || !args[i + 1]) usage("--out needs a file name.");
    out = args[++i];
  } else if (a.startsWith("--out=")) out = a.slice(6);
  else if (a === "--files-json") filesJson = true;
  else if (a.startsWith("-")) usage(`Unknown option "${a}".`);
  else files.push(a);
}
if (files.length !== 1 || !files[0]) usage("Give one evidence file.");

const evidenceFile = path.resolve(files[0]);
const dir = path.dirname(evidenceFile);
const given = out !== null;
out = path.resolve(out ?? path.join(dir, "index.html"));
const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
// Windows and macOS folders ignore case.
const fold = (p) => (p && process.platform !== "linux" ? p.toLowerCase() : p);
if (given && (!real(path.dirname(out)) || fold(real(path.dirname(out))) !== fold(real(dir) ?? dir)))
  usage(`--out must be a file in the evidence folder (${dir}), so the page's links to its videos and screenshots work.`);

const { data, errors } = readEvidence(evidenceFile);
if (errors.length) {
  console.error(data ? `${files[0]} isn't a valid evidence file (${errors.length} problem${errors.length === 1 ? "" : "s"}):` : "Can't make the page:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

// What exists of what the page points at, and how big it is. A path that
// goes through a link (a symlink or a Windows junction) anywhere, a file
// with hard links, or a path that resolves outside the evidence folder, is
// refused ({ outside: true }): publishing it could publish a file from
// elsewhere on the machine.
const realDir = real(dir) ?? dir;
const within = (p) => {
  const rel = path.relative(fold(realDir), fold(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const seen = new Map();
function media(p) {
  if (!seen.has(p)) {
    let info = { exists: false, size: 0 };
    try {
      let at = dir;
      let link = false;
      for (const part of p.split("/")) {
        at = path.join(at, part);
        if (fs.lstatSync(at).isSymbolicLink()) link = true;
      }
      if (link || !within(fs.realpathSync.native(at))) info = { exists: false, size: 0, outside: true };
      else {
        const st = fs.statSync(at);
        // A hard link (more than one name for the file) may be the same
        // file as one outside the folder, and nothing can tell which name
        // is the original.
        if (st.isFile() && st.nlink > 1) info = { exists: false, size: 0, outside: true };
        else if (st.isFile()) info = { exists: true, size: st.size };
      }
    } catch {}
    seen.set(p, info);
  }
  return seen.get(p);
}

const publish = {};
for (const { path: p, what } of referencedFiles(data)) {
  const m = media(p);
  if (m.outside)
    console.error(`warning: the ${what} ${p} is a link or lies outside the evidence folder: it is left out of the files to publish, and the page doesn't show it.`);
  else if (!m.exists) console.error(`warning: the ${what} ${p} is missing: the page says so instead of showing it.`);
  else if (m.size > PUBLISH_LIMIT)
    console.error(`warning: the ${what} ${p} is ${(m.size / 1024 / 1024).toFixed(1)} MB, over the 15 MB a published page's file can be: it is left out of the files to publish.`);
  else publish[p] = path.join(dir, ...p.split("/"));
}
const evidenceName = path.basename(evidenceFile);
publish[evidenceName] = evidenceFile;

const html = renderProofPage(data, { media, prUrl: githubPrUrl(dir, data.pr), evidenceFile: evidenceName, libraryRequired: needsLibraryAt(dir) });

// Written atomically: a temp file next to it, then renamed over it.
const tmp = `${out}.${process.pid}.tmp`;
try {
  fs.writeFileSync(tmp, html);
  fs.renameSync(tmp, out);
} catch (e) {
  try {
    fs.rmSync(tmp, { force: true });
  } catch {}
  console.error(`Couldn't write ${out}: ${e.message}`);
  process.exit(1);
}

if (filesJson) console.log(JSON.stringify(publish, null, 2));
else {
  console.log(`Wrote ${out}.`);
  const n = Object.keys(publish).length;
  console.log(`${n} supporting file${n === 1 ? "" : "s"} to publish with it (--files-json lists them).`);
}
