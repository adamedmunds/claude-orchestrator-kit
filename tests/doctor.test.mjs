// node --test tests/
// scripts/doctor.mjs (orchestrator-kit-doctor): a fully set-up copy of the
// sample app passes, and each check fails or warns on its own when what it
// checks is broken. User settings are read from a temp CLAUDE_CONFIG_DIR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { commitAll, fixtureRepo, git, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-doctor-test-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;

const CHECKS = [
  "Node",
  "Kit config",
  "Protected branches",
  "Project file",
  "Hooks enabled",
  "Plugin enabled",
  "Agent names",
  "Old hook wiring",
  "Orchestrator guard script",
  "Command guard script (push)",
  "Command guard script (squash)",
  "Implementer guard script",
  "Stop gate wiring",
  "Verify",
  "Verify on base branch",
  "Acceptance library",
  "Playwright",
  "Acceptance library on base branch",
  "Conflicting plugins",
  "Machine setup",
];

// A Claude config folder with machine setup applied.
const machine = path.join(tmp, "claude-config");
fs.mkdirSync(machine);
assert.equal(runScript("machine-setup.mjs", ["--apply"], tmp, { CLAUDE_CONFIG_DIR: machine }).status, 0);
// A copy of it, with `change` applied to its settings.json.
function machineWith(change) {
  const dir = path.join(tmp, `config-${n++}`);
  fs.cpSync(machine, dir, { recursive: true });
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
  return dir;
}

