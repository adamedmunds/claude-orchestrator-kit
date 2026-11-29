// node --test tests/
// scripts/kit-init.mjs (orchestrator-kit-init): repo setup, on copies of the
// sample-app fixture in temp git repos.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { DEFAULTS, loadConfig } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { ForbiddenWrite, renderVerify, verifySteps, writeFile } from "../plugins/orchestrator-kit/scripts/kit-init.mjs";
import { changes, fixtureRepo, plugin, runScript, snapshot, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-init-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const repo = () => fixtureRepo(path.join(tmp, `r${n++}`));
const init = (dir, ...args) => runScript("kit-init.mjs", args, dir);
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
const exclude = (dir) => fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8");
const json = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
const status = (dir) =>
  spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .sort();
const SUPERPOWERS = "superpowers@claude-plugins-official";

describe("kit-init: just-me", () => {
  const dir = repo();
  const before = snapshot(dir);
  const excludeBefore = exclude(dir);
  const r = init(dir);

  test("succeeds and says what it wrote", () => {
    ok(r);
    assert.match(r.stdout, /setup \(just for me\)/);
    assert.match(r.stdout, /^ {2}wrote +\.claude\/orchestrator-kit\.json$/m);
    assert.match(r.stdout, /Left for you:/);
    for (const step of [/Fill in \.claude\/orchestrator-kit\/project\.md/, /Test account/, /Linter: ignore \.claude\/worktrees\/\*\*/, /\.dockerignore/])
      assert.match(r.stdout, step);
  });
  test("writes exactly the config, project file, local settings and verify script, and adds npm scripts", () => {
    assert.deepEqual(changes(before, snapshot(dir)), {
      added: [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.local.json", "scripts/verify.mjs"],
      removed: [],
      changed: ["package.json"],
    });
  });
  test("the files come from the templates", () => {
    const tpl = (f) => fs.readFileSync(path.join(plugin, "templates", f), "utf8");
    assert.equal(fs.readFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), "utf8"), tpl("orchestrator-kit.json"));
    assert.equal(fs.readFileSync(path.join(dir, ".claude", "orchestrator-kit", "project.md"), "utf8"), tpl("project.md"));
    assert.deepEqual(loadConfig(dir), { ...DEFAULTS, ...JSON.parse(tpl("orchestrator-kit.json")) });
  });
  test("verify.mjs runs the repo's own test script", () => {
    const verify = fs.readFileSync(path.join(dir, "scripts", "verify.mjs"), "utf8");
    assert.match(verify, /^const steps = \[\n {2}\{ name: "unit tests", cmd: "npm test", limit: 240 \},\n\];$/m);
    const pkg = json(dir, "package.json");
    assert.equal(pkg.scripts.verify, "node scripts/verify.mjs");
    assert.equal(pkg.scripts["verify:full"], "node scripts/verify.mjs --full");
    assert.equal(pkg.scripts.wt, undefined);
    assert.equal(pkg.scripts.test, 'node --test "test/*.test.mjs"');
  });
  test("the local-only files go in .git/info/exclude; .gitignore is byte-identical", () => {
    assert.ok(exclude(dir).startsWith(excludeBefore));
    const added = exclude(dir).slice(excludeBefore.length).split("\n").filter((l) => l && !l.startsWith("#"));
    assert.deepEqual(added, ["/.claude/orchestrator-kit.json", "/.claude/orchestrator-kit/", "/.claude/settings.local.json", "/docs/agents/", "/.claude/worktrees/"]);
    assert.ok(before[".gitignore"].equals(fs.readFileSync(path.join(dir, ".gitignore"))));
  });
  test("git sees only what's meant to be committed", () =>
    assert.deepEqual(status(dir), ["?? .gitignore", "?? CLAUDE.md", "?? README.md", "?? package.json", "?? scripts/verify.mjs", "?? src/greet.mjs", "?? test/greet.test.mjs"]));
  test("conflicting plugins are off in settings.local.json", () =>
    assert.deepEqual(json(dir, ".claude/settings.local.json"), { enabledPlugins: { [SUPERPOWERS]: false } }));
  test("CLAUDE.md is byte-identical", () => assert.ok(before["CLAUDE.md"].equals(fs.readFileSync(path.join(dir, "CLAUDE.md")))));

  test("running it again changes nothing and reports every item skipped", () => {
    const once = snapshot(dir);
    const excludeOnce = exclude(dir);
    const again = init(dir);
    ok(again);
    const lines = again.stdout.split("\n").filter((l) => /^ {2}\S/.test(l) && !/^ {2}\d+\./.test(l));
    assert.equal(lines.length, 6, again.stdout);
    for (const l of lines) assert.match(l, /^ {2}skipped /);
    assert.doesNotMatch(again.stdout, /^ {2}(wrote|updated|overwrote)/m);
    assert.deepEqual(changes(once, snapshot(dir)), { added: [], removed: [], changed: [] });
    assert.equal(exclude(dir), excludeOnce);
  });
});

