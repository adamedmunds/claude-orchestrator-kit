// node --test tests/
// scripts/doctor.mjs (orchestrator-kit-doctor): a fully set-up copy of the
// sample app passes, and each check fails or warns on its own when what it
// checks is broken. User settings are read from a temp CLAUDE_CONFIG_DIR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { latestText } from "../plugins/orchestrator-kit/scripts/legacy-kit.mjs";
import { commitAll, fixtureRepo, git, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-doctor-test-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;

const CHECKS = [
  "Node",
  "Kit config",
  "Protected branches",
  "Project file",
  "Verification guide",
  "Hooks enabled",
  "Plugin enabled",
  "Agent names",
  "Old hook wiring",
  "Orchestrator guard script",
  "Command guard script (push)",
  "Command guard script (squash)",
  "Command guard script (PR gate)",
  "Implementer guard script",
  "Stop gate wiring",
  "Verify",
  "Verify on base branch",
  "Verification guide on base branch",
  "Acceptance library",
  "playwright-cli",
  "Playwright",
  "Acceptance library on base branch",
  "Conflicting plugins",
  "Machine setup",
];

// A Claude config folder with machine setup applied.
const machine = path.join(tmp, "claude-config");
fs.mkdirSync(machine);
assert.equal(runScript("machine-setup.mjs", ["--apply"], tmp, { CLAUDE_CONFIG_DIR: machine }).status, 0);
// As a marketplace install leaves it: the plugin listed in enabledPlugins.
{
  const f = path.join(machine, "settings.json");
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), enabledPlugins: { "orchestrator-kit@orchestrator-kit": true } }));
}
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

