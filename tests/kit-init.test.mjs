// node --test tests/
// scripts/kit-init.mjs (orchestrator-kit-init): repo setup, on copies of the
// sample-app fixture in temp git repos.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { check } from "../plugins/orchestrator-kit/hooks/command-rules.mjs";
import { DEFAULTS, loadConfig } from "../plugins/orchestrator-kit/hooks/config.mjs";
import {
  addScripts,
  skipReason,
  ForbiddenWrite,
  renderVerify,
  verifySteps,
  watchMode,
  writeFile,
} from "../plugins/orchestrator-kit/scripts/kit-init.mjs";
import { BOM, io, LinkError, readJsonFile, WriteError } from "../plugins/orchestrator-kit/scripts/kit-lib.mjs";
import { changes, commitAll, fixtureRepo, git, plugin, runScript, snapshot, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-init-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const repo = (opts) => fixtureRepo(path.join(tmp, `r${n++}`), opts);
const init = (dir, ...args) => runScript("kit-init.mjs", args, dir);
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const exclude = (dir) => read(dir, ".git/info/exclude");
const json = (dir, rel) => JSON.parse(read(dir, rel).replace(BOM, ""));
const status = (dir) =>
  spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .sort();
const SUPERPOWERS = "superpowers@claude-plugins-official";
// What kit-init adds for the acceptance library.
const ACC = ["acceptance/.gitignore", "acceptance/_kit/ac.ts", "acceptance/playwright.config.ts"];
const ACC_SCRIPT = '"acceptance": "playwright test --config acceptance/playwright.config.ts"';
const tpl = (f) => fs.readFileSync(path.join(plugin, "templates", f), "utf8");
// The verification guide template's files, as kit-init writes them.
const GUIDE = ".claude/skills/verify-app";
const GUIDE_FILES = [`${GUIDE}/SKILL.md`, `${GUIDE}/features/README.md`, `${GUIDE}/features/_template.md`];
const setPkg = (dir, text) => fs.writeFileSync(path.join(dir, "package.json"), text);
// The lines of `after` that aren't in `before`, when `after` is `before` with
// lines only inserted (asserts that).
function inserted(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const added = [];
  let i = 0;
  for (const line of b) {
    if (i < a.length && line === a[i]) i++;
    else added.push(line);
  }
  assert.equal(i, a.length, `lines were changed or removed, not only added:\n${after}`);
  return added;
}

describe("kit-init: just-me", () => {
  const dir = repo();
  const before = snapshot(dir);
  const excludeBefore = exclude(dir);
  const r = init(dir);

  test("succeeds and says what it wrote and what's left", () => {
    ok(r);
    assert.match(r.stdout, /setup \(just for me\)/);
    assert.match(r.stdout, /^ {2}wrote +\.claude\/orchestrator-kit\.json \(protectedBranches: main/m);
    for (const step of [
      /Fill in \.claude\/orchestrator-kit\/project\.md/,
      /Commit scripts\/verify\.mjs and package\.json to main .*ticket worktrees are made from origin\/main/,
      /Test account/,
      /Linter: ignore \.claude\/worktrees\/\*\*/,
      /\.dockerignore/,
    ])
      assert.match(r.stdout, step);
  });
  test("writes exactly the config, project file, local settings and verify script, and adds npm scripts", () => {
    assert.deepEqual(changes(before, snapshot(dir)), {
      added: [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.local.json", ...GUIDE_FILES, ...ACC, "scripts/verify.mjs"].sort(),
      removed: [],
      changed: ["package.json"],
    });
  });
  test("the files come from the templates", () => {
    assert.equal(read(dir, ".claude/orchestrator-kit.json"), tpl("orchestrator-kit.json"));
    assert.equal(read(dir, ".claude/orchestrator-kit/project.md"), tpl("project.md"));
    assert.deepEqual(loadConfig(dir), { ...DEFAULTS, ...JSON.parse(tpl("orchestrator-kit.json")) });
  });
  test("verify.mjs runs the repo's own test script; package.json only gains three lines", () => {
    assert.match(read(dir, "scripts/verify.mjs"), /^const steps = \[\n {2}\{ name: "unit tests", cmd: "npm test", limit: 240 \},\n\];$/m);
    const testLine = '    "test": "node --test \\"test/*.test.mjs\\""';
    assert.equal(
      read(dir, "package.json"),
      before["package.json"]
        .toString()
        .replace(testLine, `${testLine},\n    "verify": "node scripts/verify.mjs",\n    "verify:full": "node scripts/verify.mjs --full",\n    ${ACC_SCRIPT}`),
    );
    assert.equal(json(dir, "package.json").scripts.wt, undefined);
  });
  test("the local-only files go in .git/info/exclude; .gitignore is byte-identical", () => {
    assert.ok(exclude(dir).startsWith(excludeBefore));
    const added = exclude(dir).slice(excludeBefore.length).split("\n").filter((l) => l && !l.startsWith("#"));
    assert.deepEqual(added, ["/.claude/orchestrator-kit.json", "/.claude/orchestrator-kit/", "/.claude/settings.local.json", "/docs/agents/", "/.claude/worktrees/", "/.playwright-cli/", "/.playwright-mcp/"]);
    assert.ok(before[".gitignore"].equals(fs.readFileSync(path.join(dir, ".gitignore"))));
  });
  test("git sees only what's meant to be committed: verify, package.json, the verification guide and the acceptance library", () =>
    assert.deepEqual(status(dir), [" M package.json", ...[...GUIDE_FILES, ...ACC].map((f) => `?? ${f}`), "?? scripts/verify.mjs"].sort()));
  test("conflicting plugins are off in settings.local.json", () =>
    assert.deepEqual(json(dir, ".claude/settings.local.json"), { enabledPlugins: { [SUPERPOWERS]: false } }));
  test("tracked, unchanged files git can restore get no .bak", () =>
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".bak-")), []));
  test("CLAUDE.md is byte-identical", () => assert.ok(before["CLAUDE.md"].equals(fs.readFileSync(path.join(dir, "CLAUDE.md")))));

  test("running it again changes nothing and reports every item skipped", () => {
    const once = snapshot(dir);
    const excludeOnce = exclude(dir);
    const again = init(dir);
    ok(again);
    const lines = again.stdout.split("\n").filter((l) => /^ {2}[a-z]/.test(l));
    assert.equal(lines.length, 8, again.stdout);
    for (const l of lines) assert.match(l, /^ {2}skipped /);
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
    assert.match(r.stdout, /Commit scripts\/verify\.mjs and package\.json, \.claude\/orchestrator-kit\.json, .* to main/);
    assert.doesNotMatch(r.stdout, /git add -f/);
  });
  test("writes exactly the config, project file, shared settings and verify script, and updates package.json and .gitignore", () =>
    assert.deepEqual(changes(before, snapshot(dir)), {
      added: [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.json", ...GUIDE_FILES, ...ACC, "scripts/verify.mjs"].sort(),
      removed: [],
      changed: [".gitignore", "package.json"],
    }));
  test(".gitignore gets the notes and worktrees folders", () => {
    const gi = read(dir, ".gitignore");
    assert.deepEqual(inserted(before[".gitignore"].toString(), gi).filter((l) => l && !l.startsWith("#")), ["/docs/agents/", "/.claude/worktrees/", "/.playwright-cli/", "/.playwright-mcp/"]);
  });
  test(".git/info/exclude is never touched, also on a re-run", () => {
    assert.equal(exclude(dir), excludeBefore);
    ok(init(dir, "--mode", "whole-repo"));
    assert.equal(exclude(dir), excludeBefore);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".git", "info")), ["exclude"]);
  });
  test("git sees the config and project file as files to commit", () => {
    const s = status(dir);
    for (const f of [".claude/orchestrator-kit.json", ".claude/orchestrator-kit/project.md", ".claude/settings.json", ...GUIDE_FILES]) assert.ok(s.includes(`?? ${f}`), s.join("\n"));
  });
  test("conflicting plugins are off in settings.json, and there's no settings.local.json", () => {
    assert.deepEqual(json(dir, ".claude/settings.json"), { enabledPlugins: { [SUPERPOWERS]: false } });
    assert.equal(fs.existsSync(path.join(dir, ".claude", "settings.local.json")), false);
  });
  test("CLAUDE.md is byte-identical", () => assert.ok(before["CLAUDE.md"].equals(fs.readFileSync(path.join(dir, "CLAUDE.md")))));

  test("when .gitignore hides files to commit, it warns and gives the git add -f line, leaving .gitignore alone", () => {
    const d = repo();
    fs.appendFileSync(path.join(d, ".gitignore"), ".claude/\nscripts/\n");
    commitAll(d);
    const r2 = init(d, "--mode", "whole-repo");
    ok(r2);
    assert.match(
      r2.stdout,
      /^WARNING: \.gitignore ignores .*git add -f \.claude\/orchestrator-kit\.json \.claude\/orchestrator-kit\/project\.md scripts\/verify\.mjs \.claude\/settings\.json$/m,
    );
    assert.doesNotMatch(read(d, ".gitignore"), /!\.claude/);
  });
});

