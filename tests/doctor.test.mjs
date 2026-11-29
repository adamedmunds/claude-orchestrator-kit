// node --test tests/
// scripts/doctor.mjs (orchestrator-kit-doctor): a fully set-up copy of the
// sample app passes, and each check fails or warns on its own when what it
// checks is broken. Machine setup is read from a temp CLAUDE_CONFIG_DIR.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fixtureRepo, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-doctor-test-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;

const CHECKS = [
  "Node",
  "Kit config",
  "Project file",
  "Agent copies",
  "Old hook wiring",
  "Orchestrator guard",
  "Command guard (push)",
  "Command guard (squash)",
  "Implementer guard",
  "Stop gate",
  "Verify",
  "Conflicting plugins",
  "Machine setup",
];

// A Claude config folder with machine setup applied.
const machine = path.join(tmp, "claude-config");
fs.mkdirSync(machine);
assert.equal(runScript("machine-setup.mjs", ["--apply"], tmp, { CLAUDE_CONFIG_DIR: machine }).status, 0);

// A copy of the sample app set up for the kit (just-me), project file filled in.
function setUp({ mode = "just-me", fill = true } = {}) {
  const dir = fixtureRepo(path.join(tmp, `r${n++}`));
  const r = runScript("kit-init.mjs", ["--mode", mode], dir);
  assert.equal(r.status, 0, r.stderr);
  const project = path.join(dir, ".claude", "orchestrator-kit", "project.md");
  if (fill) fs.writeFileSync(project, fs.readFileSync(project, "utf8").replaceAll("<fill in>", "none"));
  return dir;
}

// Runs the doctor: { status, checks: { label: "PASS" | "WARN" | "FAIL" }, out }.
function doctor(dir, args = [], env = {}) {
  const r = runScript("doctor.mjs", args, dir, { CLAUDE_CONFIG_DIR: machine, ...env });
  const checks = {};
  for (const m of r.stdout.matchAll(/^(PASS|WARN|FAIL) {2}(.+?): /gm)) checks[m[2]] = m[1];
  return { status: r.status, checks, out: `${r.stdout}\n${r.stderr}` };
}

// `expected` for the named checks, PASS for every other one; and every
// WARN/FAIL comes with a fix line.
function only(result, expected) {
  const want = Object.fromEntries(CHECKS.map((c) => [c, expected[c] ?? "PASS"]));
  assert.deepEqual(result.checks, want, result.out);
  const lines = result.out.split("\n");
  lines.forEach((l, i) => {
    if (/^(WARN|FAIL) /.test(l)) assert.match(lines.slice(i + 1).find((x) => !/^ {8}/.test(x)) ?? "", /^ {6}fix: \S/, l);
  });
  assert.equal(result.status, Object.values(want).includes("FAIL") ? 1 : 0, result.out);
}

