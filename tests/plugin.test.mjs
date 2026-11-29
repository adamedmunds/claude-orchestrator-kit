// node --test tests/
// The plugin's own files: the marketplace and plugin manifests, hooks.json,
// the example config, and the bin/ commands that run the worktree script.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULTS, IMPLEMENTER, loadConfig, ORCHESTRATOR, PLUGIN } from "../plugins/orchestrator-kit/hooks/config.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-plugin-test-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

describe("manifests", () => {
  const manifest = readJson(path.join(plugin, ".claude-plugin", "plugin.json"));
  const market = readJson(path.join(kit, ".claude-plugin", "marketplace.json"));
  test("the plugin's name is what the hooks expect in agent_type", () => {
    assert.equal(manifest.name, PLUGIN);
    assert.equal(ORCHESTRATOR, `${manifest.name}:orchestrator`);
    assert.equal(IMPLEMENTER, `${manifest.name}:implementer`);
  });
  test("the marketplace lists the plugin by the same name, at its folder", () => {
    assert.ok(market.name && market.owner?.name, "marketplace needs name and owner");
    const entry = market.plugins.find((p) => p.name === manifest.name);
    assert.ok(entry, "no marketplace entry for the plugin");
    assert.equal(path.resolve(kit, entry.source), plugin);
  });
  test("the four agents are in agents/, named as the hooks and prompts expect", () => {
    const names = fs
      .readdirSync(path.join(plugin, "agents"))
      .map((f) => /^name:\s*(\S+)/m.exec(fs.readFileSync(path.join(plugin, "agents", f), "utf8"))?.[1])
      .sort();
    assert.deepEqual(names, ["implementer", "orchestrator", "reviewer", "verifier"]);
  });
  test("the orchestrator keeps its effort line", () =>
    assert.match(fs.readFileSync(path.join(plugin, "agents", "orchestrator.md"), "utf8"), /^effort: high$/m));
  test("no agent or plugin file still names the old config or npm run wt", () => {
    const files = ["agents", "hooks", "scripts", "templates", "bin"].flatMap((d) =>
      fs.readdirSync(path.join(plugin, d)).map((f) => path.join(plugin, d, f)),
    );
    for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /guard-config|npm run wt/, f);
  });
});

describe("hooks/hooks.json", () => {
  const file = path.join(plugin, "hooks", "hooks.json");
  const { hooks } = readJson(file); // throws if it isn't valid JSON
  const handlers = Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher, ...h }))),
  );

  test("is valid JSON with a hooks object", () => assert.equal(typeof hooks, "object"));
  test("the stop gate's matcher names the namespaced implementer, not the bare name", () => {
    const stop = hooks.SubagentStop;
    assert.ok(stop?.length, "no SubagentStop hook");
    for (const { matcher } of stop) {
      const re = new RegExp(matcher);
      assert.match(IMPLEMENTER, re);
      assert.doesNotMatch("implementer", re);
      assert.doesNotMatch("other-kit:implementer", re);
      assert.doesNotMatch(`${IMPLEMENTER}-2`, re);
    }
  });
  test("every guard fails closed (onFailure: block)", () => {
    const guards = handlers.filter((h) => h.event === "PreToolUse");
    assert.equal(guards.length, 3);
    for (const h of guards) assert.equal(h.onFailure, "block", h.command);
  });
  test("every command runs a script that exists in the plugin, through ${CLAUDE_PLUGIN_ROOT}", () => {
    for (const h of handlers) {
      assert.equal(h.type, "command");
      const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/.exec(h.command);
      assert.ok(m, `not a node "\${CLAUDE_PLUGIN_ROOT}/..." command: ${h.command}`);
      assert.ok(fs.existsSync(path.join(plugin, m[1])), `missing: ${m[1]}`);
    }
  });
  // The plugin's hooks are the legacy install's, moved: same events,
  // matchers, timeouts, onFailure and status message, with the scripts run
  // from the plugin and the stop gate matching the namespaced implementer.
  test("wires the same hooks as the legacy template/.claude/settings.json", () => {
    const legacy = readJson(path.join(kit, "template", ".claude", "settings.json")).hooks;
    const moved = JSON.parse(
      JSON.stringify(legacy)
        .replaceAll('\\"$CLAUDE_PROJECT_DIR/.claude/hooks/', '\\"${CLAUDE_PLUGIN_ROOT}/hooks/')
        .replaceAll('"matcher":"implementer"', `"matcher":"^${IMPLEMENTER}$"`),
    );
    assert.deepEqual(hooks, moved);
  });
});

describe("templates/orchestrator-kit.json", () => {
  test("has every known key, and loads as a repo's config", () => {
    const example = readJson(path.join(plugin, "templates", "orchestrator-kit.json"));
    assert.deepEqual(Object.keys(example).sort(), Object.keys(DEFAULTS).sort());
    const d = path.join(tmp, "example");
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(d, ".claude", "orchestrator-kit.json"), JSON.stringify(example));
    assert.deepEqual(loadConfig(d), { ...DEFAULTS, ...example });
  });
});

// The orchestrator runs the worktree script as `orchestrator-kit-wt`: Claude
// Code puts the plugin's bin/ on the Bash and PowerShell tools' PATH. Here
// each form runs `list` in a fresh kit repo and must reach the script.
describe("bin/orchestrator-kit-wt", () => {
  const bin = path.join(plugin, "bin");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
  fs.copyFileSync(path.join(plugin, "templates", "orchestrator-kit.json"), path.join(repo, ".claude", "orchestrator-kit.json"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const reached = (r) => {
    assert.equal(r.status, 0, `${r.error?.message ?? ""}${r.stderr}`);
    assert.match(r.stdout, /main checkout {2}main /);
  };
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };

  test("the sh command is executable in git", () => {
    const r = spawnSync("git", ["ls-files", "-s", "plugins/orchestrator-kit/bin/orchestrator-kit-wt"], { cwd: kit, encoding: "utf8" });
    assert.match(r.stdout, /^100755 /);
  });
  const sh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
  test("sh: runs the worktree script from PATH", { skip: !sh && "no sh on PATH" }, () =>
    reached(spawnSync("sh", ["-c", "orchestrator-kit-wt list"], { cwd: repo, encoding: "utf8", env })));
  test("Windows: the .cmd runs the worktree script from PATH", { skip: process.platform !== "win32" && "Windows only" }, () =>
    reached(spawnSync("orchestrator-kit-wt list", { cwd: repo, encoding: "utf8", env, shell: true })));
  test("a failure's exit code comes through", { skip: process.platform !== "win32" && !sh && "no shell" }, () => {
    const r =
      process.platform === "win32"
        ? spawnSync("orchestrator-kit-wt nonsense", { cwd: repo, encoding: "utf8", env, shell: true })
        : spawnSync("sh", ["-c", "orchestrator-kit-wt nonsense"], { cwd: repo, encoding: "utf8", env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: orchestrator-kit-wt/);
  });
});
