#!/usr/bin/env node
// Machine setup for the orchestrator kit: what a plugin can't set, merged
// into Claude Code's user settings (~/.claude/settings.json, or
// $CLAUDE_CONFIG_DIR/settings.json):
//   - modelSettings["claude-fable-5-2"].effortLevel = "high": the orchestrator
//     session's effort (`claude --agent` ignores an agent's `effort:` line);
//   - permissions.deny: the .env read rules, as Read(**/.env) and so on, so
//     the file tools can't open real .env files in any project.
// It also checks that `node` on PATH is new enough for the hooks.
//
//   orchestrator-kit-machine-setup             show what would change (dry run)
//   orchestrator-kit-machine-setup --apply [--expect <hash>]
//                                              make the change; with --expect, only if
//                                              the file is still the one the dry run showed
//   ... --force                                also replace an effortLevel you set yourself
//
// Other keys are left alone, the deny list keeps its order (rules already
// there aren't added twice), and running it again changes nothing. The file
// keeps its indent, line endings, BOM and final newline; the old one is kept
// as settings.json.bak-<timestamp>. A missing settings file is created; one
// that isn't valid JSON, or is a link, is refused, untouched.
import {
  ENV_DENY_RULES,
  FABLE_EFFORT,
  FABLE_MODEL,
  fileHash,
  formatJson,
  isObject,
  lineDiff,
  LinkError,
  WriteError,
  MIN_NODE_TEXT,
  nodeOnPath,
  readJsonFile,
  safeWrite,
  userSettingsFile,
} from "./kit-lib.mjs";

const USAGE = "Usage: orchestrator-kit-machine-setup [--dry-run | --apply [--expect <hash>]] [--force]";
const argv = process.argv.slice(2);
let apply = false;
let dryRun = false;
let force = false;
let expect = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (a === "--apply") apply = true;
  else if (a === "--dry-run") dryRun = true;
  else if (a === "--force") force = true;
  else if (a === "--expect" && argv[i + 1]) expect = argv[++i];
  else {
    console.error(`Unknown option: ${a}\n${USAGE}`);
    process.exit(1);
  }
}
if (dryRun && apply) {
  console.error(`Pick one of --dry-run and --apply.\n${USAGE}`);
  process.exit(1);
}
if (expect && !apply) {
  console.error(`--expect goes with --apply.\n${USAGE}`);
  process.exit(1);
}

let failed = false;

// --- Node -------------------------------------------------------------------
const node = nodeOnPath();
if (node.ok) console.log(`PASS  Node on PATH: ${node.version} (the hooks need ${MIN_NODE_TEXT} or later)`);
else {
  failed = true;
  console.log(
    node.version
      ? `FAIL  Node on PATH: ${node.version} is older than ${MIN_NODE_TEXT}, which the hooks need. Install a newer Node.`
      : `FAIL  Node on PATH: no \`node\` found. The kit's hooks need Node ${MIN_NODE_TEXT} or later on PATH; without it they block every tool call.`,
  );
}

// --- settings ----------------------------------------------------------------
const file = userSettingsFile();
// The hash covers the file and the options, so an apply must match the dry run on both.
const hash = fileHash(file, force ? "--force" : "");
console.log(`\nSettings file: ${file}\nFile hash: ${hash}`);
if (expect && expect !== hash) {
  console.error(
    `Refusing to change ${file}: the file changed since the dry run, or the options differ from the dry run's (hash ${hash}, expected ${expect}). Run the dry run again with the same options and check the new diff; nothing was written.`,
  );
  process.exit(1);
}
const read = readJsonFile(file);
if (read.error) {
  console.error(
    `Refusing to change ${file}: it ${read.error}. Fix it by hand (or move it aside) and run this again; nothing was written.`,
  );
  process.exit(1);
}
const before = read.exists ? read.data : {};
const next = structuredClone(before);
const changes = [];
const notes = [];

// modelSettings["claude-fable-5-2"].effortLevel
if (next.modelSettings !== undefined && !isObject(next.modelSettings)) refuse("`modelSettings` isn't an object");
next.modelSettings ??= {};
if (next.modelSettings[FABLE_MODEL] !== undefined && !isObject(next.modelSettings[FABLE_MODEL]))
  refuse(`\`modelSettings["${FABLE_MODEL}"]\` isn't an object`);
next.modelSettings[FABLE_MODEL] ??= {};
const fable = next.modelSettings[FABLE_MODEL];
const where = `modelSettings["${FABLE_MODEL}"].effortLevel`;
if (fable.effortLevel === undefined) {
  fable.effortLevel = FABLE_EFFORT;
  changes.push(`set ${where} to "${FABLE_EFFORT}"`);
} else if (fable.effortLevel === FABLE_EFFORT) {
  notes.push(`${where} is already "${FABLE_EFFORT}"`);
} else if (force) {
  changes.push(`set ${where} to "${FABLE_EFFORT}" (was ${JSON.stringify(fable.effortLevel)}; --force)`);
  fable.effortLevel = FABLE_EFFORT;
} else {
  notes.push(
    `${where} is ${JSON.stringify(fable.effortLevel)}, which you set; kept. The kit recommends "${FABLE_EFFORT}" (--force sets it).`,
  );
}

// permissions.deny
if (next.permissions !== undefined && !isObject(next.permissions)) refuse("`permissions` isn't an object");
next.permissions ??= {};
if (next.permissions.deny !== undefined && !Array.isArray(next.permissions.deny))
  refuse("`permissions.deny` isn't a list");
next.permissions.deny ??= [];
const added = ENV_DENY_RULES.filter((r) => !next.permissions.deny.includes(r));
next.permissions.deny.push(...added);
if (added.length) changes.push(`add to permissions.deny: ${added.join(", ")}`);
else notes.push("permissions.deny already has the .env read rules");

// --- report and write ----------------------------------------------------------
for (const n of notes) console.log(`  ok: ${n}`);
if (!changes.length) {
  console.log("\nNothing to change.");
  process.exit(failed ? 1 : 0);
}
const afterText = formatJson(next, read);
// The file as it is now, so the diff shows exactly what writing changes.
const beforeText = read.exists && !read.empty ? read.body : "";
console.log(read.exists ? "\nChanges:" : "\nChanges (the file doesn't exist yet; it will be created):");
for (const c of changes) console.log(`  - ${c}`);
// (formatJson keeps a BOM, which isn't a line change.)
console.log(`\n${lineDiff(beforeText, read.bom ? afterText.slice(1) : afterText)}`);
if (!apply) {
  console.log(
    `\nDry run: nothing was written. To make exactly these changes: orchestrator-kit-machine-setup --apply --expect ${hash}${force ? " --force" : ""}`,
  );
  process.exit(failed ? 1 : 0);
}
let saved;
try {
  saved = safeWrite(file, afterText, { backup: true });
} catch (e) {
  if (!(e instanceof LinkError || e instanceof WriteError)) throw e;
  console.error(
    e instanceof LinkError ? `${e.message} Edit the file it points to by hand; nothing was written.` : `${e.message} Close it and run this again.`,
  );
  process.exit(1);
}
console.log(`\nWrote ${file}.${saved ? ` The old file is kept as ${saved}.` : ""}`);
process.exit(failed ? 1 : 0);

function refuse(why) {
  console.error(`Refusing to change ${file}: ${why}. Fix it by hand and run this again; nothing was written.`);
  process.exit(1);
}