describe("kit-init: the verification guide", () => {
  test("copies the template's files into .claude/skills/verify-app/, byte for byte, and says so", () => {
    const dir = repo();
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /^ {2}wrote +\.claude\/skills\/verify-app\/ \(the verification guide template; \/kit-verify-guide fills it in\)$/m);
    for (const f of GUIDE_FILES) assert.equal(read(dir, f), tpl(f.replace(".claude/skills/", "")), f);
    assert.match(r.stdout, /Write and prove the verification guide, \.claude\/skills\/verify-app\/ \(the \/kit-verify-guide skill\), then commit it to main and push it, in both modes/);
  });

  for (const mode of ["just-me", "whole-repo"])
    test(`${mode}: the guide isn't ignored, so it can be committed`, () => {
      const dir = repo();
      ok(init(dir, "--mode", mode));
      for (const f of GUIDE_FILES) assert.notEqual(spawnSync("git", ["check-ignore", "-q", f], { cwd: dir }).status, 0, f);
    });

  test("keeps an existing guide: its files stay byte-identical, and only missing template files are added", () => {
    const dir = repo();
    const mine = "---\nname: verify-app\ndescription: mine\n---\n\n# Mine\n";
    fs.mkdirSync(path.join(dir, GUIDE, "features"), { recursive: true });
    fs.writeFileSync(path.join(dir, GUIDE, "SKILL.md"), mine);
    fs.writeFileSync(path.join(dir, GUIDE, "features", "README.md"), "my index\n");
    const r = init(dir);
    ok(r);
    assert.equal(read(dir, `${GUIDE}/SKILL.md`), mine);
    assert.equal(read(dir, `${GUIDE}/features/README.md`), "my index\n");
    assert.equal(read(dir, `${GUIDE}/features/_template.md`), tpl("verify-app/features/_template.md"));
    assert.match(r.stdout, /^ {2}updated +\.claude\/skills\/verify-app\/ \(added the missing features\/_template\.md; existing files kept\)$/m);
    assert.deepEqual(fs.readdirSync(path.join(dir, GUIDE)).filter((f) => f.includes(".bak")), []);
  });

  test("a complete existing guide is skipped, also with --force", () => {
    const dir = repo();
    ok(init(dir));
    fs.writeFileSync(path.join(dir, GUIDE, "SKILL.md"), "filled in\n");
    const r = init(dir, "--force");
    ok(r);
    assert.match(r.stdout, /^ {2}skipped +\.claude\/skills\/verify-app\/ \(exists; kept\)$/m);
    assert.equal(read(dir, `${GUIDE}/SKILL.md`), "filled in\n");
  });

  test("a partial guide's re-added index gets no example link", () => {
    const dir = repo();
    ok(init(dir));
    fs.rmSync(path.join(dir, GUIDE, "features", "README.md"));
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /added the missing features\/README\.md/);
    const index = read(dir, `${GUIDE}/features/README.md`);
    assert.doesNotMatch(index, /Example feature|example-feature\.md/);
    assert.equal(index, tpl("verify-app/features/README.md").replace(/^- \[Example feature\].*\n/m, ""));
  });

  test("--guide-only copies only the guide template, in a whole-repo repo too: nothing else is written", () => {
    const dir = repo();
    ok(init(dir, "--mode", "whole-repo"));
    fs.rmSync(path.join(dir, GUIDE), { recursive: true });
    commitAll(dir, "kit setup without the guide");
    const before = snapshot(dir);
    const excludeBefore = exclude(dir);
    const r = init(dir, "--guide-only");
    ok(r);
    assert.match(r.stdout, /verification guide template only/);
    assert.match(r.stdout, /^ {2}wrote {2}\.claude\/skills\/verify-app\/ /m);
    assert.deepEqual(changes(before, snapshot(dir)), { added: GUIDE_FILES, removed: [], changed: [] });
    assert.equal(exclude(dir), excludeBefore);
    assert.equal(fs.existsSync(path.join(dir, ".claude", "settings.local.json")), false);
    assert.deepEqual(status(dir), GUIDE_FILES.map((f) => `?? ${f}`));
  });

  for (const mode of ["just-me", "whole-repo"])
    test(`${mode}: the folders browser tools leave behind are ignored`, () => {
      const dir = repo();
      ok(init(dir, "--mode", mode));
      for (const folder of [".playwright-cli", ".playwright-mcp"]) {
        fs.mkdirSync(path.join(dir, folder));
        fs.writeFileSync(path.join(dir, folder, "page.yml"), "x\n");
        assert.equal(spawnSync("git", ["check-ignore", "-q", `${folder}/page.yml`], { cwd: dir }).status, 0, folder);
      }
      assert.ok(!status(dir).some((l) => l.includes(".playwright-")), status(dir).join("\n"));
    });

  test("--guide-only hints at ignoring the browser tools' folders only when git doesn't already", () => {
    const dir = repo();
    const r = init(dir, "--guide-only");
    ok(r);
    assert.match(r.stdout, /Hint: git doesn't ignore \/\.playwright-cli\/ or \/\.playwright-mcp\/,/);
    assert.equal(spawnSync("git", ["check-ignore", "-q", ".playwright-cli/x"], { cwd: dir }).status, 1, "--guide-only writes no ignore line");
    const set = repo();
    ok(init(set));
    fs.rmSync(path.join(set, GUIDE), { recursive: true });
    assert.doesNotMatch(init(set, "--guide-only").stdout, /Hint/);
  });

  test("--guide-only in a repo without the kit writes only the guide; with --mode or --force it refuses", () => {
    const dir = repo();
    const before = snapshot(dir);
    ok(init(dir, "--guide-only"));
    assert.deepEqual(changes(before, snapshot(dir)), { added: GUIDE_FILES, removed: [], changed: [] });
    const again = init(dir, "--guide-only");
    ok(again);
    assert.match(again.stdout, /skipped {2}\.claude\/skills\/verify-app\/ \(exists; kept\)/);
    for (const extra of [["--mode", "whole-repo"], ["--force"]]) {
      const r = init(dir, "--guide-only", ...extra);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--guide-only takes only --dry-run/);
    }
    const dry = repo();
    const dryBefore = snapshot(dry);
    ok(init(dry, "--guide-only", "--dry-run"));
    assert.deepEqual(changes(dryBefore, snapshot(dry)), { added: [], removed: [], changed: [] });
  });

  for (const args of [["--guide-only"], []])
    test(`${args.join(" ") || "full init"}: a file where the guide needs a folder (features) refuses before writing anything`, () => {
      const dir = repo();
      fs.mkdirSync(path.join(dir, GUIDE), { recursive: true });
      fs.writeFileSync(path.join(dir, GUIDE, "features"), "not a folder\n");
      const before = snapshot(dir);
      const r = init(dir, ...args);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /Nothing was written[\s\S]*\.claude\/skills\/verify-app\/features is a file, but the guide needs a folder there/);
      assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
    });

  for (const args of [["--guide-only"], []])
    test(`${args.join(" ") || "full init"}: a folder where the guide needs a file (SKILL.md) refuses before writing anything`, () => {
      const dir = repo();
      fs.mkdirSync(path.join(dir, GUIDE, "SKILL.md"), { recursive: true });
      fs.writeFileSync(path.join(dir, GUIDE, "SKILL.md", "keep.txt"), "x\n");
      const before = snapshot(dir);
      const r = init(dir, ...args);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /Nothing was written[\s\S]*\.claude\/skills\/verify-app\/SKILL\.md is a folder, but the guide needs a file there/);
      assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
    });

  test("--dry-run says it would write the guide, and writes nothing", () => {
    const dir = repo();
    const r = init(dir, "--dry-run");
    ok(r);
    assert.match(r.stdout, /^ {2}would write +\.claude\/skills\/verify-app\//m);
    assert.equal(fs.existsSync(path.join(dir, GUIDE)), false);
  });

  test("when git ignores the guide, it warns with the git add -f line, in both modes", () => {
    for (const mode of ["just-me", "whole-repo"]) {
      const d = repo();
      fs.appendFileSync(path.join(d, ".gitignore"), ".claude/skills/\n");
      commitAll(d);
      const r = init(d, "--mode", mode);
      ok(r);
      assert.match(r.stdout, /^WARNING: git ignores \.claude\/skills\/verify-app\/, which is meant to be committed in both modes .*git add -f \.claude\/skills\/verify-app$/m, mode);
    }
  });

  test("a junction or symlink on the way to the guide stops it before anything is written", (t) => {
    const dir = repo();
    const target = path.join(tmp, `elsewhere-${n++}`);
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    const before = snapshot(dir);
    try {
      fs.symlinkSync(target, path.join(dir, ".claude", "skills"), "junction");
    } catch (e) {
      return t.skip(`can't make a link here: ${e.code}`);
    }
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nothing was written[\s\S]*\.claude[\\/]skills is a symlink or junction/);
    assert.deepEqual(fs.readdirSync(target), []);
    fs.rmdirSync(path.join(dir, ".claude", "skills")); // removes the junction, not its target
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  });
});

