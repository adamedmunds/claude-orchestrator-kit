// The old per-repo kit, as legacy-kit.json records it: every version of
// every file template/ held, from this repo's history (install.mjs copied
// them into a repo; both were removed in phase 10). kit-migrate.mjs uses it
// to tell which version a repo's old copy came from and what was changed in
// it since. scripts/build-legacy-kit.mjs (in the kit's repo) builds the file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// A file's text as the manifest keeps it: no BOM, LF line endings (a
// Windows checkout may have CRLF, which isn't a local change).
export const normalize = (text) => text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
export const textHash = (text) => crypto.createHash("sha256").update(normalize(text)).digest("hex").slice(0, 16);

let cache = null;
export function legacyKit() {
  cache ??= JSON.parse(fs.readFileSync(path.join(here, "legacy-kit.json"), "utf8"));
  return cache;
}

// The kit's paths, relative to a repo it was installed in (and to
// template/): ".claude/hooks/config.mjs", ..., "CLAUDE.workflow.md".
export function legacyPaths() {
  return [...new Set(legacyKit().versions.flatMap((v) => Object.keys(v.files)))].sort();
}

// Each distinct text `rel` ever had, oldest first:
// [{ hash, text, versions: [index into legacyKit().versions, ...] }].
export function versionsOf(rel) {
  const kit = legacyKit();
  const out = new Map();
  kit.versions.forEach((v, i) => {
    const hash = v.files[rel];
    if (!hash) return;
    if (!out.has(hash)) out.set(hash, { hash, text: kit.contents[hash], versions: [] });
    out.get(hash).versions.push(i);
  });
  return [...out.values()];
}

// `rel`'s text in the last version of the old kit.
export function latestText(rel) {
  const kit = legacyKit();
  const hash = kit.versions.at(-1).files[rel];
  return hash ? kit.contents[hash] : null;
}

// A kit version in a few words: "2026-11-24 (ad170e8)".
export const versionName = (i) => {
  const v = legacyKit().versions[i];
  return `${v.date} (${v.commit.slice(0, 7)})`;
};