// A stand-in for `npm i -D @playwright/test` and `npx playwright install
// chromium` in `dir`: @playwright/test in package.json's devDependencies;
// @playwright/test, playwright and playwright-core laid out as npm would;
// and a chromium.launch() that works when the browser file is there (with
// `browser`) and fails as Playwright does when it isn't.
function fakePlaywright(dir, { browser = true } = {}) {
  const nm = path.join(dir, "node_modules");
  const pkg = (name, files) => {
    fs.mkdirSync(path.join(nm, name), { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(nm, name, f), text);
  };
  const exe = path.join(nm, "playwright-core", "fake-browsers", "chrome.exe");
  pkg("@playwright/test", { "package.json": JSON.stringify({ name: "@playwright/test", version: "1.99.0", main: "index.js" }), "index.js": 'module.exports = require("playwright");\n' });
  pkg("playwright", { "package.json": JSON.stringify({ name: "playwright", version: "1.99.0", main: "index.js" }), "index.js": "module.exports = {};\n" });
  pkg("playwright-core", {
    "package.json": JSON.stringify({ name: "playwright-core", version: "1.99.0", main: "index.js" }),
    "index.js": `const fs = require("fs");
const exe = ${JSON.stringify(exe)};
module.exports = { chromium: {
  executablePath: () => exe,
  launch: async () => {
    if (!fs.existsSync(exe)) throw new Error("browserType.launch: Executable doesn't exist at " + exe);
    return { close: async () => {} };
  },
} };\n`,
  });
  const pkgFile = path.join(dir, "package.json");
  const pj = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  fs.writeFileSync(pkgFile, `${JSON.stringify({ ...pj, devDependencies: { ...(pj.devDependencies ?? {}), "@playwright/test": "^1.99.0" } }, null, 2)}\n`);
  if (browser) {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
  }
}

// A copy of the sample app set up for the kit, project file filled in, and
// what verify needs committed to main.
function setUp({ mode = "just-me", fill = true, commit = true, playwright = true } = {}) {
  const dir = fixtureRepo(path.join(tmp, `r${n++}`));
  const r = runScript("kit-init.mjs", ["--mode", mode], dir);
  assert.equal(r.status, 0, r.stderr);
  const project = path.join(dir, ".claude", "orchestrator-kit", "project.md");
  if (fill) fs.writeFileSync(project, fs.readFileSync(project, "utf8").replaceAll("<fill in>", "none"));
  if (playwright) fakePlaywright(dir, playwright === "no browser" ? { browser: false } : {});
  if (commit) commitAll(dir, "kit setup");
  return dir;
}
const file = (dir, rel) => path.join(dir, ...rel.split("/"));
const editJson = (f, change) => fs.writeFileSync(f, JSON.stringify(change(JSON.parse(fs.readFileSync(f, "utf8")))));
const editConfig = (dir, change) => editJson(file(dir, ".claude/orchestrator-kit.json"), change);

// Runs the doctor: { status, checks: { label: "PASS" | "WARN" | "FAIL" }, out }.
function doctor(dir, args = [], env = {}) {
  const r = runScript("doctor.mjs", args, dir, { CLAUDE_CONFIG_DIR: machine, ...env });
  const checks = {};
  for (const m of r.stdout.matchAll(/^(PASS|WARN|FAIL) {2}(.+?): /gm)) checks[m[2]] = m[1];
  return { status: r.status, checks, out: `${r.stdout}\n${r.stderr}` };
}

// `expected` for the named checks, PASS for every other one; every WARN and
// FAIL comes with a fix line; exit 1 exactly when something failed.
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
const ALLOW = "process.exit(0);\n"; // a guard script that allows everything
const NEEDS_CONFIG = ["Protected branches", "Orchestrator guard script", "Command guard script (push)", "Command guard script (squash)", "Implementer guard script", "Verify", "Verify on base branch", "Acceptance library", "Playwright", "Acceptance library on base branch", "Conflicting plugins"];

describe("doctor: a working setup", () => {
  test("a fully set-up repo passes every check", () => only(doctor(setUp()), {}));
  test("whole-repo mode passes too", () => only(doctor(setUp({ mode: "whole-repo" })), {}));
  test("runs from a subfolder", () => only(doctor(path.join(setUp(), "src")), {}));
  test("the PASS lines say what was run", () => {
    const { out } = doctor(setUp());
    assert.match(out, /^PASS {2}Orchestrator guard script: run directly, denies an orchestrator edit of src\/__doctor__\.ts$/m);
    assert.match(out, /^PASS {2}Stop gate wiring: the plugin's hooks\.json runs implementer-stop\.mjs/m);
  });
});

describe("doctor: the environment", () => {
  test("no node on PATH fails the Node check", (t) => {
    const where = spawnSync(process.platform === "win32" ? "where" : "which", ["git"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0].trim();
    const gitDir = path.dirname(where);
    if (!where || ["node", "node.exe"].some((f) => fs.existsSync(path.join(gitDir, f)))) return t.skip("git and node share a folder here");
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
    const dir = setUp();
    const r = spawnSync(process.execPath, [path.join(plugin, "scripts", "doctor.mjs"), "--skip-verify"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, PATH: gitDir, CLAUDE_CONFIG_DIR: machine, GIT_CEILING_DIRECTORIES: tmp },
    });
    const checks = {};
    for (const m of r.stdout.matchAll(/^(PASS|WARN|FAIL) {2}(.+?): /gm)) checks[m[2]] = m[1];
    only({ status: r.status, checks, out: `${r.stdout}\n${r.stderr}` }, { Node: "FAIL", Verify: "WARN" });
    assert.match(r.stdout, /^FAIL {2}Node: no node on PATH$/m);
  });

  for (const layer of ["user", "project", "local"])
    test(`disableAllHooks in the ${layer} settings fails`, () => {
      const dir = setUp();
      let env = {};
      if (layer === "user") env = { CLAUDE_CONFIG_DIR: machineWith((s) => ({ ...s, disableAllHooks: true })) };
      else if (layer === "project") fs.writeFileSync(file(dir, ".claude/settings.json"), '{ "disableAllHooks": true }');
      else editJson(file(dir, ".claude/settings.local.json"), (s) => ({ ...s, disableAllHooks: true }));
      const r = doctor(dir, [], env);
      only(r, { "Hooks enabled": "FAIL" });
      assert.match(r.out, /disableAllHooks is true in .*none of the kit's hooks run/);
    });

  for (const layer of ["user", "project", "local"])
    test(`the plugin switched off in the ${layer} settings fails`, () => {
      const dir = setUp();
      const off = (s) => ({ ...s, enabledPlugins: { ...(s.enabledPlugins ?? {}), "orchestrator-kit@orchestrator-kit": false } });
      let env = {};
      if (layer === "user") env = { CLAUDE_CONFIG_DIR: machineWith(off) };
      else if (layer === "project") fs.writeFileSync(file(dir, ".claude/settings.json"), JSON.stringify(off({})));
      else editJson(file(dir, ".claude/settings.local.json"), off);
      const r = doctor(dir, [], env);
      only(r, { "Plugin enabled": "FAIL" });
      assert.match(r.out, /switched off: orchestrator-kit@orchestrator-kit/);
    });

  test("the plugin switched off lower down but on higher up passes, saying so", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/settings.json"), '{ "enabledPlugins": { "orchestrator-kit@mine": false } }');
    editJson(file(dir, ".claude/settings.local.json"), (s) => ({ ...s, enabledPlugins: { ...s.enabledPlugins, "orchestrator-kit@mine": true } }));
    const r = doctor(dir);
    only(r, {});
    assert.match(r.out, /a lower settings layer switches orchestrator-kit@mine off, but a higher one switches it on/);
  });

  test("a project agent named like a kit agent fails, whatever its file is called", () => {
    const dir = setUp();
    fs.mkdirSync(file(dir, ".claude/agents"));
    fs.writeFileSync(file(dir, ".claude/agents/lead.md"), "---\nname: orchestrator\ndescription: x\n---\n");
    const r = doctor(dir);
    only(r, { "Agent names": "FAIL" });
    assert.match(r.out, /\.claude\/agents\/lead\.md use a kit agent's name[\s\S]*fix: run the migration \(coming in a later phase\) or remove them/);
  });

  test("a project agent file called implementer.md with its own name is fine", () => {
    const dir = setUp();
    fs.mkdirSync(file(dir, ".claude/agents"));
    fs.writeFileSync(file(dir, ".claude/agents/implementer.md"), "---\nname: my-builder\n---\n");
    only(doctor(dir), {});
  });

  test("a user agent named like a kit agent fails", () => {
    const config = machineWith((s) => s);
    fs.mkdirSync(path.join(config, "agents"));
    fs.writeFileSync(path.join(config, "agents", "check.md"), '---\nname: "verifier"\n---\n');
    only(doctor(setUp(), [], { CLAUDE_CONFIG_DIR: config }), { "Agent names": "FAIL" });
  });

  test("old hook wiring fails", () => {
    const dir = setUp();
    fs.copyFileSync(path.join(kit, "template", ".claude", "settings.json"), file(dir, ".claude/settings.json"));
    const r = doctor(dir);
    only(r, { "Old hook wiring": "FAIL" });
    assert.match(r.out, /orchestrator-guard\.mjs/);
    assert.match(r.out, /implementer-stop\.mjs/);
  });

  test("a settings file that can't be read warns where it matters", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/settings.local.json"), "{ nope");
    const r = doctor(dir);
    only(r, { "Hooks enabled": "WARN", "Plugin enabled": "WARN", "Conflicting plugins": "WARN" });
    assert.match(r.out, /can't tell: .*settings\.local\.json isn't valid JSON/);
  });

  test("machine setup not done warns, pointing at /kit-machine-setup", () => {
    const empty = path.join(tmp, `config-${n++}`);
    fs.mkdirSync(empty);
    const r = doctor(setUp(), [], { CLAUDE_CONFIG_DIR: empty });
    only(r, { "Machine setup": "WARN" });
    assert.match(r.out, /fix: run \/kit-machine-setup/);
  });

  test("a conflicting plugin left enabled warns", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { "superpowers@claude-plugins-official": true } }));
    const r = doctor(dir);
    only(r, { "Conflicting plugins": "WARN" });
    assert.match(r.out, /not switched off for this repo: superpowers@claude-plugins-official/);
  });

  test("settings.local.json wins over settings.json for conflicting plugins", () => {
    const dir = setUp({ mode: "whole-repo" });
    fs.writeFileSync(file(dir, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { "superpowers@claude-plugins-official": true } }));
    only(doctor(dir), { "Conflicting plugins": "WARN" });
  });
});

