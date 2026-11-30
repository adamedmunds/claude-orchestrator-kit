// node --test tests/
// scripts/kit-migrate.mjs (orchestrator-kit-migrate): moving a repo from the
// old per-repo kit to the plugin, on copies of the sample-app fixture with
// the old kit installed from the version manifest (legacy-kit.json) as
// install.mjs did. gh is stood in for by a script (ORCH_KIT_GH_SCRIPT).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { loadConfig } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { fillHeading } from "../plugins/orchestrator-kit/scripts/kit-migrate.mjs";
import { legacyKit, legacyPaths, textHash, versionsOf } from "../plugins/orchestrator-kit/scripts/legacy-kit.mjs";
import { changes, commitAll, fixtureRepo, git, kit, plugin, runScript, snapshot, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-migrate-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;

const file = (dir, rel) => path.join(dir, ...rel.split("/"));
const read = (dir, rel) => fs.readFileSync(file(dir, rel), "utf8");
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(file(dir, rel)), { recursive: true });
  fs.writeFileSync(file(dir, rel), text);
};
const json = (dir, rel) => JSON.parse(read(dir, rel));
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

const KIT = legacyKit();
const LATEST = KIT.versions.length - 1;
const OLD_FILES = Object.keys(KIT.versions[LATEST].files).filter((f) => f !== "CLAUDE.workflow.md");
const REMOVED = OLD_FILES.filter((f) => f !== ".claude/settings.json" && f !== "scripts/verify.mjs");

// The old workflow section as an owner pasted and filled it in.
function workflowSection(version) {
  return KIT.contents[KIT.versions[version].files["CLAUDE.workflow.md"]]
    .replace(/^<!--.*-->\n\n?/, "")
    .replaceAll("<main branch>", "main")
    .replace(/^- \*\*Tickets:\*\* .*$/m, "- **Tickets:** GitHub Issues on this repo, via `gh issue`")
    .replace(/^- \*\*Local stack:\*\* .*$/m, "- **Local stack:** none")
    .replace(/^- \*\*Merge style:\*\* .*$/m, "- **Merge style:** `gh pr merge <n> --merge`, never `--squash`")
    .replace(/^(- \*\*Never run:\*\* ).*?(\. Blocked commands)/m, "$1`npm run db:reset`$2")
    .concat("- **Deploys:** Fridays only\n");
}

// A copy of the sample app with the old kit installed as install.mjs did
// (kit version `version`, the last by default): its files copied, verify's
// steps set to the app's tests, the npm scripts added and the workflow
// section pasted into CLAUDE.md, all committed on main.
function oldRepo({ version = LATEST, claude = true } = {}) {
  const dir = fixtureRepo(path.join(tmp, `r${n++}`));
  for (const [rel, hash] of Object.entries(KIT.versions[version].files)) if (rel !== "CLAUDE.workflow.md") write(dir, rel, KIT.contents[hash]);
  write(dir, "scripts/verify.mjs", read(dir, "scripts/verify.mjs").replace(/^const steps = \[\n[\s\S]*?\n\];$/m, 'const steps = [\n  { name: "unit tests", cmd: "npm test", limit: 240 },\n];'));
  const pkg = json(dir, "package.json");
  Object.assign(pkg.scripts, { verify: "node scripts/verify.mjs", "verify:full": "node scripts/verify.mjs --full", wt: "node scripts/worktree.mjs" });
  write(dir, "package.json", `${JSON.stringify(pkg, null, 2)}\n`);
  if (claude) write(dir, "CLAUDE.md", `${read(dir, "CLAUDE.md")}\n${workflowSection(version)}\n## Later\n\nKept.\n`);
  commitAll(dir, "old kit");
  return dir;
}

// A stand-in for gh: prints `prs` as `gh pr list --json` does, or fails.
function gh(prs = [], { exit = 0, out } = {}) {
  const f = path.join(tmp, `gh-${n++}.mjs`);
  const list = prs.map(([number, headRefName]) => ({ number, headRefName }));
  fs.writeFileSync(
    f,
    `const args = process.argv.slice(2).join(" ");
if (!/^pr list --state open --json number,headRefName --limit \\d+$/.test(args)) { console.error("unexpected: " + args); process.exit(9); }
${exit ? `console.error("not logged in"); process.exit(${exit});` : `process.stdout.write(${JSON.stringify(out ?? JSON.stringify(list))});`}\n`,
  );
  return f;
}
const NO_PRS = gh();