// A copy of the sample app set up for the kit, project file and
// verification guide filled in, Playwright stood in for (see
// fakePlaywright), and what verify, the guide and the acceptance library
// need committed to main.
function setUp({ mode = "just-me", fill = true, guide = true, commit = true, playwright = true, acceptance = true } = {}) {
  const dir = fixtureRepo(path.join(tmp, `r${n++}`));
  const r = runScript("kit-init.mjs", ["--mode", mode, ...(acceptance ? [] : ["--no-acceptance"])], dir);
  assert.equal(r.status, 0, r.stderr);
  const project = path.join(dir, ".claude", "orchestrator-kit", "project.md");
  if (fill) fs.writeFileSync(project, fs.readFileSync(project, "utf8").replaceAll("<fill in>", "none"));
  if (guide) fillGuide(dir);
  if (playwright) fakePlaywright(dir, playwright === "no browser" ? { browser: false } : {});
  if (commit) commitAll(dir, "kit setup");
  return dir;
}
// The guide template filled in: "none" for each fact, a health check URL,
// and one real feature file listed in the index.
const GREETING = [
  "# Greeting",
  "",
  "The app greets a person by name.",
  "",
  "## Sub-features",
  "",
  "- `greet-name`: greet(\"Ada\") returns \"Hello, Ada!\".",
  "",
  "## How to get to it (user's view)",
  "",
  "- Call `greet` from `src/greet.mjs`.",
  "",
  "## Driving it",
  "",
  "Preconditions:",
  "",
  "- Nothing; it has no state.",
  "",
  "- **Greet.** Run `node -e \"import('./src/greet.mjs').then(m => console.log(m.greet('Ada')))\"`. It prints `Hello, Ada!`.",
  "",
  "## Gotchas",
  "",
  "- None.",
  "",
].join("\n");
const GUIDE = ".claude/skills/verify-app";
const HEALTH = "`curl -fsS http://localhost:3000/health` returns `ok`";
function fillGuide(dir) {
  const g = path.join(dir, ...GUIDE.split("/"));
  const skill = path.join(g, "SKILL.md");
  const text = fs.readFileSync(skill, "utf8").replaceAll("<fill in>", "none").replace("## Health check\n\nnone", `## Health check\n\n${HEALTH}`);
  assert.match(text, /## Health check\n\n`curl/);
  fs.writeFileSync(skill, text);
  fs.writeFileSync(path.join(g, "features", "greeting.md"), GREETING);
  const index = path.join(g, "features", "README.md");
  fs.writeFileSync(index, fs.readFileSync(index, "utf8").replace(/^- \[Example feature\].*$/m, "- [Greeting](./greeting.md): the greeting."));
}
const file = (dir, rel) => path.join(dir, ...rel.split("/"));
const editJson = (f, change) => fs.writeFileSync(f, JSON.stringify(change(JSON.parse(fs.readFileSync(f, "utf8")))));
const editConfig = (dir, change) => editJson(file(dir, ".claude/orchestrator-kit.json"), change);

// A folder with a stand-in for playwright-cli, first on PATH.
const cliDir = path.join(tmp, "cli");
fs.mkdirSync(cliDir);
fs.writeFileSync(path.join(cliDir, "playwright-cli.cmd"), "@echo 0.1.99\r\n");
fs.writeFileSync(path.join(cliDir, "playwright-cli"), "#!/bin/sh\necho 0.1.99\n", { mode: 0o755 });
const PATH = `${cliDir}${path.delimiter}${process.env.PATH}`;

// Runs the doctor: { status, checks: { label: "PASS" | "WARN" | "FAIL" }, out }.
function doctor(dir, args = [], env = {}) {
  const r = runScript("doctor.mjs", args, dir, { CLAUDE_CONFIG_DIR: machine, PATH, ...env });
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

// A copy of the plugin's hooks folder, with `replace` written over it. The
// copy keeps the plugin's layout (scripts/ beside hooks/): the command guard
// imports the evidence format from scripts/.
function stubHooks(replace) {
  const root = path.join(tmp, `plugin-${n++}`);
  const dir = path.join(root, "hooks");
  fs.cpSync(path.join(plugin, "hooks"), dir, { recursive: true });
  fs.cpSync(path.join(plugin, "scripts"), path.join(root, "scripts"), { recursive: true });
  for (const [f, text] of Object.entries(replace)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
const ALLOW = "process.exit(0);\n"; // a guard script that allows everything
const NEEDS_CONFIG = ["Protected branches", "Orchestrator guard script", "Command guard script (push)", "Command guard script (squash)", "Command guard script (PR gate)", "Implementer guard script", "Verify", "Verify on base branch", "Verification guide on base branch", "Acceptance library", "playwright-cli", "Playwright", "Acceptance library on base branch", "Conflicting plugins"];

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
    only({ status: r.status, checks, out: `${r.stdout}\n${r.stderr}` }, { Node: "FAIL", "playwright-cli": "WARN", Verify: "WARN" });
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

  test("the plugin in no settings layer warns that it can't confirm it's installed", () => {
    const r = doctor(setUp(), [], { CLAUDE_CONFIG_DIR: machineWith(({ enabledPlugins, ...s }) => s) });
    only(r, { "Plugin enabled": "WARN" });
    assert.match(r.out, /isn't in enabledPlugins in any settings layer, so the doctor can't confirm it's installed[\s\S]*fix: check \/plugin/);
  });

  test("machine settings that can't be read warn where it matters", () => {
    const config = path.join(tmp, `config-${n++}`);
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, "settings.json"), "{ nope");
    const r = doctor(setUp(), [], { CLAUDE_CONFIG_DIR: config });
    only(r, { "Machine setup": "WARN", "Hooks enabled": "WARN", "Plugin enabled": "WARN" });
    assert.match(r.out, /^WARN {2}Machine setup: .*settings\.json isn't valid JSON/m);
    assert.match(r.out, /fix: fix it by hand, then run \/kit-machine-setup/);
  });

  test("a project agent named like a kit agent fails, whatever its file is called", () => {
    const dir = setUp();
    fs.mkdirSync(file(dir, ".claude/agents"));
    fs.writeFileSync(file(dir, ".claude/agents/lead.md"), "---\nname: orchestrator\ndescription: x\n---\n");
    const r = doctor(dir);
    only(r, { "Agent names": "FAIL" });
    assert.match(r.out, /\.claude\/agents\/lead\.md use a kit agent's name[\s\S]*fix: run \/kit-migrate \(orchestrator-kit-migrate\), or remove them/);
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
    fs.writeFileSync(file(dir, ".claude/settings.json"), latestText(".claude/settings.json")); // the old per-repo kit's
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
    only(r, { "Machine setup": "WARN", "Plugin enabled": "WARN" }); // an empty config lists no plugin either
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
    git(dir, "update-ref", "refs/remotes/origin/develop", "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    const r = doctor(dir);
    only(r, { "Protected branches": "WARN" });
    assert.match(r.out, /the default branch develop \(from origin\/HEAD\) isn't in protectedBranches[\s\S]*fix: add "develop" to protectedBranches/);
  });

  test("with no origin/HEAD, main or master, the current branch is only a guess: a warning, never a pass", () => {
    const dir = fixtureRepo(path.join(tmp, `r${n++}`), { branch: "feat/abc-1" });
    assert.equal(runScript("kit-init.mjs", [], dir).status, 0);
    const f = file(dir, ".claude/orchestrator-kit/project.md");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replaceAll("<fill in>", "none"));
    fillGuide(dir);
    fakePlaywright(dir);
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Protected branches": "WARN" });
    assert.match(r.out, /couldn't find the default branch .*the current branch is feat\/abc-1[\s\S]*fix: check protectedBranches .* by hand/);
  });

  test("a heading that appears twice warns, and every copy must be filled in", () => {
    const dir = setUp();
    const f = file(dir, ".claude/orchestrator-kit/project.md");
    fs.appendFileSync(f, "\n## Tracker\n\n<fill in>\n\n## Merge style\n\n`gh pr merge --merge`\n");
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /not filled in: Tracker; headings more than once: Tracker, Merge style \(keep each fact in one place\)/);
  });

  test("placeholders left in the project file warn, listing the headings", () => {
    const r = doctor(setUp({ fill: false }));
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /not filled in: Tracker, Notes folder, .*, Never run$/m);
  });

  test("an empty project file isn't 'filled in': every heading is reported missing", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, ".claude/orchestrator-kit/project.md"), "");
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /headings missing: Tracker, Notes folder, .*Never run$/m);
  });

  test("a heading left with only the template's own text, a TODO, a TBD or a spaced placeholder is unfilled", () => {
    const dir = setUp();
    const f = file(dir, ".claude/orchestrator-kit/project.md");
    let text = fs.readFileSync(f, "utf8");
    text = text.replace("## Tracker\n\nnone\n", "## Tracker\n\n"); // only the template's explanation left
    text = text.replace("## Merge style\n\nnone", "## Merge style\n\nTODO");
    text = text.replace("## Never run\n\nnone", "## Never run\n\nTBD, ask Sam");
    text = text.replace("## Shared local database\n\nnone", "## Shared local database\n\n`npm --prefix <worktree> run db:migrate -- <migration name>`");
    text = text.replace("## PR release notes must cover\n\nnone", "## PR release notes must cover\n\nmigrations in `<worktree>/db`"); // parameters are fine
    text = text.replace(/## Owner-only checks\n[\s\S]*?(?=\n## )/, "");
    fs.writeFileSync(f, text);
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /not filled in: Tracker, Shared local database, Merge style, Never run; headings missing: Owner-only checks/);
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
      "Verification guide on base branch": "WARN",
      "Acceptance library on base branch": "WARN",
    });
  });
});