describe("doctor: the config and project file", () => {
  test("an invalid config fails, with advice to fix it by hand first (and the checks that need it are skipped, not passed)", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/orchestrator-kit.json"), '{ "protectedBranches": null }');
    const r = doctor(dir);
    only(r, { "Kit config": "FAIL", ...Object.fromEntries(NEEDS_CONFIG.map((c) => [c, "WARN"])) });
    assert.match(r.out, /`protectedBranches` must be/);
    assert.match(r.out, /fix: fix the file by hand .* Last resort: orchestrator-kit-init --force replaces it with the template, keeping yours as a \.bak/);
  });

  test("a missing config fails", () => {
    const dir = setUp();
    fs.rmSync(file(dir, ".claude/orchestrator-kit.json"));
    const r = doctor(dir);
    assert.equal(r.checks["Kit config"], "FAIL");
    assert.match(r.out, /run orchestrator-kit-init/);
    assert.equal(r.status, 1);
  });

  test("a default branch that isn't protected warns", () => {
    const dir = setUp();
    git(dir, "checkout", "-q", "-b", "develop");
    const r = doctor(dir);
    only(r, { "Protected branches": "WARN" });
    assert.match(r.out, /the default branch develop .* isn't in protectedBranches[\s\S]*fix: add "develop" to protectedBranches/);
  });

  test("placeholders left in the project file warn, listing the headings", () => {
    const r = doctor(setUp({ fill: false }));
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /not filled in: Tracker, Notes folder, .*, Single-test command/);
  });

  test("an empty project file isn't 'filled in': every heading is reported missing", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/orchestrator-kit/project.md"), "");
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /headings missing: Tracker, Notes folder, .*Single-test command/);
  });

  test("a heading left with only the template's own text, a TODO, a TBD or a spaced placeholder is unfilled", () => {
    const dir = setUp();
    const f = file(dir, ".claude/orchestrator-kit/project.md");
    let text = fs.readFileSync(f, "utf8");
    text = text.replace("## Tracker\n\nnone\n", "## Tracker\n\n"); // only the template's explanation left
    text = text.replace("## Merge style\n\nnone", "## Merge style\n\nTODO");
    text = text.replace("## Never run\n\nnone", "## Never run\n\nTBD, ask Sam");
    text = text.replace("### Single-test command\n\nnone", "### Single-test command\n\n`npx vitest run <path to file>`");
    text = text.replace("### Dev server per port\n\nnone", "### Dev server per port\n\n`npm --prefix <worktree> run dev -- -p <port>`"); // parameters are fine
    text = text.replace(/## Owner-only checks\n[\s\S]*?(?=\n## )/, "");
    fs.writeFileSync(f, text);
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /not filled in: Tracker, Merge style, Never run, Single-test command; headings missing: Owner-only checks/);
  });

  test("a missing project file fails", () => {
    const dir = setUp();
    fs.rmSync(file(dir, ".claude/orchestrator-kit/project.md"));
    only(doctor(dir), { "Project file": "FAIL" });
  });

  test("checks with a rule turned off are skipped with a warning", () => {
    const dir = setUp();
    editConfig(dir, (c) => ({ ...c, protectedBranches: [], merge: { blockSquash: false } }));
    only(doctor(dir), {
      "Protected branches": "WARN",
      "Command guard script (push)": "WARN",
      "Command guard script (squash)": "WARN",
      "Implementer guard script": "WARN",
      "Verify on base branch": "WARN",
      "Acceptance library on base branch": "WARN",
    });
  });
});

