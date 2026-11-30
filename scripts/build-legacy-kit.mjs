#!/usr/bin/env node
// Builds plugins/orchestrator-kit/scripts/legacy-kit.json from this repo's
// git history: every version of every file the old per-repo kit
// (template/, copied into a repo by install.mjs) ever had. /kit-migrate
// reads it to tell which kit version a repo's old copy came from and what
// was changed in it locally. The installed plugin has no git history, so it
// ships this file instead.
//
//   node scripts/build-legacy-kit.mjs           write the file
//   node scripts/build-legacy-kit.mjs --check   exit 1 if the file is out of date
//
// template/ was removed in phase 10, so nothing new can appear; the file is
// built once and checked by the tests.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { textHash, normalize } from "../plugins/orchestrator-kit/scripts/legacy-kit.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(repo, "plugins", "orchestrator-kit", "scripts", "legacy-kit.json");

function git(...args) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export function build() {
  const versions = [];
  const contents = {};
  const log = git("log", "--reverse", "--format=%H%x09%ad%x09%s", "--date=short", "HEAD", "--", "template");
  for (const line of log.split("\n").filter(Boolean)) {
    const [commit, date, subject] = line.split("\t");
    const files = git("ls-tree", "-r", "--name-only", commit, "--", "template/").split("\n").filter(Boolean);
    if (!files.length) continue; // the commit that removed template/
    const map = {};
    for (const f of files) {
      const text = normalize(git("show", `${commit}:${f}`));
      const hash = textHash(text);
      contents[hash] = text;
      map[f.slice("template/".length)] = hash;
    }
    versions.push({ commit, date, subject, files: map });
  }
  if (!versions.length) throw new Error("no history of template/ in this clone (a shallow clone?)");
  return {
    about:
      "Every version of the old per-repo orchestrator kit (template/, copied into repos by install.mjs, both removed in phase 10), oldest first. Built from git history by scripts/build-legacy-kit.mjs; read by kit-migrate.mjs. contents maps a hash (textHash in legacy-kit.mjs) to the file's text with LF line endings.",
    versions,
    contents,
  };
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const text = `${JSON.stringify(build(), null, 2)}\n`;
  if (process.argv.includes("--check")) {
    const now = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
    if (now !== text) {
      console.error(`${path.relative(repo, out)} is out of date: run node scripts/build-legacy-kit.mjs`);
      process.exit(1);
    }
    console.log(`${path.relative(repo, out)} is up to date.`);
  } else {
    fs.writeFileSync(out, text);
    console.log(`Wrote ${path.relative(repo, out)}.`);
  }
}