function migrate(dir, args = [], { ghScript = NO_PRS, env = {} } = {}) {
  return runScript("kit-migrate.mjs", args, dir, { ORCH_KIT_GH_SCRIPT: ghScript, ...env });
}
const planId = (r) => /^Plan: ([0-9a-f]{16})$/m.exec(r.stdout)?.[1];
// Check, then apply that plan.
function migrated(dir, args = ["--mode", "whole-repo"], opts = {}) {
  const check = migrate(dir, args, opts);
  ok(check);
  const id = planId(check);
  assert.ok(id, check.stdout);
  const r = migrate(dir, ["--apply", "--expect", id, ...args], opts);
  ok(r);
  return { check, r };
}
// Nothing in the repo changed, the branch included.
function untouched(dir, before, branch = "main") {
  assert.deepEqual(changes(before, snapshot(dir)), { added: [], removed: [], changed: [] });
  assert.equal(git(dir, "branch", "--show-current"), branch);
  assert.equal(git(dir, "branch", "--list", "kit-migrate"), "");
}

describe("the version manifest", () => {
  test("has every file the old kit installed, each version's text hashing to its key", () => {
    for (const f of [".claude/hooks/command-guard.mjs", ".claude/hooks/guard-config.json", ".claude/agents/orchestrator.md", ".claude/settings.json", "scripts/worktree.mjs", "scripts/verify.mjs", "CLAUDE.workflow.md"])
      assert.ok(legacyPaths().includes(f), f);
    for (const [hash, text] of Object.entries(KIT.contents)) assert.equal(textHash(text), hash);
    assert.ok(versionsOf(".claude/hooks/implementer-stop.mjs").length > 3, "implementer-stop.mjs changed several times");
  });
  test("is what scripts/build-legacy-kit.mjs builds from this repo's history", (t) => {
    if (spawnSync("git", ["cat-file", "-e", `${KIT.versions[0].commit}^{commit}`], { cwd: kit }).status !== 0) return t.skip("this clone lacks the kit's history (shallow?)");
    const r = spawnSync(process.execPath, [path.join(kit, "scripts", "build-legacy-kit.mjs"), "--check"], { cwd: kit, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  test("template/ and install.mjs are gone: the manifest holds the old kit now", () => {
    assert.ok(!fs.existsSync(path.join(kit, "template")));
    assert.ok(!fs.existsSync(path.join(kit, "install.mjs")));
  });
});

describe("migrate: stops", () => {
  test("while a ticket worktree exists, writing nothing, even with a plan id from before", () => {
    const dir = oldRepo();
    const id = planId(migrate(dir, ["--mode", "whole-repo"]));
    assert.ok(id);
    git(dir, "worktree", "add", "-q", "-b", "feat/abc-1-refunds", path.join(dir, ".claude", "worktrees", "abc-1"));
    const before = snapshot(dir);
    const r = migrate(dir, ["--mode", "whole-repo"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Stopped\. Nothing was written:\n {2}- Ticket worktrees exist:\n.*abc-1 \(feat\/abc-1-refunds\)\n {4}Finish or park those tickets first/);
    assert.equal(planId(r), undefined);
    const a = migrate(dir, ["--apply", "--expect", id, "--mode", "whole-repo"]);
    assert.equal(a.status, 1);
    assert.match(a.stdout, /Ticket worktrees exist/);
    untouched(dir, before);
  });
  test("for a ticket branch's worktree outside the worktrees folder too; another worktree doesn't stop it", () => {
    const dir = oldRepo();
    const other = path.join(tmp, `wt-${n++}`);
    git(dir, "worktree", "add", "-q", "-b", "spike", other);
    const r = migrate(dir);
    ok(r);
    assert.match(r.stdout, /Note: Worktree .* isn't a ticket's, so it doesn't stop the migration\./);
    git(dir, "worktree", "add", "-q", "-b", "feat/abc-2-x", path.join(tmp, `wt-${n++}`));
    const s = migrate(dir);
    assert.equal(s.status, 1);
    assert.match(s.stdout, /Ticket worktrees exist:\n.*\(feat\/abc-2-x\)/);
  });
  test("for any worktree in the worktrees folder, whatever its branch", () => {
    const dir = oldRepo();
    git(dir, "worktree", "add", "-q", "-b", "wip", path.join(dir, ".claude", "worktrees", "scratch"));
    const r = migrate(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Ticket worktrees exist:\n.*scratch \(wip\)/);
  });
  test("when gh can't list the open PRs: it doesn't guess", () => {
    for (const [ghScript, why] of [
      [gh([], { exit: 4 }), "gh exited 4: not logged in"],
      [gh([], { out: "not json" }), "gh's answer wasn't JSON"],
      [gh([], { out: '[{"number":1}]' }), "gh's answer wasn't a list of PRs with a number and a branch"],
    ]) {
      const dir = oldRepo();
      const before = snapshot(dir);
      const r = migrate(dir, [], { ghScript });
      assert.equal(r.status, 1);
      assert.ok(r.stdout.includes(`Couldn't list the open PRs (${why}).`), r.stdout);
      assert.match(r.stdout, /it won't guess/);
      assert.equal(planId(r), undefined);
      untouched(dir, before);
    }
  });
  test("with uncommitted changes to tracked files", () => {
    const dir = oldRepo();
    fs.appendFileSync(file(dir, "src/greet.mjs"), "// wip\n");
    const r = migrate(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Tracked files have uncommitted changes:\n.*src\/greet\.mjs/);
  });
  test("with no old kit, or with the new config already there", () => {
    const plain = fixtureRepo(path.join(tmp, `r${n++}`));
    const r = migrate(plain);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /No old per-repo kit here .* run \/kit-init/);
    const dir = oldRepo();
    write(dir, ".claude/orchestrator-kit.json", "{}\n");
    const s = migrate(dir);
    assert.equal(s.status, 1);
    assert.match(s.stdout, /\.claude\/orchestrator-kit\.json already exists/);
  });
  test("when the branch exists, or would be a ticket branch", () => {
    const dir = oldRepo();
    git(dir, "branch", "kit-migrate");
    assert.match(migrate(dir).stdout, /The branch kit-migrate already exists/);
    assert.match(migrate(dir, ["--branch", "feat/abc-9-migrate"]).stdout, /looks like a ticket branch/);
    assert.match(migrate(dir, ["--branch", "main"]).stdout, /main is a protected branch/);
  });
  test("when .claude/hooks has a guard-like file the kit never shipped", () => {
    const dir = oldRepo();
    write(dir, ".claude/hooks/db-guard.mjs", "// mine\n");
    commitAll(dir, "own guard");
    const r = migrate(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /\.claude\/hooks\/ has db-guard\.mjs, which look like the old kit's guards but aren't files the kit shipped/);
  });
  test("in a linked worktree", () => {
    const dir = oldRepo();
    const wt = path.join(tmp, `wt-${n++}`);
    git(dir, "worktree", "add", "-q", "-b", "other", wt);
    const r = migrate(wt);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is a linked worktree\. Run orchestrator-kit-migrate in the repo's main checkout/);
  });
});

describe("migrate: the check", () => {
  test("lists a hand-made local edit to an old file, with the lines and a recommendation; writes nothing", () => {
    const dir = oldRepo();
    fs.appendFileSync(file(dir, ".claude/hooks/command-rules.mjs"), "// EvoCore: allow pnpm\n");
    const cfg = json(dir, ".claude/hooks/guard-config.json");
    write(dir, ".claude/hooks/guard-config.json", JSON.stringify({ ...cfg, notesDir: "docs/notes/", myKey: 1 }, null, 2));
    commitAll(dir, "local fixes");
    const before = snapshot(dir);
    const r = migrate(dir);
    ok(r);
    assert.match(r.stdout, /installed from kit version 2026-11-24 \(ad170e8\)/);
    assert.match(r.stdout, /\d+\. \.claude\/hooks\/command-rules\.mjs: changed since kit version 2026-11-24 \(ad170e8\)\n[\s\S]*?\n {6}\+ \/\/ EvoCore: allow pnpm\n {5}Recommendation: decide: bring into the plugin, or drop\.\n {5}Why: The plugin's hooks\/command-rules\.mjs doesn't have this change/);
    assert.match(r.stdout, /\.claude\/hooks\/guard-config\.json: notesDir is "docs\/notes\/" \(the kit's was "docs\/agents\/"\)\n {5}Recommendation: keep as repo config\.\n {5}Why: It is carried into \.claude\/orchestrator-kit\.json as it is\./);
    assert.match(r.stdout, /guard-config\.json: myKey is 1 \(not a kit key\)\n {5}Recommendation: decide: keep as repo config, or drop\./);
    assert.match(r.stdout, /scripts\/verify\.mjs: changed since .*\n[\s\S]*?Recommendation: keep as repo config\./);
    assert.match(r.stdout, /unchanged: .*\.claude\/agents\/orchestrator\.md/);
    assert.doesNotMatch(r.stdout, /command-guard\.mjs: changed/);
    untouched(dir, before);
  });
  test("a change the plugin already has is recommended for dropping", () => {
    const dir = oldRepo();
    const line = read(path.join(plugin, "hooks"), "config.mjs").split("\n").find((l) => l.includes("legacyPrs"));
    fs.appendFileSync(file(dir, ".claude/hooks/config.mjs"), `${line}\n`);
    commitAll(dir, "backport");
    assert.match(migrate(dir).stdout, /config\.mjs: changed since[\s\S]*?Recommendation: drop\.\n {5}Why: The plugin's hooks\/config\.mjs already has this change/);
  });
  test("tells which kit version an older install came from, and a CRLF checkout isn't a change", () => {
    const dir = oldRepo({ version: 0 });
    const f = file(dir, ".claude/hooks/command-guard.mjs");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/\n/g, "\r\n"));
    commitAll(dir, "crlf");
    const r = migrate(dir);
    ok(r);
    assert.match(r.stdout, /installed from kit version 2026-11-23 \(82ac20e\)/);
    assert.match(r.stdout, /unchanged: .*\.claude\/hooks\/command-guard\.mjs/);
  });
  test("names the CLAUDE.md facts it carries, those never filled in, and those it can't place", () => {
    const r = migrate(oldRepo());
    ok(r);
    assert.match(r.stdout, /carry: Tickets -> \.claude\/orchestrator-kit\/project\.md, "Tracker": GitHub Issues on this repo, via `gh issue`/);
    assert.match(r.stdout, /carry: Local stack -> \.claude\/skills\/verify-app\/SKILL\.md, "Local stack start" \(a draft: \/kit-verify-guide proves it\): none/);
    assert.match(r.stdout, /carry: Never run -> .*"Never run": `npm run db:reset`\.\n/);
    assert.match(r.stdout, /never filled in there, so nothing to carry: .*Test account/);
    assert.match(r.stdout, /not carried \(no place for it yet; decide where it goes\): Deploys: Fridays only/);
    assert.doesNotMatch(r.stdout, /other text that isn't the kit's/);
    assert.match(r.stdout, /CLAUDE\.md itself is not edited/);
  });
  test("a fact with a placeholder still in it isn't carried", () => {
    const dir = oldRepo();
    write(dir, "CLAUDE.md", read(dir, "CLAUDE.md").replace(/^- \*\*Dev server:\*\* .*$/m, "- **Dev server:** `npm run dev -- -p <port>` on <the port, e.g. 3001>"));
    commitAll(dir, "half filled");
    const r = migrate(dir);
    ok(r);
    assert.match(r.stdout, /never filled in there, so nothing to carry: .*Dev server/);
    assert.doesNotMatch(r.stdout, /carry: Dev server/);
  });
  test("shows the plan: the new config, each removal and each settings change", () => {
    const r = migrate(oldRepo(), ["--mode", "whole-repo"], { ghScript: gh([[12, "feat/abc-12-x"]]) });
    ok(r);
    assert.match(r.stdout, /legacyPrs: #12 feat\/abc-12-x/);
    for (const f of REMOVED) assert.match(r.stdout, new RegExp(`^ {2}remove {2}${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(r.stdout, /drops the SubagentStop hook running \.claude\/hooks\/implementer-stop\.mjs/);
    assert.match(r.stdout, /drops modelSettings\["claude-fable-5-2"\]/);
    assert.match(r.stdout, /-\s+"wt": "node scripts\/worktree\.mjs"/);
    assert.match(r.stdout, /To make exactly these changes: orchestrator-kit-migrate --apply --expect [0-9a-f]{16} --mode whole-repo --proof-pages local\n/);
  });
});

describe("migrate: --apply", () => {
  test("converts the config: the old keys and values, plus the new ones and the open PRs", () => {
    const dir = oldRepo();
    const old = json(dir, ".claude/hooks/guard-config.json");
    migrated(dir, ["--mode", "whole-repo", "--proof-pages", "publish"], { ghScript: gh([[12, "feat/abc-12-x"], [3, "fix/thing"]]) });
    const config = json(dir, ".claude/orchestrator-kit.json");
    assert.deepEqual(config, {
      ...old,
      conflictingPlugins: ["superpowers@claude-plugins-official"],
      acceptance: true,
      proofPages: "publish",
      legacyPrs: [
        { number: 3, branch: "fix/thing" },
        { number: 12, branch: "feat/abc-12-x" },
      ],
    });
    assert.deepEqual(Object.keys(config).slice(0, Object.keys(old).length), Object.keys(old));
    assert.doesNotThrow(() => loadConfig(dir));
    assert.equal(git(dir, "branch", "--show-current"), "kit-migrate");
  });
  test("removes the old copies and their wiring; keeps verify, the .env rules and the notes folder", () => {
    const dir = oldRepo();
    write(dir, "docs/agents/runs/board.md", "board\n");
    const deny = json(dir, ".claude/settings.json").permissions.deny;
    migrated(dir);
    for (const f of REMOVED) assert.ok(!fs.existsSync(file(dir, f)), `${f} is still there`);
    assert.ok(!fs.existsSync(file(dir, ".claude/hooks")));
    assert.ok(!fs.existsSync(file(dir, ".claude/agents")));
    const settings = json(dir, ".claude/settings.json");
    assert.equal(settings.hooks, undefined);
    assert.equal(settings.modelSettings, undefined);
    assert.deepEqual(settings.permissions.deny, deny);
    assert.equal(settings.enabledPlugins["superpowers@claude-plugins-official"], false); // whole repo: stays here
    const pkg = json(dir, "package.json");
    assert.equal(pkg.scripts.wt, undefined);
    assert.equal(pkg.scripts.verify, "node scripts/verify.mjs");
    assert.match(read(dir, "scripts/verify.mjs"), /\{ name: "unit tests", cmd: "npm test", limit: 240 \}/);
    assert.equal(read(dir, "docs/agents/runs/board.md"), "board\n");
    // What's new, by kit-init.
    for (const f of [".claude/orchestrator-kit/project.md", ".claude/skills/verify-app/SKILL.md", "acceptance/_kit/ac.ts"]) assert.ok(fs.existsSync(file(dir, f)), f);
    assert.equal(pkg.scripts.acceptance, "playwright test --config acceptance/playwright.config.ts");
  });
  test("just for me: the conflicting plugin's switch moves to settings.local.json, and the old wiring there goes too", () => {
    const dir = oldRepo();
    write(dir, ".claude/settings.local.json", JSON.stringify({ hooks: json(dir, ".claude/settings.json").hooks, theme: "dark" }));
    migrated(dir, ["--mode", "just-me"]);
    assert.equal(json(dir, ".claude/settings.json").enabledPlugins, undefined);
    const local = json(dir, ".claude/settings.local.json");
    assert.deepEqual(local, { theme: "dark", enabledPlugins: { "superpowers@claude-plugins-official": false } });
    assert.match(read(dir, ".git/info/exclude"), /^\/\.claude\/orchestrator-kit\.json$/m);
    // The commit leaves this machine's files out.
    ok(migrate(dir, ["commit"]));
    const committed = git(dir, "show", "--name-only", "--format=", "HEAD");
    assert.doesNotMatch(committed, /settings\.local\.json|orchestrator-kit\.json|orchestrator-kit\/project\.md/);
    assert.match(committed, /\.claude\/settings\.json/);
  });
  test("carries the CLAUDE.md facts into the project file, and into the guide as drafts; leaves CLAUDE.md untouched", () => {
    const dir = oldRepo();
    const claude = read(dir, "CLAUDE.md");
    migrated(dir);
    const project = read(dir, ".claude/orchestrator-kit/project.md");
    assert.match(project, /## Tracker\n\nGitHub Issues on this repo, via `gh issue`\n/);
    assert.match(project, /## Merge style\n\n`gh pr merge <n> --merge`, never `--squash`\n/);
    assert.match(project, /## Never run\n\n`npm run db:reset`\.\n/);
    assert.match(project, /## Notes folder\n\n`docs\/agents\/` \(`notesDir` in `\.claude\/orchestrator-kit\.json`\)\n/);
    assert.match(project, /## Owner-only checks\n\n<fill in>\n/);
    const guide = read(dir, ".claude/skills/verify-app/SKILL.md");
    assert.match(guide, /### Local stack start\n\nFrom the old CLAUDE\.md workflow section, not proven yet: none\n\n<fill in>\n/);
    assert.equal(read(dir, "CLAUDE.md"), claude);
  });
  test("refuses without the owner's plan id, with a wrong one, or once anything changed; nothing written", () => {
    const dir = oldRepo();
    const check = migrate(dir, ["--mode", "whole-repo"]);
    const id = planId(check);
    const before = snapshot(dir);
    const tries = [
      [["--apply", "--mode", "whole-repo"], /--apply needs --expect <plan id>/],
      [["--apply", "--expect", "0123456789abcdef", "--mode", "whole-repo"], /Refusing to migrate: something changed since the check/],
      [["--apply", "--expect", id, "--mode", "just-me"], /Refusing to migrate/],
      [["--apply", "--expect", id, "--mode", "whole-repo", "--proof-pages", "publish"], /Refusing to migrate/],
      [["--expect", id], /--expect goes with --apply/],
    ];
    for (const [args, msg] of tries) {
      const r = migrate(dir, args);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, msg);
    }
    // An open PR that appeared since the check.
    assert.match(migrate(dir, ["--apply", "--expect", id, "--mode", "whole-repo"], { ghScript: gh([[5, "feat/abc-5-y"]]) }).stderr, /Refusing to migrate/);
    untouched(dir, before);
    // A file changed since the check.
    fs.appendFileSync(file(dir, ".claude/agents/reviewer.md"), "\nlocal note\n");
    commitAll(dir, "note");
    const after = snapshot(dir);
    assert.match(migrate(dir, ["--apply", "--expect", id, "--mode", "whole-repo"]).stderr, /Refusing to migrate/);
    untouched(dir, after);
  });
  test("refuses another mode even when only kit-init would see the difference", () => {
    const dir = oldRepo();
    const s = json(dir, ".claude/settings.json");
    delete s.enabledPlugins;
    write(dir, ".claude/settings.json", JSON.stringify(s, null, 2));
    commitAll(dir, "no plugin switch");
    const id = planId(migrate(dir, ["--mode", "just-me"]));
    const before = snapshot(dir);
    const r = migrate(dir, ["--apply", "--expect", id, "--mode", "whole-repo"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to migrate/);
    untouched(dir, before);
  });
  test("refuses when a file git doesn't track changed since the check", () => {
    const dir = oldRepo();
    write(dir, ".claude/settings.orchestrator.json", read(dir, ".claude/settings.json"));
    const id = planId(migrate(dir, ["--mode", "whole-repo"]));
    fs.appendFileSync(file(dir, ".claude/settings.orchestrator.json"), "\n");
    const before = snapshot(dir);
    const r = migrate(dir, ["--apply", "--expect", id, "--mode", "whole-repo"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to migrate/);
    untouched(dir, before);
  });
  test("backs up a removed file git can't restore", () => {
    const dir = oldRepo();
    write(dir, ".claude/settings.orchestrator.json", read(dir, ".claude/settings.json")); // install.mjs's side file, never committed
    const { r } = migrated(dir);
    assert.ok(!fs.existsSync(file(dir, ".claude/settings.orchestrator.json")));
    const m = /removed \.claude\/settings\.orchestrator\.json \(backup: (.+)\)/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.ok(fs.existsSync(m[1]));
  });
});

describe("migrate: CLAUDE.md", () => {
  test("claude-md shows the exact removal and changes nothing; refuses before --apply and without the id", () => {
    const dir = oldRepo();
    const claude = read(dir, "CLAUDE.md");
    const early = migrate(dir, ["claude-md"]);
    assert.equal(early.status, 1);
    assert.match(early.stderr, /Run the migration first/);
    migrated(dir);
    const r = migrate(dir, ["claude-md"]);
    ok(r);
    assert.match(r.stdout, /^- ## Agent workflow$/m);
    assert.match(r.stdout, /^- - \*\*Deploys:\*\* Fridays only$/m);
    assert.doesNotMatch(r.stdout, /^- ## Later$/m);
    const id = /--apply --expect ([0-9a-f]{16})/.exec(r.stdout)[1];
    assert.equal(read(dir, "CLAUDE.md"), claude);
    for (const args of [["claude-md", "--apply"], ["claude-md", "--apply", "--expect", "0123456789abcdef"]]) {
      assert.equal(migrate(dir, args).status, 1);
      assert.equal(read(dir, "CLAUDE.md"), claude);
    }
    ok(migrate(dir, ["claude-md", "--apply", "--expect", id]));
    const now = read(dir, "CLAUDE.md");
    assert.doesNotMatch(now, /Agent workflow/);
    assert.match(now, /## Conventions\n[\s\S]*Conventional commit messages\.\n\n## Later\n\nKept\.\n$/);
    // Committed with the migration.
    ok(migrate(dir, ["commit"]));
    assert.match(git(dir, "show", "--stat", "HEAD"), /CLAUDE\.md/);
  });
  test("a section in CLAUDE.local.md is removed there on the yes, but never committed", () => {
    const dir = oldRepo({ claude: false });
    write(dir, "CLAUDE.local.md", `# Mine\n\n${workflowSection(LATEST)}`);
    migrated(dir);
    const r = migrate(dir, ["claude-md"]);
    assert.match(r.stdout, /The old workflow section in CLAUDE\.local\.md/);
    ok(migrate(dir, ["claude-md", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(r.stdout)[1]]));
    assert.equal(read(dir, "CLAUDE.local.md"), "# Mine\n");
    ok(migrate(dir, ["commit"]));
    assert.doesNotMatch(git(dir, "show", "--name-only", "--format=", "HEAD"), /CLAUDE/);
  });
});

describe("migrate: commit, the doctor and rolling back", () => {
  // The doctor's checks, with Playwright stood in for (as the doctor tests do).
  const machine = path.join(tmp, "claude-config");
  fs.mkdirSync(machine);
  assert.equal(runScript("machine-setup.mjs", ["--apply"], tmp, { CLAUDE_CONFIG_DIR: machine }).status, 0);
  {
    const f = path.join(machine, "settings.json");
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), enabledPlugins: { "orchestrator-kit@orchestrator-kit": true } }));
  }
  function fakePlaywright(dir) {
    const nm = path.join(dir, "node_modules");
    const pkg = (name, files) => {
      fs.mkdirSync(path.join(nm, name), { recursive: true });
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(nm, name, f), text);
    };
    pkg("@playwright/test", { "package.json": JSON.stringify({ name: "@playwright/test", version: "1.99.0", main: "index.js" }), "index.js": 'module.exports = require("playwright");\n' });
    pkg("playwright", { "package.json": JSON.stringify({ name: "playwright", version: "1.99.0", main: "index.js" }), "index.js": "module.exports = {};\n" });
    pkg("playwright-core", {
      "package.json": JSON.stringify({ name: "playwright-core", version: "1.99.0", main: "index.js" }),
      "index.js": "module.exports = { chromium: { launch: async () => ({ close: async () => {} }) } };\n",
    });
    const pj = json(dir, "package.json");
    write(dir, "package.json", `${JSON.stringify({ ...pj, devDependencies: { "@playwright/test": "^1.99.0" } }, null, 2)}\n`);
    write(dir, ".gitignore", `${fs.existsSync(file(dir, ".gitignore")) ? read(dir, ".gitignore") : ""}node_modules/\n`);
  }
  // The rest of the project file and the guide filled in, as the skill's
  // later steps do.
  function fillRest(dir) {
    const p = ".claude/orchestrator-kit/project.md";
    write(dir, p, read(dir, p).replaceAll("<fill in>", "none"));
    const g = ".claude/skills/verify-app";
    let skill = read(dir, `${g}/SKILL.md`).replace(/^From the old CLAUDE\.md workflow section, not proven yet: .*\n\n/gm, "").replaceAll("<fill in>", "none");
    skill = skill.replace("## Health check\n\nnone", "## Health check\n\n`curl -fsS http://localhost:3100/health` returns `ok`");
    write(dir, `${g}/SKILL.md`, skill);
    write(
      dir,
      `${g}/features/greeting.md`,
      "# Greeting\n\n## Sub-features\n\n- Greets by name.\n\n## How to get to it (user's view)\n\n- `src/greet.mjs`.\n\n## Driving it\n\n- Call `greet(\"Ada\")`.\n\n## Gotchas\n\n- None.\n",
    );
    write(dir, `${g}/features/README.md`, read(dir, `${g}/features/README.md`).replace(/^- \[Example feature\].*$/m, "- [Greeting](./greeting.md): the greeting."));
  }
  const doctor = (dir) => {
    const r = runScript("doctor.mjs", [], dir, { CLAUDE_CONFIG_DIR: machine });
    return { ...r, fails: [...r.stdout.matchAll(/^FAIL {2}(.+?):/gm)].map((m) => m[1]) };
  };
  // The command guard as Claude Code runs it: "deny" or "allow".
  const pushToMain = (dir) => {
    const r = spawnSync(process.execPath, [path.join(plugin, "hooks", "command-guard.mjs")], {
      input: JSON.stringify({ session_id: "t", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push origin main" }, cwd: dir }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
  };

  test("one commit on the branch with only the migration's files; the doctor passes once merged; reverting brings the old setup back and the plugin goes quiet", () => {
    const dir = oldRepo();
    const oldTree = snapshot(dir);
    assert.equal(pushToMain(dir), "allow"); // the plugin is quiet in an old-kit repo
    migrated(dir);
    fillRest(dir);
    fakePlaywright(dir);
    write(dir, "notes.txt", "mine, not the migration's\n");
    const c = migrate(dir, ["commit"]);
    ok(c);
    assert.match(c.stdout, /Committed the migration as [0-9a-f]{7} on kit-migrate\./);
    assert.match(c.stdout, /Not in the commit \(check none of it belongs there\):\n.*notes\.txt/);
    assert.match(c.stdout, /The PR is the owner's to open/);
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "1");
    const files = git(dir, "show", "--name-status", "--format=", "HEAD").split("\n");
    assert.ok(files.some((l) => /^R\d*\t\.claude\/hooks\/guard-config\.json\t\.claude\/orchestrator-kit\.json$/.test(l) || l === "A\t.claude/orchestrator-kit.json"), files.join("\n"));
    for (const f of REMOVED.filter((x) => x !== ".claude/hooks/guard-config.json")) assert.ok(files.includes(`D\t${f}`), f);
    assert.ok(!files.some((l) => /notes\.txt|node_modules|CLAUDE\.md/.test(l)), files.join("\n"));
    assert.equal(pushToMain(dir), "deny"); // the plugin is on

    // Before the merge only the "on base branch" checks fail.
    assert.deepEqual(doctor(dir).fails.sort(), ["Acceptance library on base branch", "Verification guide on base branch"]);
    // The PR merged.
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "kit-migrate");
    const d = doctor(dir);
    assert.equal(d.status, 0, d.stdout + d.stderr);
    assert.deepEqual(d.fails, []);

    // Rolling back: revert the migration commit.
    git(dir, "revert", "--no-edit", "HEAD");
    assert.ok(!fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
    const now = snapshot(dir);
    for (const f of [...OLD_FILES, "CLAUDE.md", "package.json"]) assert.ok(now[f]?.equals(oldTree[f]), `${f} isn't back as it was`);
    assert.equal(pushToMain(dir), "allow");
  });
  test("commit refuses off the migration's branch, or with no migration", () => {
    const dir = oldRepo();
    assert.match(migrate(dir, ["commit"]).stderr, /No migration to commit here/);
    migrated(dir);
    git(dir, "switch", "-q", "main");
    const r = migrate(dir, ["commit"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /The migration is on kit-migrate, but main is checked out/);
  });
});

describe("fillHeading", () => {
  const text = "## A\n\n<fill in>\n\nExample: x.\n\n## B\n\n<fill in>\n";
  test("fills the heading's placeholder, or puts a draft above it, and nothing else", () => {
    assert.equal(fillHeading(text, "B", "b"), "## A\n\n<fill in>\n\nExample: x.\n\n## B\n\nb\n");
    assert.equal(fillHeading(text, "A", "a", { draft: true }), "## A\n\nFrom the old CLAUDE.md workflow section, not proven yet: a\n\n<fill in>\n\nExample: x.\n\n## B\n\n<fill in>\n");
    assert.equal(fillHeading("## A\n\ndone\n", "A", "a"), "## A\n\ndone\n");
    assert.equal(fillHeading(text, "C", "c"), text);
  });
});