describe("doctor: verify", () => {
  test("a failing verify fails, with its output", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, "src/greet.mjs"), "export const greet = () => 'nope';\n");
    const r = doctor(dir);
    only(r, { Verify: "FAIL" });
    assert.match(r.out, /`npm run verify` exited 1/);
  });

  test("a verify with no fast steps fails, saying to set the steps", () => {
    const dir = setUp();
    const f = file(dir, "scripts/verify.mjs");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^ {2}\{ name: "unit tests".*$/m, '  { name: "build", cmd: "node -e 0", limit: 60, full: true },'));
    const r = doctor(dir);
    only(r, { Verify: "FAIL" });
    assert.match(r.out, /no fast steps configured[\s\S]*fix: set the steps in scripts\/verify\.mjs/);
  });

  test("a verify that passes having run zero steps fails", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, "zero.mjs"), "console.log('verify: all 0 steps passed');\n");
    editConfig(dir, (c) => ({ ...c, verifyCommand: "node zero.mjs" }));
    const r = doctor(dir);
    only(r, { Verify: "FAIL" });
    assert.match(r.out, /passed without running a single step/);
  });

  test("--skip-verify warns", () => only(doctor(setUp(), ["--skip-verify"]), { Verify: "WARN" }));

  test("verify not committed to the base branch fails, saying to commit it", () => {
    const r = doctor(setUp({ commit: false }));
    only(r, { "Verify on base branch": "FAIL", "Acceptance library on base branch": "FAIL" });
    assert.match(r.out, /main doesn't have the "verify" script in package\.json and scripts\/verify\.mjs/);
    assert.match(r.out, /fix: commit scripts\/verify\.mjs and the package\.json change to main and push it; ticket worktrees are made from origin\/main/);
  });

  test("a base branch with no commits fails", () => {
    const dir = fixtureRepo(path.join(tmp, `r${n++}`), { commit: false });
    assert.equal(runScript("kit-init.mjs", [], dir).status, 0);
    const r = doctor(dir, ["--skip-verify"]);
    assert.equal(r.checks["Verify on base branch"], "FAIL");
    assert.match(r.out, /the base branch main has no commits/);
  });
});