describe("kit-init: whole-repo", () => {
  const dir = repo();
  const before = snapshot(dir);
  const excludeBefore = exclude(dir);
  const r = init(dir, "--mode", "whole-repo");

  test("succeeds", () => {
    ok(r);
    assert.match(r.stdout, /setup \(whole repo\)/);
  });
  test("writes exactly the config, project file, shared settings and verify script, and updates package.json and .gitignore", () =>
    assert.deepEqual(changes(before, snapshot(dir)), {
      added: [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.json", "scripts/verify.mjs"],
      removed: [],
      changed: [".gitignore", "package.json"],
    }));
  test(".gitignore gets the notes and worktrees folders; .git/info/exclude is untouched", () => {
    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    assert.ok(gi.startsWith(before[".gitignore"].toString()));
    assert.deepEqual(gi.slice(before[".gitignore"].length).split("\n").filter((l) => l && !l.startsWith("#")), ["/docs/agents/", "/.claude/worktrees/"]);
    assert.equal(exclude(dir), excludeBefore);
  });
  test("git sees the config and project file as files to commit", () => {
    const s = status(dir);
    for (const f of [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.json"]) assert.ok(s.includes(`?? ${f}`), s.join("\n"));
  });
  test("conflicting plugins are off in settings.json, and there's no settings.local.json", () => {
    assert.deepEqual(json(dir, ".claude/settings.json"), { enabledPlugins: { [SUPERPOWERS]: false } });
    assert.equal(fs.existsSync(path.join(dir, ".claude", "settings.local.json")), false);
  });
  test("CLAUDE.md is byte-identical", () => assert.ok(before["CLAUDE.md"].equals(fs.readFileSync(path.join(dir, "CLAUDE.md")))));
});

describe("kit-init: safety", () => {
  for (const mode of ["just-me", "whole-repo"])
    test(`${mode} --force: CLAUDE.md and CLAUDE.local.md stay byte-identical`, () => {
      const dir = repo();
      fs.writeFileSync(path.join(dir, "CLAUDE.local.md"), "# mine\n");
      fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude", "CLAUDE.md"), "# nested\n");
      const before = snapshot(dir);
      ok(init(dir, "--mode", mode));
      ok(init(dir, "--mode", mode, "--force"));
      const after = snapshot(dir);
      for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) assert.ok(before[f].equals(after[f]), f);
    });

  test("--force replaces the files it wrote; without it they're kept", () => {
    const dir = repo();
    ok(init(dir));
    const project = path.join(dir, ".claude", "orchestrator-kit", "project.md");
    fs.writeFileSync(project, "filled in\n");
    ok(init(dir));
    assert.equal(fs.readFileSync(project, "utf8"), "filled in\n");
    const r = init(dir, "--force");
    ok(r);
    assert.match(r.stdout, /^ {2}overwrote +\.claude\/orchestrator-kit\/project\.md/m);
    assert.notEqual(fs.readFileSync(project, "utf8"), "filled in\n");
  });

  test("an existing settings.local.json is merged, keeping its keys", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    const mine = { permissions: { allow: ["Bash(ls)"] }, enabledPlugins: { "other@market": true, [SUPERPOWERS]: true } };
    fs.writeFileSync(path.join(dir, ".claude", "settings.local.json"), JSON.stringify(mine, null, 2));
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /switched off superpowers@claude-plugins-official \(superpowers@claude-plugins-official was true\)/);
    assert.deepEqual(json(dir, ".claude/settings.local.json"), {
      permissions: { allow: ["Bash(ls)"] },
      enabledPlugins: { "other@market": true, [SUPERPOWERS]: false },
    });
  });

  test("a settings file that isn't valid JSON stops it before anything is written", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    fs.writeFileSync(path.join(dir, ".claude", "settings.local.json"), "{ nope");
    const before = snapshot(dir);
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nothing was written[\s\S]*settings\.local\.json isn't valid JSON/);
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  });

  test("an existing kit config that can't be used stops it; --force replaces it", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), '{ "notesDir": 5 }');
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /`notesDir` must be/);
    ok(init(dir, "--force"));
    assert.doesNotThrow(() => loadConfig(dir));
  });

  test("the notes folder from an existing config is the one ignored", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), '{ "notesDir": "./notes" }');
    ok(init(dir));
    assert.match(exclude(dir), /^\/notes\/$/m);
    assert.doesNotMatch(exclude(dir), /docs\/agents/);
  });

  test("lines already ignored aren't added again", () => {
    const dir = repo();
    fs.appendFileSync(path.join(dir, ".gitignore"), ".claude/\n");
    const r = init(dir, "--mode", "whole-repo");
    ok(r);
    assert.match(r.stdout, /^ {2}updated +\.gitignore \(ignores \/docs\/agents\/\)$/m);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), /worktrees/);
    assert.match(init(dir, "--mode", "whole-repo").stdout, /^ {2}skipped +\.gitignore \(already ignores/m);
  });

  test("--dry-run writes nothing", () => {
    for (const mode of ["just-me", "whole-repo"]) {
      const dir = repo();
      const before = snapshot(dir);
      const excludeBefore = exclude(dir);
      const r = init(dir, "--mode", mode, "--dry-run");
      ok(r);
      assert.match(r.stdout, /dry run, nothing written/);
      assert.match(r.stdout, /^ {2}would write +\.claude\/orchestrator-kit\.json$/m);
      assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
      assert.equal(exclude(dir), excludeBefore);
    }
  });

  test("works from a subfolder, setting up the repo root", () => {
    const dir = repo();
    ok(init(path.join(dir, "src")));
    assert.ok(fs.existsSync(path.join(dir, ".claude", "orchestrator-kit.json")));
    assert.equal(fs.existsSync(path.join(dir, "src", ".claude")), false);
  });

  test("outside a git repo it refuses and writes nothing", () => {
    const dir = path.join(tmp, `plain-${n++}`);
    fs.mkdirSync(dir);
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Not inside a git repo/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("a bad --mode is refused", () => {
    const r = init(repo(), "--mode", "everyone");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--mode must be just-me or whole-repo/);
  });

  test("writeFile refuses CLAUDE.md and CLAUDE.local.md, in any folder and any case", () => {
    const dir = path.join(tmp, `w${n++}`);
    for (const f of ["CLAUDE.md", "claude.md", "CLAUDE.local.md", path.join("sub", "Claude.Local.md")])
      assert.throws(() => writeFile(path.join(dir, f), "x"), ForbiddenWrite);
    assert.equal(fs.existsSync(dir), false);
    writeFile(path.join(dir, "CLAUDE.md.bak"), "x"); // a different file is fine
  });

  test("writeFile refuses a link to CLAUDE.md", (t) => {
    const dir = path.join(tmp, `l${n++}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "keep\n");
    try {
      fs.symlinkSync(path.join(dir, "CLAUDE.md"), path.join(dir, "notes.md"), "file");
    } catch {
      return t.skip("can't make symlinks here");
    }
    assert.throws(() => writeFile(path.join(dir, "notes.md"), "x"), ForbiddenWrite);
    assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), "keep\n");
  });
});

describe("kit-init: verify steps", () => {
  test("come from the npm scripts, with types only when TypeScript is there", () => {
    const dir = path.join(tmp, `v${n++}`);
    fs.mkdirSync(dir);
    const pkg = { scripts: { test: "vitest run", lint: "eslint .", build: "next build" }, devDependencies: { typescript: "5" } };
    assert.deepEqual(verifySteps(dir, pkg).map((s) => s.cmd), ["npm test", "npm run lint", "npm run build"]);
    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
    assert.deepEqual(verifySteps(dir, pkg).map((s) => s.cmd), ["npm test", "npx tsc --noEmit", "npm run lint", "npm run build"]);
    assert.deepEqual(verifySteps(dir, { scripts: { typecheck: "tsc -b" } }).map((s) => s.cmd), ["npm run typecheck"]);
    assert.deepEqual(verifySteps(dir, { scripts: { test: 'echo "Error: no test specified" && exit 1' } }), []);
  });
  test("replace the template's steps; none found keeps the template", () => {
    const tpl = fs.readFileSync(path.join(plugin, "templates", "verify.mjs"), "utf8");
    assert.equal(renderVerify(tpl, []), tpl);
    const out = renderVerify(tpl, [{ name: "build", cmd: "npm run build", limit: 600, full: true }]);
    assert.match(out, /^const steps = \[\n {2}\{ name: "build", cmd: "npm run build", limit: 600, full: true \},\n\];$/m);
    assert.doesNotMatch(out, /npx tsc/);
  });
  test("a repo without package.json keeps the example steps and is told to set verifyCommand", () => {
    const dir = repo();
    fs.rmSync(path.join(dir, "package.json"));
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /No package\.json: set verifyCommand/);
    assert.equal(
      fs.readFileSync(path.join(dir, "scripts", "verify.mjs"), "utf8"),
      fs.readFileSync(path.join(plugin, "templates", "verify.mjs"), "utf8"),
    );
  });
});