describe("doctor: the verification guide", () => {
  const guideFile = (dir, rel = "SKILL.md") => file(dir, `${GUIDE}/${rel}`);
  test("a filled-in guide on the base branch passes, saying what it checked", () => {
    const r = doctor(setUp());
    only(r, {});
    assert.match(r.out, /^PASS {2}Verification guide: every heading is filled in, the health check names what to run, and 1 feature file\(s\), all in the index$/m);
    assert.match(r.out, /^PASS {2}Verification guide on base branch: main has \.claude\/skills\/verify-app\/, the same as this checkout$/m);
  });

  test("the template as kit-init wrote it warns, listing every heading and the missing feature files", () => {
    const r = doctor(setUp({ guide: false }));
    only(r, { "Verification guide": "WARN" });
    assert.match(
      r.out,
      /^WARN {2}Verification guide: not filled in: Local stack start, Dev server per port, Health check, Default port and other ports, Sign-in, Test data, Where data-testids exist, Read-only DB command, Where evidence goes, Video settings, Single-test command \(JSON report\), Cleanup; features\/ has no feature files; features\/README\.md links to files that don't exist: example-feature\.md$/m,
    );
    assert.match(r.out, /fix: fill it in \(the \/kit-verify-guide skill writes the guide from the repo and proves it with a real run\)/);
  });

  test("the same placeholder rule as the project file: template text only, TODO, TBD or a spaced placeholder is unfilled", () => {
    const dir = setUp({ commit: false });
    let text = fs.readFileSync(guideFile(dir), "utf8");
    text = text.replace("### Local stack start\n\nnone\n", "### Local stack start\n\n"); // only the template's explanation left
    text = text.replace("### Test data\n\nnone", "### Test data\n\nTODO");
    text = text.replace("### Video settings\n\nnone", "### Video settings\n\nTBD");
    text = text.replace("### Sign-in\n\nnone", "### Sign-in\n\n`<the env var names>`");
    text = text.replace("### Dev server per port\n\nnone", "### Dev server per port\n\n`npm --prefix <worktree> run dev -- --port <port>`"); // parameters are fine
    text = text.replace(/### Read-only DB command\n[\s\S]*?(?=\n## )/, "");
    fs.writeFileSync(guideFile(dir), text);
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /not filled in: Local stack start, Sign-in, Test data, Video settings; headings missing: Read-only DB command$/m);
  });

  test("a health check that names no command or URL warns", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace(HEALTH, "open the home page and look"));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /the Health check section names no URL or command to run/);
  });

  // The health check names a command whose first word is a known runner, or a
  // URL, in backticks, a fence or a line starting with a runner; its only
  // <...> are known parameters (<port>, <worktree>, ...).
  for (const [what, health, expected] of [
    ["a URL in backticks", "`http://localhost:<port>/health` answers ok", "PASS"],
    ["a prose line starting with a runner", "curl -fsS http://localhost:<port>/health prints ok", "PASS"],
    ["a fenced command", "Run:\n\n```\nnpm run health -- --port <port>\n```\n\nIt prints ok.", "PASS"],
    ["a fenced command whose body looks like a heading", "```\n## not a heading\ncurl -fsS localhost:<port>/health\n```", "PASS"],
    ["a PowerShell command", "`Invoke-WebRequest -UseBasicParsing localhost:<port>/health`", "PASS"],
    ["make", "`make health`", "PASS"],
    ["a ./ script", "`./scripts/health.sh <port>`", "PASS"],
    ["bash", "`bash scripts/health.sh`", "PASS"],
    ["httpie", "`http :<port>/health`", "PASS"],
    ["a bare URL in prose", "GET http://localhost:3000/health answers ok", "WARN"],
    ["any backticked word", "There is no health check for `sample-app`.", "WARN"],
    ["a runner with only a placeholder", "Run `npm <script>`.", "WARN"],
    ["a URL with only a placeholder", "`curl <url>`", "WARN"],
    ["curl with a flag and an unknown placeholder", "`curl -fsS <health-url>`", "WARN"],
    ["npm run with an unknown placeholder", "`npm run <script>`", "WARN"],
    ["docker with a subcommand and unknown placeholders", "`docker compose exec <service> <check>`", "WARN"],
    ["a placeholder in a fenced command", "```\ncurl -fsS http://localhost:<port>/<health-route>\n```", "WARN"],
    // Plain English that happens to start with a runner's name.
    ["prose: Make sure ...", "Make sure the home page loads.", "WARN"],
    ["prose: Docker must be running", "Docker must be running before you start.", "WARN"],
    ["prose: - Bash into the container", "- Bash into the container and look.", "WARN"],
    ["prose: Node serves the page", "Node serves the page on the dev port.", "WARN"],
    ["prose: HTTP is up when", "HTTP is up when the page answers.", "WARN"],
    ["a lone `npm`", "Run `npm`.", "WARN"],
    ["a runner in the wrong case", "`Curl -fsS http://localhost:<port>/health`", "WARN"],
    ["a bare ./script", "`./scripts/health.sh`", "PASS"],
    ["a prose Invoke-WebRequest with a URL", "Invoke-WebRequest http://localhost:<port>/health returns 200", "PASS"],
  ])
    test(`health check: ${what} ${expected === "PASS" ? "counts" : "doesn't count"}`, () => {
      const dir = setUp({ commit: false });
      fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace(HEALTH, health));
      commitAll(dir);
      const r = doctor(dir);
      only(r, expected === "PASS" ? {} : { "Verification guide": "WARN" });
    });

  test("one-word placeholders like <command> or <url> are unfilled in the guide; parameters like <port> aren't", () => {
    const dir = setUp({ commit: false });
    let text = fs.readFileSync(guideFile(dir), "utf8");
    text = text.replace("### Local stack start\n\nnone", "### Local stack start\n\n`<command>`");
    text = text.replace("### Test data\n\nnone", "### Test data\n\nSee <url>.");
    text = text.replace("### Dev server per port\n\nnone", "### Dev server per port\n\n`node src/server.mjs --port <port>` in <worktree>");
    fs.writeFileSync(guideFile(dir), text);
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /not filled in: Local stack start, Test data$/m);
  });

  test("a heading inside a code fence doesn't split a section", () => {
    const dir = setUp({ commit: false });
    const text = fs.readFileSync(guideFile(dir), "utf8").replace("## Cleanup\n", "## Cleanup\n\n```\n## Features\n```\n");
    fs.writeFileSync(guideFile(dir), text);
    commitAll(dir);
    only(doctor(dir), {});
  });

  // A fence closes only on a run of the same character at least as long; a
  // line with text after the backticks isn't a fence.
  for (const [what, block] of [
    ["a ```` fence holding a ``` line", "````md\n```\n## Test data\n````\n"],
    ["a ~~~ fence holding a ``` line", "~~~\n```\n## Test data\n~~~\n"],
  ])
    test(`code fences: ${what} keeps the heading inside it`, () => {
      const dir = setUp({ commit: false });
      fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace("## Cleanup\n", `## Cleanup\n\n${block}`));
      commitAll(dir);
      only(doctor(dir), {});
    });
  test("code fences: a longer run closes a shorter fence, so the headings after it count", () => {
    const dir = setUp({ commit: false });
    // Were ````` not a close for ```, every heading after it would vanish into the fence.
    fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace("### Local stack start\n\nnone", "### Local stack start\n\nnone\n\n```\n## inside\n`````"));
    commitAll(dir);
    only(doctor(dir), {});
  });
  test("code fences: a different character doesn't close it", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace("### Local stack start\n\nnone", "### Local stack start\n\nnone\n\n```\n~~~\n## Health check\n```"));
    commitAll(dir);
    only(doctor(dir), {});
  });
  test("code fences: a line like ```a``` isn't a fence, so the heading after it counts", () => {
    const dir = setUp({ commit: false });
    // Were ```a``` read as an opening fence, "### Test data" would vanish into it.
    const text = fs.readFileSync(guideFile(dir), "utf8").replace("### Test data\n\nnone", "### Where data-testids exist\n\n```a``` none\n\n### Test data\n\nnone");
    fs.writeFileSync(guideFile(dir), text.replace(/### Where data-testids exist\n\nnone\n/, ""));
    commitAll(dir);
    only(doctor(dir), {});
  });

  test("a guide heading that appears twice warns, and every copy of the health check must name a command", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(guideFile(dir), "\n## Health check\n\nOpen the home page.\n");
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /headings more than once: Health check \(keep each fact in one place\); the Health check section names no URL or command to run/);
  });

  test("an untouched copy of the feature template warns", () => {
    const dir = setUp({ commit: false });
    fs.copyFileSync(guideFile(dir, "features/_template.md"), guideFile(dir, "features/greeting.md"));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /features\/greeting\.md isn't filled in \(still has the template's text\)/);
  });

  test("a feature file with a placeholder, or a missing heading, warns", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir, "features/greeting.md"), GREETING.replace("- None.", "- <fill in>").replace("## Gotchas", "## Traps"));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /features\/greeting\.md isn't filled in \(no Gotchas heading; has a placeholder\)/);
  });

  test("a feature file the index doesn't list warns", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir, "features/farewell.md"), GREETING.replace("# Greeting", "# Farewell"));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /features\/README\.md doesn't list farewell\.md/);
  });

  test("an index that links no feature files warns", () => {
    const dir = setUp({ commit: false });
    const f = guideFile(dir, "features/README.md");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^- \[Greeting\].*$/m, "- Greeting: the greeting."));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /features\/README\.md links to no feature files; features\/README\.md doesn't list greeting\.md/);
  });

  test("index links with an #anchor, a title or angle brackets count", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir, "features/farewell.md"), GREETING.replace("# Greeting", "# Farewell"));
    fs.writeFileSync(guideFile(dir, "features/leaving.md"), GREETING.replace("# Greeting", "# Leaving"));
    fs.appendFileSync(guideFile(dir, "features/README.md"), '- [Farewell](./farewell.md#driving-it "Farewell") and [Leaving](<leaving.md>).\n');
    commitAll(dir);
    only(doctor(dir), {});
  });

  test("a guide whose frontmatter isn't named verify-app warns: Claude Code wouldn't load it", () => {
    const dir = setUp({ commit: false });
    fs.writeFileSync(guideFile(dir), fs.readFileSync(guideFile(dir), "utf8").replace("name: verify-app", "name: verify"));
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /frontmatter doesn't say name: verify-app/);
  });

  test("a feature index linking to a file that doesn't exist warns", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(guideFile(dir, "features/README.md"), "- [Sign up](./sign-up.md): new accounts.\n");
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Verification guide": "WARN" });
    assert.match(r.out, /features\/README\.md links to files that don't exist: sign-up\.md/);
  });

  test("a missing guide fails", () => {
    const dir = setUp();
    fs.rmSync(file(dir, GUIDE), { recursive: true });
    const r = doctor(dir);
    only(r, { "Verification guide": "FAIL", "Verification guide on base branch": "WARN" });
    assert.match(r.out, /\.claude\/skills\/verify-app\/SKILL\.md is missing[\s\S]*fix: run orchestrator-kit-init --guide-only, then \/kit-verify-guide/);
  });

  test("a guide not committed to the base branch fails, saying to commit it", () => {
    const dir = setUp({ commit: false });
    git(dir, "add", "-A", "--", ".", ":!.claude/skills");
    git(dir, "commit", "-q", "-m", "kit setup without the guide");
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "FAIL" });
    assert.match(r.out, /main doesn't have \.claude\/skills\/verify-app\/SKILL\.md/);
    assert.match(r.out, /fix: commit \.claude\/skills\/verify-app\/ to main and push it; ticket worktrees are made from origin\/main/);
  });

  test("guide changes the base branch doesn't have yet warn, naming the files", () => {
    const dir = setUp();
    fs.appendFileSync(guideFile(dir), "\nA new note.\n");
    fs.copyFileSync(guideFile(dir, "features/greeting.md"), guideFile(dir, "features/farewell.md"));
    fs.appendFileSync(guideFile(dir, "features/README.md"), "- [Farewell](./farewell.md): leaving.\n");
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "WARN" });
    assert.match(
      r.out,
      /main has the guide, but not this checkout's version of \.claude\/skills\/verify-app\/features\/farewell\.md \(not on main\), \.claude\/skills\/verify-app\/features\/README\.md \(changed\), \.claude\/skills\/verify-app\/SKILL\.md \(changed\)/,
    );
  });

  test("a gitignored guide that was force-added still shows a file the base lacks", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(file(dir, ".gitignore"), ".claude/skills/\n");
    git(dir, "add", "-A");
    git(dir, "add", "-f", GUIDE);
    git(dir, "commit", "-q", "-m", "kit setup, guide force-added");
    // A new, ignored helper script: git status and git diff don't show it.
    fs.mkdirSync(guideFile(dir, "scripts"));
    fs.writeFileSync(guideFile(dir, "scripts/start.mjs"), "console.log('start');\n");
    assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout, "");
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "WARN" });
    assert.match(r.out, /not this checkout's version of \.claude\/skills\/verify-app\/scripts\/start\.mjs \(not on main\)$/m);
  });

  test("an ignored feature file the index links still counts when the base lacks it (R4)", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(file(dir, ".gitignore"), `${GUIDE}/features/login.md\n`);
    fs.writeFileSync(guideFile(dir, "features/login.md"), GREETING.replace("# Greeting", "# Login"));
    fs.appendFileSync(guideFile(dir, "features/README.md"), "- [Login](./login.md): signing in.\n");
    commitAll(dir); // login.md is ignored, so main has the index link but not the file
    assert.throws(() => git(dir, "cat-file", "-e", `main:${GUIDE}/features/login.md`));
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "WARN" });
    assert.match(r.out, /not this checkout's version of \.claude\/skills\/verify-app\/features\/login\.md \(not on main\)$/m);
  });

  test("an ignored helper that was force-added (staged) counts when the base lacks it (R5)", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(file(dir, ".gitignore"), "*.local.mjs\n");
    fs.mkdirSync(guideFile(dir, "scripts"));
    fs.writeFileSync(guideFile(dir, "scripts/health.local.mjs"), "console.log('ok');\n");
    commitAll(dir); // ignored: not committed
    git(dir, "add", "-f", `${GUIDE}/scripts/health.local.mjs`);
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "WARN" });
    assert.match(r.out, /not this checkout's version of \.claude\/skills\/verify-app\/scripts\/health\.local\.mjs \(not on main\)$/m);
  });

  test("a file git ignores in the guide (an editor backup) doesn't count, unless the base tracks it", () => {
    const dir = setUp({ commit: false });
    fs.appendFileSync(file(dir, ".gitignore"), "*.bak\n");
    commitAll(dir);
    fs.writeFileSync(guideFile(dir, "SKILL.md.bak"), "old\n");
    only(doctor(dir), {});
  });

  test("CRLF in the checkout under core.autocrlf=true matches an LF base, as git status says", () => {
    const dir = setUp();
    git(dir, "config", "core.autocrlf", "true");
    const f = guideFile(dir);
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/\r?\n/g, "\r\n"));
    // git sees no change in content (git status agrees once the index's stat data is refreshed).
    assert.equal(git(dir, "-c", "core.autocrlf=true", "diff", "--stat"), "");
    git(dir, "-c", "core.autocrlf=true", "add", "--renormalize", ".");
    assert.equal(git(dir, "-c", "core.autocrlf=true", "status", "--porcelain"), "");
    // Compared without line-ending filters, the CRLF file would differ from the base's LF blob.
    assert.notEqual(git(dir, "hash-object", "--no-filters", "--", `${GUIDE}/SKILL.md`), git(dir, "rev-parse", `main:${GUIDE}/SKILL.md`));
    only(doctor(dir), {});
  });

  test("a guide file deleted here but still on the base warns", () => {
    const dir = setUp();
    fs.rmSync(guideFile(dir, "features/_template.md"));
    const r = doctor(dir);
    only(r, { "Verification guide on base branch": "WARN" });
    assert.match(r.out, /features\/_template\.md \(deleted here\)/);
  });

  test("a project file that still holds the verification facts warns, saying to move them to the guide", () => {
    const dir = setUp({ commit: false });
    const f = file(dir, ".claude/orchestrator-kit/project.md");
    fs.appendFileSync(f, "\n## Verification facts (moving to the verification guide)\n\n### Default port and other ports\n\n3000\n\n### Single-test command\n\n`npm test`\n");
    commitAll(dir);
    const r = doctor(dir);
    only(r, { "Project file": "WARN" });
    assert.match(r.out, /^WARN {2}Project file: still holds verification facts, which live in the verification guide now: Default port and other ports, Single-test command$/m);
    assert.match(r.out, /fix: move each to its heading in \.claude\/skills\/verify-app\/SKILL\.md, then delete them from the project file/);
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
    only(r, { "Verify on base branch": "FAIL", "Verification guide on base branch": "FAIL", "Acceptance library on base branch": "FAIL" });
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

  test("a TypeScript loader in NODE_OPTIONS isn't given to its Playwright check, and the rest is", () => {
    const dir = setUp();
    fs.mkdirSync(path.join(dir, "node_modules", "tsx"));
    fs.writeFileSync(path.join(dir, "node_modules", "tsx", "index.js"), "");
    fs.appendFileSync(path.join(dir, "node_modules", "playwright-core", "index.js"), 'fs.writeFileSync(process.env.SEEN, process.env.NODE_OPTIONS);\n');
    const seen = path.join(tmp, "seen-options.txt");
    const { out } = doctor(dir, ["--skip-verify"], { SEEN: seen, NODE_OPTIONS: "--require tsx --max-old-space-size=3000" });
    assert.match(out, /^PASS {2}Playwright: /m);
    assert.equal(fs.readFileSync(seen, "utf8"), "--max-old-space-size=3000");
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

  test('"acceptance": false with no library: nothing to check, so they all pass', () => {
    const dir = setUp({ playwright: false, acceptance: false });
    assert.ok(!fs.existsSync(file(dir, "acceptance")));
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { Verify: "WARN" });
    for (const label of ["Acceptance library", "playwright-cli", "Playwright", "Acceptance library on base branch"])
      assert.match(r.out, new RegExp(`^PASS  ${label}: not used \\("acceptance": false\\)$`, "m"));
  });

  test('"acceptance": false with a library there warns: PRs would open without running it', () => {
    const dir = setUp();
    editConfig(dir, (c) => ({ ...c, acceptance: false }));
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library": "WARN", Verify: "WARN" });
    assert.match(r.out, /the config says this repo has none \("acceptance": false\), but acceptance\/ holds one, and PRs open without running it[\s\S]*fix: set "acceptance": true/);
  });

  test("playwright-cli: named with its version when it's on PATH; without it, a warning with the install step", (t) => {
    const dir = setUp();
    assert.match(doctor(dir, ["--skip-verify"]).out, /^PASS {2}playwright-cli: 0\.1\.99 on PATH$/m);
    const without = process.env.PATH.split(path.delimiter).filter((d) => d && !["playwright-cli", "playwright-cli.cmd"].some((f) => fs.existsSync(path.join(d, f))));
    if (!without.some((d) => ["git", "git.exe"].some((f) => fs.existsSync(path.join(d, f))))) return t.skip("git and playwright-cli share a folder here");
    const r = doctor(dir, ["--skip-verify"], { PATH: without.join(path.delimiter) });
    assert.match(r.out, /^WARN {2}playwright-cli: not on PATH, .*\n {6}fix: npm install -g @playwright\/cli@latest$/m);
  });

  test("a helper from before the limit on running cases warns, and says what to copy from", () => {
    const dir = setUp();
    fs.writeFileSync(file(dir, "acceptance/_kit/ac.ts"), 'import { test as base, expect } from "@playwright/test";\nexport { expect };\nexport const test = base;\n');
    const r = doctor(dir, ["--skip-verify"]);
    only(r, { "Acceptance library": "WARN", Verify: "WARN" });
    assert.match(r.out, /acceptance\/_kit\/ac\.ts is from before the limit on running acceptance cases, so its cases don't count towards it/);
    const from = /fix: bring it up to date from (.*?ac\.ts),/.exec(r.out)[1];
    fs.copyFileSync(from, file(dir, "acceptance/_kit/ac.ts"));
    only(doctor(dir, ["--skip-verify"]), { Verify: "WARN" });
  });

  test("a config from before the library, with only part of it there, warns", () => {
    const dir = setUp();
    editConfig(dir, (c) => ({ ...c, acceptance: undefined }));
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

  test("command guard: one that allows fails all its checks", () =>
    only(doctor(setUp(), ["--hooks-dir", stubHooks({ "command-guard.mjs": ALLOW })]), {
      "Command guard script (push)": "FAIL",
      "Command guard script (squash)": "FAIL",
      "Command guard script (PR gate)": "FAIL",
    }));

  test("PR gate: a ticketPattern no made-up key matches is a warning", () => {
    const dir = setUp();
    const file = path.join(dir, ".claude", "orchestrator-kit.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ticketPattern: "^evo-\\d{4}$" }));
    only(doctor(dir), { "Command guard script (PR gate)": "WARN" });
  });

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