describe("doctor: the acceptance library", () => {
  test("set up, with Playwright resolving: both pass, naming the version", () => {
    const { out } = doctor(setUp(), ["--skip-verify"]);
    assert.match(out, /^PASS {2}Acceptance library: acceptance\/playwright\.config\.ts, the helper and the "acceptance" npm script are there$/m);
    assert.match(out, /^PASS {2}Playwright: @playwright\/test 1\.99\.0; its Chromium started headless and closed$/m);
    assert.match(out, /^PASS {2}Acceptance library on base branch: main has the acceptance library$/m);
  });

  test('"acceptance": true with the helper gone fails', () => {
    const dir = setUp();
    fs.rmSync(file(dir, "acceptance/_kit/ac.ts"));
    const r = doctor(dir);
    only(r, { "Acceptance library": "FAIL" });
    assert.match(r.out, /says this repo has the acceptance library \("acceptance": true\), but it's missing the helper acceptance\/_kit\/ac\.ts[\s\S]*fix: run orchestrator-kit-init/);
  });

  test('"acceptance": true with the npm script gone fails', () => {
    const dir = setUp();
    editJson(file(dir, "package.json"), (p) => ({ ...p, scripts: { ...p.scripts, acceptance: undefined } }));
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library": "FAIL", Verify: "WARN" });
    assert.match(r.out, /missing the "acceptance" npm script/);
  });

  test('"acceptance": true without Playwright installed fails, with the install step', () => {
    const r = doctor(setUp({ playwright: false }), ["--skip-verify"]);
    only(r, { Playwright: "FAIL", "Acceptance library on base branch": "FAIL", Verify: "WARN" });
    assert.match(r.out, /@playwright\/test doesn't resolve from [\s\S]*fix: npm i -D @playwright\/test, then npx playwright install chromium/);
  });

  test("a config from before the library, with none set up: both warn", () => {
    const dir = setUp({ playwright: false });
    editConfig(dir, (c) => ({ ...c, acceptance: undefined }));
    fs.rmSync(file(dir, "acceptance"), { recursive: true });
    editJson(file(dir, "package.json"), (p) => ({ ...p, scripts: { ...p.scripts, acceptance: undefined } }));
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library": "WARN", Playwright: "WARN", "Acceptance library on base branch": "WARN", Verify: "WARN" });
    assert.match(r.out, /^WARN {2}Acceptance library: not set up yet/m);
  });

  test('"acceptance": true with Playwright but no Chromium fails, saying to install it', () => {
    const r = doctor(setUp({ playwright: "no browser" }), ["--skip-verify"]);
    only(r, { Playwright: "FAIL", Verify: "WARN" });
    assert.match(r.out, /@playwright\/test 1\.99\.0 is there, but its Chromium doesn't start headless, as the library runs it \(browserType\.launch: Executable doesn't exist at .*chrome\.exe\)[\s\S]*fix: npx playwright install chromium/);
  });

  test('"acceptance": true with the library only in the main checkout fails the base-branch check', () => {
    const dir = setUp();
    git(dir, "rm", "-rq", "acceptance");
    git(dir, "commit", "-qm", "drop acceptance");
    git(dir, "checkout", "HEAD~1", "--", "acceptance");
    git(dir, "reset", "-q");
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library on base branch": "FAIL", Verify: "WARN" });
    assert.match(r.out, /main doesn't have acceptance\/playwright\.config\.ts, acceptance\/_kit\/ac\.ts[\s\S]*fix: commit acceptance\/ and the package\.json changes/);
  });

  test('"acceptance": true with @playwright/test missing from the base branch\'s devDependencies fails', () => {
    const dir = setUp();
    editJson(file(dir, "package.json"), (p) => ({ ...p, devDependencies: undefined }));
    commitAll(dir, "drop the devDependency");
    fakePlaywright(dir); // installed here, just not committed
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library on base branch": "FAIL", Verify: "WARN" });
    assert.match(r.out, /main doesn't have @playwright\/test in package\.json's devDependencies/);
  });

  test("a config from before the library, with it set up but no Playwright: Playwright warns", () => {
    const dir = setUp({ playwright: false });
    editConfig(dir, (c) => ({ ...c, acceptance: undefined }));
    only(doctor(dir, ["--skip-verify"]), { Playwright: "WARN", "Acceptance library on base branch": "WARN", Verify: "WARN" });
  });

  test('"acceptance": false with only part of it there warns', () => {
    const dir = setUp();
    editConfig(dir, (c) => ({ ...c, acceptance: false }));
    fs.rmSync(file(dir, "acceptance/playwright.config.ts"));
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library": "WARN", Verify: "WARN" });
    assert.match(r.out, /partly set up: missing acceptance\/playwright\.config\.ts/);
  });
});

describe("doctor: the hook scripts", () => {
  for (const [label, f] of [
    ["Orchestrator guard script", "orchestrator-guard.mjs"],
    ["Implementer guard script", "implementer-guard.mjs"],
  ])
    test(`${label}: one that allows fails`, () => {
      const r = doctor(setUp(), ["--hooks-dir", stubHooks({ [f]: ALLOW })]);
      only(r, { [label]: "FAIL" });
      assert.match(r.out, /expected deny, got allow/);
    });

  test("command guard: one that allows fails both its checks", () =>
    only(doctor(setUp(), ["--hooks-dir", stubHooks({ "command-guard.mjs": ALLOW })]), {
      "Command guard script (push)": "FAIL",
      "Command guard script (squash)": "FAIL",
    }));

  test("a guard script that crashes fails", () => {
    const r = doctor(setUp(), ["--hooks-dir", stubHooks({ "orchestrator-guard.mjs": "throw new Error('boom');\n" })]);
    only(r, { "Orchestrator guard script": "FAIL" });
    assert.match(r.out, /crashed/);
  });

  test("a stop gate that isn't wired fails", () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"));
    hooks.hooks.SubagentStop[0].matcher = "implementer"; // the bare name doesn't match the plugin's agent
    only(doctor(setUp(), ["--hooks-dir", stubHooks({ "hooks.json": JSON.stringify(hooks) })]), { "Stop gate wiring": "FAIL" });
  });
});

test("doctor: outside a git repo it says so", () => {
  const dir = path.join(tmp, `plain-${n++}`);
  fs.mkdirSync(dir);
  const r = doctor(dir);
  assert.equal(r.status, 1);
  assert.match(r.out, /Not inside a git repo/);
});