// A copy of the plugin's hooks folder, with `replace` written over its files.
function stubHooks(replace) {
  const dir = path.join(tmp, `hooks-${n++}`);
  fs.cpSync(path.join(plugin, "hooks"), dir, { recursive: true });
  for (const [f, text] of Object.entries(replace)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
const ALLOW = "process.exit(0);\n"; // a guard that allows everything

describe("doctor", () => {
  test("a fully set-up repo passes every check", () => only(doctor(setUp()), {}));
  test("whole-repo mode passes too", () => only(doctor(setUp({ mode: "whole-repo" })), {}));
  test("runs from a subfolder", () => only(doctor(path.join(setUp(), "src")), {}));

  test("a stale agent copy fails", () => {
    const dir = setUp();
    fs.mkdirSync(path.join(dir, ".claude", "agents"));
    fs.writeFileSync(path.join(dir, ".claude", "agents", "implementer.md"), "---\nname: implementer\n---\n");
    const r = doctor(dir);
    only(r, { "Agent copies": "FAIL" });
    assert.match(r.out, /implementer\.md would override[\s\S]*fix: run the migration \(coming in a later phase\) or remove them/);
  });

  test("old hook wiring fails", () => {
    const dir = setUp();
    fs.copyFileSync(path.join(kit, "template", ".claude", "settings.json"), path.join(dir, ".claude", "settings.json"));
    const r = doctor(dir);
    only(r, { "Old hook wiring": "FAIL" });
    assert.match(r.out, /orchestrator-guard\.mjs/);
    assert.match(r.out, /implementer-stop\.mjs/);
  });

  test("an invalid config fails (and the checks that need it are skipped, not passed)", () => {
    const dir = setUp();
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), '{ "protectedBranches": null }');
    const r = doctor(dir);
    only(r, {
      "Kit config": "FAIL",
      "Orchestrator guard": "WARN",
      "Command guard (push)": "WARN",
      "Command guard (squash)": "WARN",
      "Implementer guard": "WARN",
      Verify: "WARN",
      "Conflicting plugins": "WARN",
    });
    assert.match(r.out, /`protectedBranches` must be/);
  });

  test("a missing config fails", () => {
    const dir = setUp();
    fs.rmSync(path.join(dir, ".claude", "orchestrator-kit.json"));
    const r = doctor(dir);
    assert.equal(r.checks["Kit config"], "FAIL");
    assert.match(r.out, /run orchestrator-kit-init/);
    assert.equal(r.status, 1);
  });

  test("placeholders left in the project file warn", () => {
    const r = doctor(setUp({ fill: false }));
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /13 "<fill in>" placeholder\(s\) left/);
  });

  test("a missing project file fails", () => {
    const dir = setUp();
    fs.rmSync(path.join(dir, ".claude", "orchestrator-kit", "project.md"));
    only(doctor(dir), { "Project file": "FAIL" });
  });

  test("a failing verify fails, with its output", () => {
    const dir = setUp();
    fs.writeFileSync(path.join(dir, "src", "greet.mjs"), "export const greet = () => 'nope';\n");
    const r = doctor(dir);
    only(r, { Verify: "FAIL" });
    assert.match(r.out, /`npm run verify` exited 1/);
  });

  test("--skip-verify warns", () => only(doctor(setUp(), ["--skip-verify"]), { Verify: "WARN" }));

  test("a conflicting plugin left enabled warns", () => {
    const dir = setUp();
    fs.writeFileSync(
      path.join(dir, ".claude", "settings.local.json"),
      JSON.stringify({ enabledPlugins: { "superpowers@claude-plugins-official": true } }),
    );
    const r = doctor(dir);
    only(r, { "Conflicting plugins": "WARN" });
    assert.match(r.out, /not switched off for this repo: superpowers@claude-plugins-official/);
  });

  test("settings.local.json wins over settings.json for conflicting plugins", () => {
    const dir = setUp({ mode: "whole-repo" });
    fs.writeFileSync(
      path.join(dir, ".claude", "settings.local.json"),
      JSON.stringify({ enabledPlugins: { "superpowers@claude-plugins-official": true } }),
    );
    only(doctor(dir), { "Conflicting plugins": "WARN" });
  });

  test("machine setup not done warns, pointing at /kit-machine-setup", () => {
    const empty = path.join(tmp, `config-${n++}`);
    fs.mkdirSync(empty);
    const r = doctor(setUp(), [], { CLAUDE_CONFIG_DIR: empty });
    only(r, { "Machine setup": "WARN" });
    assert.match(r.out, /fix: run \/kit-machine-setup/);
  });

  for (const [label, file] of [
    ["Orchestrator guard", "orchestrator-guard.mjs"],
    ["Implementer guard", "implementer-guard.mjs"],
  ])
    test(`${label}: a guard that allows fails`, () => {
      const r = doctor(setUp(), ["--hooks-dir", stubHooks({ [file]: ALLOW })]);
      only(r, { [label]: "FAIL" });
      assert.match(r.out, /expected deny, got allow/);
    });

  test("command guard: a guard that allows fails both its checks", () =>
    only(doctor(setUp(), ["--hooks-dir", stubHooks({ "command-guard.mjs": ALLOW })]), {
      "Command guard (push)": "FAIL",
      "Command guard (squash)": "FAIL",
    }));

  test("a guard that crashes fails", () => {
    const r = doctor(setUp(), ["--hooks-dir", stubHooks({ "orchestrator-guard.mjs": "throw new Error('boom');\n" })]);
    only(r, { "Orchestrator guard": "FAIL" });
    assert.match(r.out, /crashed/);
  });

  test("a stop gate that isn't wired fails", () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"));
    hooks.hooks.SubagentStop[0].matcher = "implementer"; // the bare name doesn't match the plugin's agent
    only(doctor(setUp(), ["--hooks-dir", stubHooks({ "hooks.json": JSON.stringify(hooks) })]), { "Stop gate": "FAIL" });
  });

  test("checks with a rule turned off are skipped with a warning", () => {
    const dir = setUp();
    const file = path.join(dir, ".claude", "orchestrator-kit.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), protectedBranches: [], merge: { blockSquash: false } }));
    only(doctor(dir), { "Command guard (push)": "WARN", "Command guard (squash)": "WARN", "Implementer guard": "WARN" });
  });

  test("outside a git repo it says so", () => {
    const dir = path.join(tmp, `plain-${n++}`);
    fs.mkdirSync(dir);
    const r = doctor(dir);
    assert.equal(r.status, 1);
    assert.match(r.out, /Not inside a git repo/);
  });
});