describe("kit-init: protectedBranches from the default branch", () => {
  test("on a feature branch with main there, main is the default, not the branch you're on", () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "feat/abc-1");
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /protectedBranches: main \(default branch from an existing main branch\)/);
    assert.deepEqual(loadConfig(dir).protectedBranches, ["main"]);
    assert.doesNotMatch(r.stdout, /WARNING: (Couldn't find|The default branch)/);
  });
  test("master when there's no main", () => {
    const dir = repo({ branch: "master" });
    git(dir, "checkout", "-q", "-b", "feat/abc-1");
    ok(init(dir));
    assert.deepEqual(loadConfig(dir).protectedBranches, ["master"]);
  });
  test("with no origin/HEAD, main or master, the current branch is a guess, with a warning that names it", () => {
    const dir = repo({ branch: "feat/abc-1" });
    const r = init(dir);
    ok(r);
    assert.deepEqual(loadConfig(dir).protectedBranches, ["feat/abc-1"]);
    assert.match(r.stdout, /^WARNING: Couldn't find the default branch .*guessed the current branch, feat\/abc-1\. .*set protectedBranches in \.claude\/orchestrator-kit\.json by hand\.$/m);
  });
  test("origin/HEAD wins, with main kept too when it exists", () => {
    const dir = repo();
    git(dir, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /protectedBranches: trunk, main \(default branch from origin\/HEAD\)/);
    assert.deepEqual(loadConfig(dir).protectedBranches, ["trunk", "main"]);
    assert.doesNotMatch(r.stdout, /WARNING: The default branch/);
  });
  test("without origin/HEAD, origin's HEAD is asked over git ls-remote", () => {
    const remote = path.join(tmp, `remote-${n++}.git`);
    fs.mkdirSync(remote);
    git(remote, "init", "-q", "--bare", "-b", "develop");
    const dir = repo();
    git(dir, "push", "-q", remote, "main:develop");
    git(dir, "remote", "add", "origin", remote);
    git(dir, "checkout", "-q", "-b", "feat/abc-1");
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /protectedBranches: develop, main \(default branch from origin's HEAD \(git ls-remote\)\)/);
  });
  test("an unusual default branch name gets a warning", () => {
    const dir = repo();
    git(dir, "update-ref", "refs/remotes/origin/production", "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/production");
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /^WARNING: The default branch is production \(from origin\/HEAD\), which isn't one of main, master, develop, trunk\. Check protectedBranches/m);
  });
  test("an existing config's protectedBranches aren't changed", () => {
    const dir = repo({ branch: "develop" });
    fs.mkdirSync(path.join(dir, ".claude"));
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), '{ "protectedBranches": ["release"] }');
    ok(init(dir));
    assert.deepEqual(loadConfig(dir).protectedBranches, ["release"]);
  });
});

