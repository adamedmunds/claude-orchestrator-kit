// node --test tests/
// scripts/machine-setup.mjs: merges the Fable effort level and the .env read
// deny rules into Claude Code's user settings. Every run here points
// CLAUDE_CONFIG_DIR at a temp folder; the real ~/.claude is never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BOM, ENV_DENY_RULES, FABLE_MODEL, lineDiff } from "../plugins/orchestrator-kit/scripts/kit-lib.mjs";
import { latestText } from "../plugins/orchestrator-kit/scripts/legacy-kit.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(kit, "plugins", "orchestrator-kit", "scripts", "machine-setup.mjs");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-machine-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

let n = 0;
// A fresh config folder, with settings.json holding `text` (none if null).
function configDir(text) {
  const dir = path.join(tmp, `c${n++}`);
  fs.mkdirSync(dir);
  if (text !== null) fs.writeFileSync(path.join(dir, "settings.json"), text);
  return dir;
}
const settings = (dir) => path.join(dir, "settings.json");
const bytes = (dir) => fs.readFileSync(settings(dir));
const json = (dir) => JSON.parse(fs.readFileSync(settings(dir), "utf8"));
function run(dir, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
  });
  if (r.error) assert.fail(r.error.message);
  return r;
}
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

describe("machine setup", () => {
  test("the deny rules are the old per-repo kit's .env rules re-rooted with **/, plus the other real ones, never .env.example", () => {
    const legacy = JSON.parse(latestText(".claude/settings.json"));
    const rerooted = legacy.permissions.deny.filter((r) => /^Read\(\/\.env/.test(r)).map((r) => r.replace("Read(/", "Read(**/"));
    assert.deepEqual(ENV_DENY_RULES.slice(0, rerooted.length), rerooted);
    for (const r of ["Read(**/.env.development)", "Read(**/.env.test)", "Read(**/.env.staging)", "Read(**/.env.*.local)"]) assert.ok(ENV_DENY_RULES.includes(r), r);
    assert.ok(!ENV_DENY_RULES.some((r) => /\.env\*\)|example/.test(r)));
  });

  test("a CRLF file with a BOM and no final newline keeps all three", () => {
    const text = `${BOM}{\r\n    "theme": "dark"\r\n}`;
    const dir = configDir(text);
    ok(run(dir, "--apply"));
    const out = fs.readFileSync(settings(dir), "utf8");
    assert.ok(out.startsWith(`${BOM}{\r\n    "theme": "dark",\r\n    "modelSettings": {\r\n`));
    assert.doesNotMatch(out.replace(/\r\n/g, ""), /\n/);
    assert.ok(out.endsWith("\r\n}") && !out.endsWith("\n"));
  });

  test("the old file is kept as a timestamped .bak", () => {
    const dir = configDir('{ "theme": "dark" }');
    const r = run(dir, "--apply");
    ok(r);
    const bak = fs.readdirSync(dir).find((f) => /^settings\.json\.bak-\d{8}-\d{6}$/.test(f));
    assert.ok(bak, fs.readdirSync(dir).join(", "));
    assert.equal(fs.readFileSync(path.join(dir, bak), "utf8"), '{ "theme": "dark" }');
    assert.match(r.stdout, /The old file is kept as .*settings\.json\.bak-/);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
  });

  test("--expect applies only to the file the dry run showed", () => {
    const dir = configDir('{ "theme": "dark" }');
    const dry = run(dir);
    const hash = /^File hash: ([0-9a-f]{16})$/m.exec(dry.stdout)?.[1];
    assert.ok(hash, dry.stdout);
    assert.match(dry.stdout, new RegExp(`--apply --expect ${hash}`));
    fs.writeFileSync(settings(dir), '{ "theme": "light" }'); // changed since the dry run
    const stale = run(dir, "--apply", "--expect", hash);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /the file changed since the dry run/);
    assert.equal(fs.readFileSync(settings(dir), "utf8"), '{ "theme": "light" }');
    const fresh = /^File hash: ([0-9a-f]{16})$/m.exec(run(dir).stdout)[1];
    ok(run(dir, "--apply", "--expect", fresh));
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "high");
  });

  test("--expect also pins the options: an apply with --force needs a dry run with --force", () => {
    const dir = configDir(JSON.stringify({ modelSettings: { [FABLE_MODEL]: { effortLevel: "medium" } } }));
    const hashOf = (...args) => /^File hash: ([0-9a-f]{16})$/m.exec(run(dir, ...args).stdout)[1];
    const plain = hashOf();
    const forced = hashOf("--force");
    assert.notEqual(plain, forced);
    const r = run(dir, "--apply", "--force", "--expect", plain);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the options differ from the dry run's/);
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "medium");
    assert.match(run(dir, "--force").stdout, new RegExp(`--apply --expect ${forced} --force`));
    ok(run(dir, "--apply", "--force", "--expect", forced));
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "high");
  });

  test("a missing file's hash is 'none', and --expect none creates it", () => {
    const dir = configDir(null);
    assert.match(run(dir).stdout, /^File hash: none$/m);
    ok(run(dir, "--apply", "--expect", "none"));
    assert.ok(fs.existsSync(settings(dir)));
  });

  test("a settings.json that's a link is refused", (t) => {
    const dir = configDir(null);
    const real = path.join(tmp, `real-${n++}.json`);
    fs.writeFileSync(real, "{}");
    try {
      fs.symlinkSync(real, settings(dir), "file");
    } catch {
      return t.skip("can't make file symlinks here");
    }
    const r = run(dir, "--apply");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /symlink or junction/);
    assert.equal(fs.readFileSync(real, "utf8"), "{}");
  });

  test("a missing file: the dry run writes nothing, --apply creates it", () => {
    const dir = configDir(null);
    const dry = run(dir);
    ok(dry);
    assert.match(dry.stdout, /doesn't exist yet/);
    assert.match(dry.stdout, /Dry run: nothing was written/);
    assert.equal(fs.existsSync(settings(dir)), false);
    ok(run(dir, "--apply"));
    assert.deepEqual(json(dir), {
      modelSettings: { [FABLE_MODEL]: { effortLevel: "high" } },
      permissions: { deny: ENV_DENY_RULES },
    });
  });

  test("a missing config folder is created too", () => {
    const dir = path.join(tmp, `missing-${n++}`, "nested");
    ok(run(dir, "--apply"));
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "high");
  });

  test("an empty file is filled in", () => {
    const dir = configDir("");
    ok(run(dir, "--apply"));
    assert.deepEqual(json(dir).permissions.deny, ENV_DENY_RULES);
  });

  test("a populated file keeps every other key, other models' settings and the deny list's order", () => {
    const before = {
      theme: "dark",
      env: { FOO: "1" },
      modelSettings: { "claude-opus-5-5": { effortLevel: "low" }, [FABLE_MODEL]: { other: true } },
      permissions: { allow: ["Bash(git status)"], deny: ["Bash(rm:*)", "Read(**/.env.prod)"] },
      hooks: { PreToolUse: [] },
    };
    const dir = configDir(JSON.stringify(before, null, 2));
    ok(run(dir, "--apply"));
    const after = json(dir);
    assert.equal(after.theme, "dark");
    assert.deepEqual(after.env, before.env);
    assert.deepEqual(after.hooks, before.hooks);
    assert.deepEqual(after.permissions.allow, before.permissions.allow);
    assert.deepEqual(after.modelSettings["claude-opus-5-5"], { effortLevel: "low" });
    assert.deepEqual(after.modelSettings[FABLE_MODEL], { other: true, effortLevel: "high" });
    assert.deepEqual(after.permissions.deny, [
      "Bash(rm:*)",
      "Read(**/.env.prod)",
      ...ENV_DENY_RULES.filter((r) => r !== "Read(**/.env.prod)"),
    ]);
    assert.deepEqual(Object.keys(after), Object.keys(before));
  });

  test("running it again changes nothing, byte for byte", () => {
    const dir = configDir('{ "theme": "light" }');
    ok(run(dir, "--apply"));
    const once = bytes(dir);
    const again = run(dir, "--apply");
    ok(again);
    assert.match(again.stdout, /Nothing to change/);
    assert.deepEqual(bytes(dir), once);
  });

  test("invalid JSON is refused and left as it is", () => {
    const dir = configDir('{ "theme": "dark", }');
    const r = run(dir, "--apply");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to change .*isn't valid JSON/);
    assert.equal(bytes(dir).toString(), '{ "theme": "dark", }');
  });

  for (const [label, text] of [
    ["a JSON array", "[]"],
    ["permissions.deny that isn't a list", '{ "permissions": { "deny": "Read(.env)" } }'],
    ["modelSettings that isn't an object", '{ "modelSettings": "high" }'],
  ])
    test(`${label} is refused and left as it is`, () => {
      const dir = configDir(text);
      const r = run(dir, "--apply");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Refusing to change/);
      assert.equal(bytes(dir).toString(), text);
    });

  test("an effortLevel the user set is reported and kept without --force", () => {
    const dir = configDir(JSON.stringify({ modelSettings: { [FABLE_MODEL]: { effortLevel: "medium" } } }));
    const r = run(dir, "--apply");
    ok(r);
    assert.match(r.stdout, /effortLevel is "medium", which you set; kept/);
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "medium");
    assert.deepEqual(json(dir).permissions.deny, ENV_DENY_RULES); // the rest still applied
  });

  test("--force replaces the user's effortLevel", () => {
    const dir = configDir(JSON.stringify({ modelSettings: { [FABLE_MODEL]: { effortLevel: "medium" } } }));
    const r = run(dir, "--apply", "--force");
    ok(r);
    assert.match(r.stdout, /was "medium"; --force/);
    assert.equal(json(dir).modelSettings[FABLE_MODEL].effortLevel, "high");
  });

  test("the dry run (default, or --dry-run) shows the diff and writes nothing", () => {
    const text = JSON.stringify({ theme: "dark" }, null, 2);
    const dir = configDir(text);
    for (const args of [[], ["--dry-run"]]) {
      const r = run(dir, ...args);
      ok(r);
      assert.match(r.stdout, /^\+ {3}"modelSettings": \{$/m);
      assert.match(r.stdout, /^\+ {7}"Read\(\*\*\/\.env\)",$/m);
      assert.match(r.stdout, /Dry run: nothing was written/);
      assert.equal(bytes(dir).toString(), text);
    }
  });

  test("reports Node on PATH against the hooks' minimum", () => {
    const r = run(configDir(null));
    assert.match(r.stdout, /^PASS {2}Node on PATH: v\d+\.\d+\.\d+ \(the hooks need 16\.9 or later\)$/m);
  });

  test("unknown options are refused", () => {
    const r = run(configDir(null), "--yes");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown option: --yes/);
  });
});

describe("lineDiff", () => {
  test("marks removed and added lines, with context and gaps", () => {
    const a = ["1", "2", "3", "4", "5", "6", "7", "8"].join("\n");
    const b = ["1", "2", "3", "4", "5", "6", "x", "8"].join("\n");
    assert.equal(lineDiff(a, b, 1), ["  ...", "  6", "- 7", "+ x", "  8"].join("\n"));
    assert.equal(lineDiff("1\n2\n3\n4", "x\n2\n3\n4", 1), ["- 1", "+ x", "  2", "  ..."].join("\n"));
  });
  test("from nothing, every line is added", () => assert.equal(lineDiff("", "a\nb\n"), "+ a\n+ b"));
});