describe("kit-init: --force and backups", () => {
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

  test("--force never replaces files that work: a filled-in project file and a custom verify.mjs survive", () => {
    const dir = repo();
    ok(init(dir));
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit", "project.md"), "filled in\n");
    fs.writeFileSync(path.join(dir, "scripts", "verify.mjs"), "// mine\n");
    const before = snapshot(dir);
    const r = init(dir, "--force");
    ok(r);
    assert.match(r.stdout, /--force: nothing to replace/);
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  });

  test("an unusable config stops it with advice to fix it by hand; --force replaces it, keeping a .bak", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    const bad = '{ "notesDir": 5 }';
    fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), bad);
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /`notesDir` must be[\s\S]*Fix it by hand, then run this again\. As a last resort, --force replaces it/);
    const forced = init(dir, "--force");
    ok(forced);
    const m = /^ {2}replaced +\.claude\/orchestrator-kit\.json \(it couldn't be used.*old file kept as (\.git\/orchestrator-kit-backups\/\d{8}-\d{6}\/\.claude\/orchestrator-kit\.json)\)$/m.exec(forced.stdout);
    assert.ok(m, forced.stdout);
    assert.doesNotThrow(() => loadConfig(dir));
    assert.equal(read(dir, m[1]), bad);
  });

  test("an existing settings.local.json is merged, keeping its keys, and backed up inside .git, out of git's sight", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    const mine = { env: { API_TOKEN: "secret" }, permissions: { allow: ["Bash(ls)"] }, enabledPlugins: { "other@market": true, [SUPERPOWERS]: true } };
    const text = JSON.stringify(mine, null, 2);
    fs.writeFileSync(path.join(dir, ".claude", "settings.local.json"), text);
    const r = init(dir);
    ok(r);
    const m = /switched off superpowers@claude-plugins-official \(superpowers@claude-plugins-official was true\); old file kept as (\.git\/orchestrator-kit-backups\/\d{8}-\d{6}\/\.claude\/settings\.local\.json)\)/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.equal(read(dir, m[1]), text);
    assert.deepEqual(json(dir, ".claude/settings.local.json"), {
      env: { API_TOKEN: "secret" },
      permissions: { allow: ["Bash(ls)"] },
      enabledPlugins: { "other@market": true, [SUPERPOWERS]: false },
    });
    assert.deepEqual(status(dir), [" M package.json", ...[...GUIDE_FILES, ...ACC].map((f) => `?? ${f}`), "?? scripts/verify.mjs"].sort());
    assert.deepEqual(fs.readdirSync(path.join(dir, ".claude")).filter((f) => f.includes(".bak")), []);
  });

  test("a package.json with uncommitted changes is backed up inside .git; git status shows no backup", () => {
    const dir = repo();
    const before = `${read(dir, "package.json").trimEnd().slice(0, -1)},\n  "description": "edited"\n}\n`;
    fs.writeFileSync(path.join(dir, "package.json"), before);
    const r = init(dir);
    ok(r);
    const m = /^ {2}updated +package\.json \(added npm scripts: verify, verify:full, acceptance; old file kept as (\.git\/orchestrator-kit-backups\/[\d-]+\/package\.json)\)$/m.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.equal(read(dir, m[1]), before);
    assert.deepEqual(status(dir), [" M package.json", ...[...GUIDE_FILES, ...ACC].map((f) => `?? ${f}`), "?? scripts/verify.mjs"].sort());
    // .git/info/exclude's backup is in the same run's folder, not .git/info.
    assert.deepEqual(fs.readdirSync(path.join(dir, ".git", "info")), ["exclude"]);
    assert.ok(fs.existsSync(path.join(dir, path.dirname(m[1]), ".git", "info", "exclude")));
  });

  test("a CRLF settings.local.json with a BOM keeps both and its final-newline state", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude"));
    const text = `${BOM}{\r\n  "permissions": {\r\n    "allow": []\r\n  }\r\n}`;
    fs.writeFileSync(path.join(dir, ".claude", "settings.local.json"), text);
    ok(init(dir));
    assert.equal(
      read(dir, ".claude/settings.local.json"),
      `${BOM}{\r\n  "permissions": {\r\n    "allow": []\r\n  },\r\n  "enabledPlugins": {\r\n    "superpowers@claude-plugins-official": false\r\n  }\r\n}`,
    );
  });
});

describe("kit-init: safety", () => {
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

  for (const [label, setup] of [
    ["guard-config.json", (d) => fs.writeFileSync(path.join(d, ".claude", "hooks", "guard-config.json"), "{}")],
    ["a guard hook", (d) => fs.writeFileSync(path.join(d, ".claude", "hooks", "command-guard.mjs"), "")],
    ["an agent named like a kit agent", (d) => fs.writeFileSync(path.join(d, ".claude", "agents", "lead.md"), "---\nname: orchestrator\n---\n")],
  ])
    test(`the old per-repo kit (${label}) stops it before anything is written`, () => {
      const dir = repo();
      fs.mkdirSync(path.join(dir, ".claude", "hooks"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
      setup(dir);
      const before = snapshot(dir);
      const r = init(dir, "--force");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /this repo has the old per-repo kit \(.*\); migrate it with \/kit-migrate \(orchestrator-kit-migrate\) instead of running kit-init/i);
      assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
    });

  test("an agent of its own with another name doesn't stop it", () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "agents", "orchestrator.md"), "---\nname: my-lead\n---\n");
    ok(init(dir));
  });

  test("a junction or symlink on the way to a file it writes stops it before anything is written", (t) => {
    const dir = repo();
    const elsewhere = path.join(tmp, `elsewhere-${n++}`);
    fs.mkdirSync(elsewhere);
    const before = snapshot(dir);
    try {
      fs.symlinkSync(elsewhere, path.join(dir, ".claude"), "junction");
    } catch {
      return t.skip("can't make links here");
    }
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nothing was written[\s\S]*\.claude is a symlink or junction/);
    assert.equal(r.stderr.split("is a symlink or junction").length - 1, 1, "the link is reported once");
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.rmdirSync(path.join(dir, ".claude")); // removes the junction, not its target
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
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
    // (.gitignore has uncommitted changes, so git can't restore it: backed up.)
    assert.match(r.stdout, /^ {2}updated +\.gitignore \(ignores \/docs\/agents\/, \/\.playwright-cli\/, \/\.playwright-mcp\/; old file kept as \.git\/orchestrator-kit-backups\/[\d-]+\/\.gitignore\)$/m);
    assert.doesNotMatch(read(dir, ".gitignore"), /worktrees/);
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
      assert.match(r.stdout, /^ {2}would write +\.claude\/orchestrator-kit\.json/m);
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

  test("writeFile refuses a link, even a dangling one to CLAUDE.local.md", (t) => {
    const dir = path.join(tmp, `l${n++}`);
    fs.mkdirSync(dir);
    try {
      fs.symlinkSync(path.join(dir, "CLAUDE.local.md"), path.join(dir, "notes.md"), "file");
    } catch {
      return t.skip("can't make file symlinks here (the junction test above covers folders)");
    }
    assert.throws(() => writeFile(path.join(dir, "notes.md"), "x"), LinkError);
    assert.equal(fs.existsSync(path.join(dir, "CLAUDE.local.md")), false);
  });

  test("writeFile writes atomically: no temp file is left behind", () => {
    const dir = path.join(tmp, `a${n++}`);
    writeFile(path.join(dir, "x.txt"), "one");
    writeFile(path.join(dir, "x.txt"), "two");
    assert.deepEqual(fs.readdirSync(dir), ["x.txt"]);
    assert.equal(fs.readFileSync(path.join(dir, "x.txt"), "utf8"), "two");
  });

  // The rename that puts the new content in place, failing (as when another
  // program has the file open): io.rename is replaced for these two tests.
  const failingRename = (times, code = "EBUSY") => {
    let calls = 0;
    const real = io.rename;
    const pause = io.pause;
    io.pause = () => {};
    io.rename = (from, to) => {
      if (calls++ < times) {
        assert.ok(fs.existsSync(from), "the temp file is written before the rename");
        throw Object.assign(new Error(code), { code });
      }
      real(from, to);
    };
    return () => {
      io.rename = real;
      io.pause = pause;
      return calls;
    };
  };
  test("writeFile: a rename that keeps failing leaves the target as it was, no temp file and no backup", () => {
    const dir = path.join(tmp, `a${n++}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "x.txt"), "original");
    const restore = failingRename(Infinity);
    try {
      assert.throws(
        () => writeFile(path.join(dir, "x.txt"), "new", { backupTo: path.join(dir, "backups", "x.txt") }),
        (e) => e instanceof WriteError && /Couldn't replace .*x\.txt \(it's open in another program\?\): EBUSY\. It was left as it was\./.test(e.message),
      );
    } finally {
      assert.equal(restore(), 5);
    }
    assert.equal(fs.readFileSync(path.join(dir, "x.txt"), "utf8"), "original");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["backups", "x.txt"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "backups")), []);
  });
  test("writeFile: a rename that fails a couple of times is tried again and succeeds", () => {
    const dir = path.join(tmp, `a${n++}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "x.txt"), "original");
    const restore = failingRename(2, "EPERM");
    try {
      writeFile(path.join(dir, "x.txt"), "new");
    } finally {
      assert.equal(restore(), 3);
    }
    assert.equal(fs.readFileSync(path.join(dir, "x.txt"), "utf8"), "new");
    assert.deepEqual(fs.readdirSync(dir), ["x.txt"]);
  });
});

describe("kit-init: verify steps", () => {
  const cmds = (dir, pkg) => verifySteps(dir, pkg).steps.map((s) => s.cmd);
  test("come from the npm scripts, with types only when TypeScript is there", () => {
    const dir = path.join(tmp, `v${n++}`);
    fs.mkdirSync(dir);
    const pkg = { scripts: { test: "vitest run", lint: "eslint .", build: "next build" }, devDependencies: { typescript: "5" } };
    assert.deepEqual(cmds(dir, pkg), ["npm test", "npm run lint", "npm run build"]);
    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
    assert.deepEqual(cmds(dir, pkg), ["npm test", "npx tsc --noEmit", "npm run lint", "npm run build"]);
    assert.deepEqual(cmds(dir, { scripts: { typecheck: "tsc -b" } }), ["npm run typecheck"]);
  });
  test("test:* and check scripts are picked up; the rest are listed as unused", () => {
    assert.deepEqual(cmds(tmp, { scripts: { "test:unit": "jest" } }), ["npm run test:unit"]);
    assert.deepEqual(cmds(tmp, { scripts: { "test:unit": "jest", "test:api": "jest api", "test:e2e": "playwright test" } }), ["npm run test:unit"]);
    assert.deepEqual(cmds(tmp, { scripts: { "test:api": "jest api", "test:e2e": "playwright test" } }), ["npm run test:api"]);
    assert.deepEqual(cmds(tmp, { scripts: { check: "svelte-check" } }), ["npm run check"]);
    const r = verifySteps(tmp, { scripts: { test: "jest", "test:e2e": "playwright test", "test:api": "jest api" } });
    assert.deepEqual(r.unused.sort(), ["test:api", "test:e2e"]);
  });
  test("watch-mode scripts are skipped with a reason, never run", () => {
    for (const cmd of ["jest --watch", "vitest", "vitest --coverage", "react-scripts test", "mocha --watch"]) assert.ok(watchMode(cmd), cmd);
    for (const cmd of ["vitest run", "vitest --run", "react-scripts test --watchAll=false", "jest --watchAll=false", "node --test"])
      assert.equal(watchMode(cmd), null, cmd);
    const r = verifySteps(tmp, { scripts: { test: "vitest", "test:unit": "react-scripts test" } });
    assert.deepEqual(r.steps, []);
    assert.deepEqual(r.skipped.map((s) => s.name).sort(), ["test", "test:unit"]);
  });
  test("scripts that update snapshots, open a UI or collect coverage are never picked, and are listed with the reason", () => {
    for (const cmd of ["vitest run -u", "jest --updateSnapshot", "vitest run --update", "vitest --ui", "jest --coverage", "jest -u --ci"])
      assert.ok(skipReason(cmd), cmd);
    for (const cmd of ["vitest run", "jest --ci", "jest --runInBand", "node --test --test-reporter=spec", "jest --watchAll=false"])
      assert.equal(skipReason(cmd), null, cmd);
    const r = verifySteps(tmp, {
      scripts: { "test:update": "vitest run -u", "test:snap": "jest --updateSnapshot", "test:cov": "jest --coverage", "test:api": "jest api" },
    });
    assert.deepEqual(r.steps.map((s) => s.cmd), ["npm run test:api"]);
    assert.deepEqual(
      Object.fromEntries(r.skipped.map((s) => [s.name, s.why])),
      {
        "test:cov": "it collects coverage (--coverage), which is slow and can fail on thresholds",
        "test:snap": "it updates snapshots (--updateSnapshot), so a failing test would rewrite its expectation and pass",
        "test:update": "it updates snapshots (-u), so a failing test would rewrite its expectation and pass",
      },
    );
    // `test` itself is held to the same rule.
    assert.deepEqual(verifySteps(tmp, { scripts: { test: "jest -u", "test:unit": "jest unit" } }).steps.map((s) => s.cmd), ["npm run test:unit"]);
  });
  test("test:ci is preferred, then test:unit, then the other test:* scripts", () => {
    const scripts = { "test:api": "jest api", "test:unit": "jest unit", "test:ci": "jest --ci" };
    assert.deepEqual(cmds(tmp, { scripts }), ["npm run test:ci"]);
    assert.deepEqual(verifySteps(tmp, { scripts }).unused.sort(), ["test:api", "test:unit"]);
    assert.deepEqual(cmds(tmp, { scripts: { ...scripts, "test:ci": "jest --ci --coverage" } }), ["npm run test:unit"]);
  });
  test("init warns about test-like scripts it didn't use, and about each it skipped", () => {
    const dir = repo();
    const pkg = JSON.parse(read(dir, "package.json"));
    pkg.scripts = { ...pkg.scripts, "test:e2e": "playwright test", "test:update": "node --test -u" };
    setPkg(dir, `${JSON.stringify(pkg, null, 2)}\n`);
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /^WARNING: Test-like npm scripts not used for verify: test:e2e\. Add them to scripts\/verify\.mjs if they should run\.$/m);
    assert.match(r.stdout, /^WARNING: npm script "test:update" not used for verify: it updates snapshots \(-u\)/m);
  });
  test("npm's placeholder test script counts as no test", () =>
    assert.deepEqual(cmds(tmp, { scripts: { test: 'echo "Error: no test specified" && exit 1' } }), []));
  test("replace the template's steps; none found keeps the template", () => {
    const t = tpl("verify.mjs");
    assert.equal(renderVerify(t, []), t);
    const out = renderVerify(t, [{ name: "lint", cmd: "npm run lint", limit: 180 }]);
    assert.match(out, /^const steps = \[\n {2}\{ name: "lint", cmd: "npm run lint", limit: 180 \},\n\];$/m);
    assert.doesNotMatch(out, /npx tsc/);
  });
  test("verify.mjs fails when it has no fast steps, instead of passing having run nothing", () => {
    const dir = path.join(tmp, `nofast-${n++}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "verify.mjs"), renderVerify(tpl("verify.mjs"), [{ name: "build", cmd: "node -e 0", limit: 60, full: true }]));
    for (const args of [[], ["--full"]]) {
      const r = spawnSync(process.execPath, ["verify.mjs", ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /verify: no fast steps configured; edit scripts\/verify\.mjs/);
    }
  });
  test("with only a build script, init keeps the example steps and warns loudly", () => {
    const dir = repo();
    setPkg(dir, `${JSON.stringify({ name: "x", scripts: { build: "vite build", "test:watch": "vitest" } }, null, 2)}\n`);
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /^ {2}wrote +scripts\/verify\.mjs \(EXAMPLE steps; edit them\)$/m);
    assert.match(r.stdout, /^WARNING: No fast check \(tests, types or lint\) was found/m);
    assert.match(r.stdout, /^WARNING: npm script "test:watch" not used for verify: vitest watches/m);
    assert.equal(read(dir, "scripts/verify.mjs"), tpl("verify.mjs"));
  });
  test("a repo without package.json keeps the example steps and is told to set verifyCommand", () => {
    const dir = repo();
    fs.rmSync(path.join(dir, "package.json"));
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /No package\.json: set verifyCommand/);
    assert.equal(read(dir, "scripts/verify.mjs"), tpl("verify.mjs"));
  });
  test("a repo with its own verify script keeps it and verify:full as they are, with a note", () => {
    const dir = repo();
    const text = `${JSON.stringify({ name: "x", scripts: { test: "node --test", verify: "make check" } }, null, 2)}\n`;
    setPkg(dir, text);
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.equal(read(dir, "package.json"), text.replace('"verify": "make check"', `"verify": "make check",\n    ${ACC_SCRIPT}`));
    assert.match(r.stdout, /^ {2}skipped +scripts\/verify\.mjs \(the repo has its own verify script\)$/m);
    assert.match(r.stdout, /^WARNING: package\.json already has its own verify script \("make check"\); it and verify:full are left alone/m);
    assert.equal(fs.existsSync(path.join(dir, "scripts", "verify.mjs")), false);
  });
});

describe("kit-init: package.json edited in place", () => {
  const ADD = [
    ["verify", "node scripts/verify.mjs"],
    ["verify:full", "node scripts/verify.mjs --full"],
  ];
  const fake = (text) => {
    const f = path.join(tmp, `pkg-${n++}.json`);
    fs.writeFileSync(f, text);
    return readJsonFile(f);
  };
  const splice = (text) => {
    const r = addScripts(fake(text), ADD);
    assert.equal(r.reformatted, false, r.text);
    return r.text;
  };
  test("4-space indent, CRLF and a BOM: only the two lines are added", () => {
    const text = `${BOM}{\r\n    "name": "x",\r\n    "scripts": {\r\n        "test": "jest"\r\n    },\r\n    "private": true\r\n}\r\n`;
    const out = splice(text);
    assert.equal(
      out,
      `${BOM}{\r\n    "name": "x",\r\n    "scripts": {\r\n        "test": "jest",\r\n        "verify": "node scripts/verify.mjs",\r\n        "verify:full": "node scripts/verify.mjs --full"\r\n    },\r\n    "private": true\r\n}\r\n`,
    );
  });
  test("tabs, and no final newline, are kept", () => {
    const out = splice('{\n\t"scripts": {\n\t\t"test": "jest"\n\t}\n}');
    assert.equal(out, '{\n\t"scripts": {\n\t\t"test": "jest",\n\t\t"verify": "node scripts/verify.mjs",\n\t\t"verify:full": "node scripts/verify.mjs --full"\n\t}\n}');
  });
  test("an empty or one-line scripts object, or none at all", () => {
    assert.equal(
      splice('{\n  "name": "x",\n  "scripts": {}\n}\n'),
      '{\n  "name": "x",\n  "scripts": {\n    "verify": "node scripts/verify.mjs",\n    "verify:full": "node scripts/verify.mjs --full"\n  }\n}\n',
    );
    assert.equal(
      splice('{\n  "scripts": { "test": "jest" }\n}\n'),
      '{\n  "scripts": { "test": "jest", "verify": "node scripts/verify.mjs", "verify:full": "node scripts/verify.mjs --full" }\n}\n',
    );
    assert.equal(
      splice('{\n  "name": "x"\n}\n'),
      '{\n  "name": "x",\n  "scripts": {\n    "verify": "node scripts/verify.mjs",\n    "verify:full": "node scripts/verify.mjs --full"\n  }\n}\n',
    );
  });
  test("strings with braces and escapes don't confuse it", () => {
    const out = splice('{\n  "scripts": {\n    "x": "echo \\"}{\\" \\\\"\n  },\n  "z": "}"\n}\n');
    assert.deepEqual(JSON.parse(out).scripts, { x: 'echo "}{" \\', verify: "node scripts/verify.mjs", "verify:full": "node scripts/verify.mjs --full" });
    assert.equal(JSON.parse(out).z, "}");
  });
  test("two scripts keys: the splice would land in the one JSON ignores, so the safety check rewrites the file instead", () => {
    // JSON.parse keeps the last "scripts"; the scanner finds the first.
    const r = addScripts(fake('{\n  "scripts": { "a": "1" },\n  "name": "x",\n  "scripts": { "b": "2" }\n}\n'), ADD);
    assert.equal(r.reformatted, true);
    assert.deepEqual(JSON.parse(r.text), { scripts: { b: "2", ...Object.fromEntries(ADD) }, name: "x" });
  });
  test("a file it can't splice safely is rewritten as JSON, and says so", () => {
    const r = addScripts(fake('{"name":"x"}'), ADD);
    assert.equal(r.reformatted, true);
    assert.deepEqual(JSON.parse(r.text).scripts, Object.fromEntries(ADD));
  });
  test("init on a CRLF + BOM package.json changes only the three lines, in the real file", () => {
    const dir = repo();
    const text = `${BOM}{\r\n    "name": "sample-app",\r\n    "type": "module",\r\n    "scripts": {\r\n        "test": "node --test \\"test/*.test.mjs\\""\r\n    }\r\n}\r\n`;
    setPkg(dir, text);
    commitAll(dir);
    ok(init(dir));
    const testLine = '        "test": "node --test \\"test/*.test.mjs\\""';
    assert.equal(
      read(dir, "package.json"),
      text.replace(testLine, `${testLine},\r\n        "verify": "node scripts/verify.mjs",\r\n        "verify:full": "node scripts/verify.mjs --full",\r\n        ${ACC_SCRIPT}`),
    );
  });
});

describe("kit-init: the acceptance library", () => {
  test("copies the templates into acceptance/, says so, and prints the install step", () => {
    const dir = repo();
    const r = init(dir);
    ok(r);
    for (const f of ACC) assert.equal(read(dir, f), tpl(f), f);
    assert.match(r.stdout, /^ {2}wrote +acceptance\/ \(added \.gitignore, _kit\/ac\.ts, playwright\.config\.ts\)$/m);
    assert.match(r.stdout, /Keep acceptance\/ out of the unit test runner's and the linter's globs/);
    assert.match(read(dir, "acceptance/.gitignore"), /^\.results\/$/m);
    assert.match(r.stdout, /Acceptance library: install its tools with `npm i -D @playwright\/test` then `npx playwright install chromium`, and commit acceptance\//);
    assert.equal(json(dir, "package.json").scripts.acceptance, "playwright test --config acceptance/playwright.config.ts");
  });

  test("keeps existing files: an edited helper survives, a missing config is added back", () => {
    const dir = repo();
    ok(init(dir));
    fs.writeFileSync(path.join(dir, "acceptance", "_kit", "ac.ts"), "// mine\n");
    fs.rmSync(path.join(dir, "acceptance", "playwright.config.ts"));
    fs.mkdirSync(path.join(dir, "acceptance", "refunds"));
    fs.writeFileSync(path.join(dir, "acceptance", "refunds", "refund.spec.ts"), "// a check\n");
    const r = init(dir, "--force");
    ok(r);
    assert.match(r.stdout, /^ {2}updated +acceptance\/ \(added playwright\.config\.ts; kept \.gitignore, _kit\/ac\.ts\)$/m);
    assert.equal(read(dir, "acceptance/_kit/ac.ts"), "// mine\n");
    assert.equal(read(dir, "acceptance/refunds/refund.spec.ts"), "// a check\n");
    assert.equal(read(dir, "acceptance/playwright.config.ts"), tpl("acceptance/playwright.config.ts"));
    assert.match(init(dir).stdout, /^ {2}skipped +acceptance\/ \(has \.gitignore, _kit\/ac\.ts, playwright\.config\.ts; kept\)$/m);
  });

  test("a repo's own acceptance script is kept, with a note", () => {
    const dir = repo();
    setPkg(dir, `${JSON.stringify({ name: "x", scripts: { test: "node --test", acceptance: "cypress run" } }, null, 2)}\n`);
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.equal(json(dir, "package.json").scripts.acceptance, "cypress run");
    assert.match(r.stdout, /^WARNING: package\.json already has an acceptance script \("cypress run"\); it's left alone/m);
  });

  test("with @playwright/test already a dependency, only the browser install is left", () => {
    const dir = repo();
    setPkg(dir, `${JSON.stringify({ name: "x", scripts: { test: "node --test" }, devDependencies: { "@playwright/test": "^1.50.0" } }, null, 2)}\n`);
    commitAll(dir);
    const r = init(dir);
    ok(r);
    assert.match(r.stdout, /install its tools with `npx playwright install chromium`, and commit/);
    assert.doesNotMatch(r.stdout, /npm i -D @playwright\/test/);
  });

  test("an acceptance file in the way stops it before anything is written", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "acceptance"), "not a folder\n");
    const before = snapshot(dir);
    const r = init(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nothing was written[\s\S]*acceptance exists but isn't a folder/);
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  });

  test("whole-repo: a .gitignore hiding acceptance/ gets the git add -f line for its files", () => {
    const dir = repo();
    fs.appendFileSync(path.join(dir, ".gitignore"), "acceptance/\n");
    commitAll(dir);
    const r = init(dir, "--mode", "whole-repo");
    ok(r);
    assert.match(r.stdout, /^WARNING: \.gitignore ignores .*git add -f .*acceptance\/\.gitignore acceptance\/_kit\/ac\.ts acceptance\/playwright\.config\.ts$/m);
  });

  for (const mode of ["just-me", "whole-repo"])
    test(`${mode}: the output folder is ignored by acceptance/.gitignore, not the mode's ignore file`, () => {
      const dir = repo();
      ok(init(dir, "--mode", mode));
      fs.mkdirSync(path.join(dir, "acceptance", ".results", "test-output"), { recursive: true });
      fs.writeFileSync(path.join(dir, "acceptance", ".results", "test-output", "video.webm"), "x");
      assert.ok(!status(dir).some((l) => l.includes(".results")), status(dir).join("\n"));
      assert.doesNotMatch(exclude(dir) + read(dir, ".gitignore"), /results/);
    });

  test("the new config says the repo has the acceptance library", () => {
    const dir = repo();
    ok(init(dir));
    assert.equal(loadConfig(dir).acceptance, true);
  });
});

describe("kit-init: --no-acceptance, for a repo with no web app", () => {
  const nothingAdded = (dir, r) => {
    ok(r);
    assert.ok(!fs.existsSync(path.join(dir, "acceptance")));
    assert.equal(json(dir, "package.json").scripts.acceptance, undefined);
    assert.equal(json(dir, "package.json").scripts.verify, "node scripts/verify.mjs");
    assert.doesNotMatch(r.stdout, /playwright (install|test)|ACCEPTANCE_BASE_URL|npm i -D/);
  };
  test("writes \"acceptance\": false, and no library, npm script or install step", () => {
    const dir = repo();
    const r = init(dir, "--no-acceptance");
    nothingAdded(dir, r);
    assert.equal(json(dir, ".claude/orchestrator-kit.json").acceptance, false);
    assert.equal(loadConfig(dir).acceptance, false);
    assert.match(r.stdout, /^ {2}skipped +acceptance\/ \(this repo has no acceptance library: "acceptance": false\)$/m);
  });
  test("a later run without the flag goes by the config", () => {
    const dir = repo();
    ok(init(dir, "--no-acceptance"));
    nothingAdded(dir, init(dir));
  });
  test("a file named acceptance isn't in the way", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "acceptance"), "mine\n");
    ok(init(dir, "--no-acceptance"));
    assert.equal(read(dir, "acceptance"), "mine\n");
  });
  test("a kept config that says otherwise isn't changed: the report says how", () => {
    const dir = repo();
    ok(init(dir));
    const before = snapshot(dir);
    const r = init(dir, "--no-acceptance");
    ok(r);
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
    assert.match(r.stdout, /No acceptance library: \.claude\/orchestrator-kit\.json was kept, and it doesn't say so\. Set "acceptance": false in it/);
  });
  test("whole-repo: a .gitignore hiding acceptance/ doesn't matter", () => {
    const dir = repo();
    fs.appendFileSync(path.join(dir, ".gitignore"), "acceptance/\n");
    commitAll(dir);
    const r = init(dir, "--mode", "whole-repo", "--no-acceptance");
    ok(r);
    assert.doesNotMatch(r.stdout, /git add -f [^\n]*acceptance/);
  });
  test("--guide-only doesn't take it, and --help names it", () => {
    const dir = repo();
    assert.equal(init(dir, "--guide-only", "--no-acceptance").status, 1);
    assert.match(init(dir, "--help").stdout, /--no-acceptance/);
  });
});

// Where proof pages go (the owner's decision, 2026-11-30): published as
// private claude.ai pages in a work repo, kept in the notes folder in a
// personal one.
describe("kit-init: proofPages", () => {
  for (const [mode, flag, want] of [
    ["just-me", "publish", "publish"],
    ["whole-repo", "local", "local"],
    ["just-me", null, "local"],
    ["whole-repo", null, "local"],
  ])
    test(`--mode ${mode}${flag ? ` --proof-pages ${flag}` : " (no --proof-pages)"} writes "proofPages": "${want}"`, () => {
      const dir = repo();
      const r = init(dir, "--mode", mode, ...(flag ? ["--proof-pages", flag] : []));
      ok(r);
      assert.equal(json(dir, ".claude/orchestrator-kit.json").proofPages, want);
      assert.equal(loadConfig(dir).proofPages, want);
      assert.match(r.stdout, new RegExp(String.raw`wrote +\.claude/orchestrator-kit\.json \(.*; proofPages: ${want}\)`));
      // Everything else in the config is the template's.
      assert.equal(read(dir, ".claude/orchestrator-kit.json"), tpl("orchestrator-kit.json").replace('"proofPages": "local"', `"proofPages": "${want}"`));
    });
  test("the --proof-pages=publish form works too", () => {
    const dir = repo();
    ok(init(dir, "--proof-pages=publish"));
    assert.equal(loadConfig(dir).proofPages, "publish");
  });
  test("an existing config without the key keeps working as local, is kept, and the report says how to switch", () => {
    const dir = repo();
    const cfg = JSON.parse(tpl("orchestrator-kit.json"));
    delete cfg.proofPages;
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    const text = JSON.stringify(cfg, null, 2);
    fs.writeFileSync(path.join(dir, ".claude/orchestrator-kit.json"), text);
    const r = init(dir, "--proof-pages", "publish");
    ok(r);
    assert.equal(read(dir, ".claude/orchestrator-kit.json"), text);
    assert.equal(loadConfig(dir).proofPages, "local");
    assert.match(r.stdout, /Proof pages: \.claude\/orchestrator-kit\.json was kept, and it says "proofPages": "local"\. To use publish, set "proofPages": "publish" in it\./);
    // No note when the kept config already says the same.
    const same = init(dir, "--proof-pages", "local");
    ok(same);
    assert.doesNotMatch(same.stdout, /Proof pages:/);
  });
  test("a wrong value stops it before anything is written; --guide-only refuses it", () => {
    const dir = repo();
    const before = snapshot(dir);
    for (const args of [["--proof-pages", "artifact"], ["--proof-pages"], ["--guide-only", "--proof-pages", "local"]]) {
      const r = init(dir, ...args);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, /--proof-pages must be local or publish|--guide-only takes only --dry-run/);
    }
    assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  });
});

// Step 7 of the kit-init skill: who commits the setup. Once the kit config
// exists, the command guard stops the agent committing to a protected
// branch, so the owner commits it, or the agent does on chore/kit-setup.
describe("kit-init skill: committing the setup", () => {
  const skill = fs.readFileSync(path.join(plugin, "skills", "kit-init", "SKILL.md"), "utf8");
  test("--no-acceptance only on the user's yes, for a repo with no web app or API", () => {
    assert.match(skill, /no web app or API to drive.*On a yes, add `--no-acceptance` in step 2\. Never add it without that yes, and never for a repo that has an app/);
    assert.match(skill, /Skip this step when the config says `"acceptance": false`/);
    assert.match(skill, /leave `acceptance` out of the lines below too/);
  });
  const step7 = skill.slice(skill.indexOf("7. **Run the doctor**"));
  const blocks = [...step7.matchAll(/^ {5}```\r?\n([\s\S]*?)^ {5}```$/gm)].map((m) => m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  // The skill's lines with this repo's paths in place of the placeholders.
  const fill = (line) =>
    line
      .replace("<the same paths as above>", "scripts/verify.mjs package.json acceptance")
      .replace("<each path the script said git ignores>", ".claude/skills/verify-app")
      .replace("<base>", "main");
  test("says the guard blocks the agent's commits to the base branch, and gives the owner's lines for each mode", () => {
    assert.ok(step7.includes("**You can't commit it to the base branch:** now that the kit config exists, the kit's command guard blocks your commits to a protected branch."));
    assert.equal(blocks.length, 2, "an owner block and a branch block");
    assert.deepEqual(blocks[0], [
      "git add scripts/verify.mjs package.json package-lock.json .claude/skills/verify-app acceptance",
      "git add -f <each path the script said git ignores>",
      'git commit -m "Set up the orchestrator kit"',
      "git push origin <base>",
    ]);
    assert.ok(step7.includes("Whole repo: the same, with `.claude/orchestrator-kit.json .claude/orchestrator-kit/project.md .gitignore .claude/settings.json` added to the first `git add` line."));
    assert.ok(step7.includes("the lock file's real name, and each path the script said git ignores moved from the first `git add` line to the `git add -f` line"));
    assert.ok(step7.includes("Leave out any path that doesn't exist, such as the lock file when the owner skipped the Playwright install: one missing path makes `git add` add nothing."));
    assert.doesNotMatch(step7, /Don't commit unless the user asks/);
  });
  test("the agent commits only on the owner's yes, on chore/kit-setup; the owner opens and merges the PR", () => {
    assert.ok(step7.includes("**You commit it on a branch**, only on the owner's yes"));
    assert.deepEqual(blocks[1][0], "git switch -c chore/kit-setup");
    assert.deepEqual(blocks[1].at(-1), "git push -u origin chore/kit-setup");
    assert.ok(step7.includes("The owner opens the PR and merges it."));
  });
  // The guard itself: on main with main protected, the owner's commit and
  // push are denied to the agent, and the branch lines are allowed.
  test("the command guard agrees: the owner's lines are denied to the agent on main, the branch lines aren't", () => {
    const dir = path.join(tmp, `r${n++}`);
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    const config = { ...DEFAULTS, protectedBranches: ["main"] };
    const guard = (line) => check(fill(line), dir, false, config);
    assert.match(guard(blocks[0][2])?.reason ?? "", /^That would commit to main\./);
    assert.match(guard(blocks[0][3])?.reason ?? "", /^Never push to main\./);
    assert.equal(guard(blocks[1].join(" && ")), null);
    git(dir, "switch", "-q", "-c", "chore/kit-setup");
    for (const line of blocks[1]) assert.equal(guard(line), null, line);
  });
});
