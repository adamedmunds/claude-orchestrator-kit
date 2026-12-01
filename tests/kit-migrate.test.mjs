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
import { diffHunks, fillHeading, pluginHasChange, reinsertSection, sectionPlace, settingsCommands, undoJson, undoSteps } from "../plugins/orchestrator-kit/scripts/kit-migrate.mjs";
import { lineDiff } from "../plugins/orchestrator-kit/scripts/kit-lib.mjs";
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

// A stand-in for gh: prints `prs` ([number, branch, fromFork]) as `gh pr
// list --json` does, or fails.
function gh(prs = [], { exit = 0, out } = {}) {
  const f = path.join(tmp, `gh-${n++}.mjs`);
  const list = prs.map(([number, headRefName, fork = false]) => ({ number, headRefName, isCrossRepository: fork }));
  fs.writeFileSync(
    f,
    `const args = process.argv.slice(2).join(" ");
if (!/^pr list --state open --json number,headRefName,isCrossRepository --limit \\d+$/.test(args)) { console.error("unexpected: " + args); process.exit(9); }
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
// The commit as the skill makes it: shown, then made with its id.
function commitIt(dir) {
  const show = migrate(dir, ["commit"]);
  ok(show);
  const id = /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)?.[1];
  assert.ok(id, show.stdout);
  const r = migrate(dir, ["commit", "--apply", "--expect", id]);
  ok(r);
  return { show, r };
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
  test("at check time, on anything kit-init would refuse later (an acceptance file where its folder goes)", () => {
    const dir = oldRepo();
    write(dir, "acceptance", "the owner's notes file, called acceptance\n");
    const before = snapshot(dir);
    const r = migrate(dir, ["--mode", "whole-repo"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Stopped\. Nothing was written:\n[\s\S]*- acceptance exists but isn't a folder, so the acceptance library can't go there/);
    assert.equal(planId(r), undefined);
    untouched(dir, before);
  });
  test("at check time, on a file where one of the new files' folders goes", () => {
    const dir = oldRepo();
    write(dir, ".claude/orchestrator-kit", "a file, where the project file's folder goes\n");
    const r = migrate(dir, ["--mode", "whole-repo"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /- \.claude\/orchestrator-kit is a file, but \.claude\/orchestrator-kit\/project\.md goes in a folder of that name/);
    assert.equal(planId(r), undefined);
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
  test("a change the plugin already has, with the same lines around it, is recommended for dropping", () => {
    // The plugin dropped this early return too, at the same place.
    const dir = oldRepo();
    const f = ".claude/hooks/command-rules.mjs";
    const line = "  if (!protectedBranches.length) return null;\n";
    assert.ok(read(dir, f).includes(line));
    write(dir, f, read(dir, f).replace(line, ""));
    commitAll(dir, "backport");
    const r = migrate(dir);
    assert.match(r.stdout, /command-rules\.mjs: changed since[\s\S]*?- {3}if \(!protectedBranches\.length\) return null;[\s\S]*?Recommendation: drop\.\n {5}Why: The plugin's hooks\/command-rules\.mjs already has this change, with the same lines around it/);
  });
  test("a line the plugin has somewhere else isn't a change it has: decide", () => {
    const dir = oldRepo();
    // An early return that switches off the squash rule; `return null;` is all over the plugin's file.
    const f = ".claude/hooks/command-rules.mjs";
    const lines = read(dir, f).split("\n");
    const at = lines.findIndex((l) => /const squash = w\.some\(/.test(l));
    assert.ok(at > 0);
    lines.splice(at, 0, "      return null;");
    write(dir, f, lines.join("\n"));
    // A line the plugin's stop gate has, put somewhere it doesn't.
    const s = ".claude/hooks/implementer-stop.mjs";
    const sl = read(dir, s).split("\n");
    sl.splice(sl.findIndex((l) => /^\s*try \{\s*$/.test(l)) + 1, 0, "    process.exit(0);");
    write(dir, s, sl.join("\n"));
    assert.ok(read(path.join(plugin, "hooks"), "implementer-stop.mjs").includes("process.exit(0);"));
    commitAll(dir, "local fixes");
    const r = migrate(dir);
    for (const name of ["command-rules", "implementer-stop"])
      assert.match(r.stdout, new RegExp(`${name}\\.mjs: changed since[\\s\\S]*?Recommendation: decide: bring into the plugin, or drop\\.\\n {5}Why: The plugin's hooks/${name}\\.mjs doesn't have this change as it is here`));
    assert.doesNotMatch(r.stdout, /Recommendation: drop/);
  });
  test("a changed value in the kit's own settings entries is a local change of its own", () => {
    const dir = oldRepo();
    const s = json(dir, ".claude/settings.json");
    s.hooks.SubagentStop[0].hooks[0].timeout = 2400;
    s.modelSettings["claude-fable-5-2"].effortLevel = "max";
    write(dir, ".claude/settings.json", JSON.stringify(s, null, 2));
    commitAll(dir, "longer stop gate");
    const r = migrate(dir);
    ok(r);
    assert.match(
      r.stdout,
      /\d+\. \.claude\/settings\.json: the SubagentStop hook running \.claude\/hooks\/implementer-stop\.mjs has timeout 2400 \(the kit's was 1200\)\n {5}Recommendation: decide: bring into the plugin, or drop\.\n {5}Why: The plugin's hooks\/hooks\.json wires this hook now \(timeout 1200\), and the migration removes the repo's wiring\./,
    );
    assert.match(r.stdout, /\d+\. \.claude\/settings\.json: modelSettings\["claude-fable-5-2"\] is \{"effortLevel":"max"\} \(the kit's was \{"effortLevel":"high"\}\)\n {5}Recommendation: decide/);
  });
  test("the repo's own hook that imports a kit module the migration removes is flagged", () => {
    const dir = oldRepo();
    write(dir, ".claude/hooks/notify-on-edit.mjs", 'import { loadConfig } from "./config.mjs";\nimport { mainRoot } from "./worktrees.mjs";\n');
    const s = json(dir, ".claude/settings.json");
    s.hooks.PostToolUse = [{ matcher: "Edit", hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/notify-on-edit.mjs"' }] }];
    write(dir, ".claude/settings.json", JSON.stringify(s, null, 2));
    commitAll(dir, "own hook");
    const r = migrate(dir);
    ok(r);
    assert.match(
      r.stdout,
      /\.claude\/hooks\/notify-on-edit\.mjs: the repo's own hook, kept, imports \.\/config\.mjs, \.\/worktrees\.mjs, which the migration removes\n {5}Recommendation: decide: bring into the plugin, or drop\.\n {5}Why: Once config\.mjs, worktrees\.mjs are gone the hook fails to load, and \.claude\/settings\.json still runs it/,
    );
  });
  test("an old section under another heading is pointed out, not silently missed", () => {
    const dir = oldRepo({ claude: false });
    write(dir, "CLAUDE.md", `${read(dir, "CLAUDE.md")}\n${workflowSection(LATEST).replace("## Agent workflow", "## Agent Workflow (orchestrator)")}`);
    commitAll(dir, "renamed heading");
    const r = migrate(dir);
    ok(r);
    assert.match(r.stdout, /Old workflow section: not found under a "## Agent workflow" heading, so nothing is carried from it\. These headings look like it:\n {2}CLAUDE\.md:\d+: ## Agent Workflow \(orchestrator\)\n {2}CLAUDE\.md:\d+: ### Agent workflow facts\n {2}Ask the owner/);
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
  test("a tie between versions goes to the earliest", () => {
    // With the stop gate edited, the last two versions (they differ only in
    // the stop gate) match every other file alike.
    const dir = oldRepo();
    fs.appendFileSync(file(dir, ".claude/hooks/implementer-stop.mjs"), "// mine\n");
    commitAll(dir, "edit");
    assert.match(migrate(dir).stdout, /installed from kit version 2026-11-24 \(99b6335\)/);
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
  test("shows the plan: the new config, each removal and each settings change; PRs from forks are left out", () => {
    const r = migrate(oldRepo(), ["--mode", "whole-repo"], { ghScript: gh([[12, "feat/abc-12-x"], [9, "main", true]]) });
    ok(r);
    assert.match(r.stdout, /legacyPrs: #12 feat\/abc-12-x\n {10}left out, as PRs from forks \(no push to this repo reaches their branches\): #9 main\n/);
    assert.doesNotMatch(r.stdout, /"number": 9/);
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
    assert.match(read(dir, ".claude/orchestrator-kit.json"), /"protectedBranches": \["main"\]/); // short lists stay on one line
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
    // The commit leaves this machine's files out, without listing them as left out.
    const { show } = commitIt(dir);
    assert.doesNotMatch(show.stdout, /orchestrator-kit\.json|orchestrator-kit\/project\.md/);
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
    const m = /removed \.claude\/settings\.orchestrator\.json \(copy: (.+)\)/.exec(r.stdout);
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
    const { show } = commitIt(dir);
    assert.match(show.stdout, /^ {2}change {2}CLAUDE\.md$/m);
    assert.match(git(dir, "show", "--stat", "HEAD"), /CLAUDE\.md/);
  });
  test("a section in CLAUDE.local.md is removed there on the yes, kept as a copy first, and never committed", () => {
    const dir = oldRepo({ claude: false });
    const original = `# Mine\n\n${workflowSection(LATEST)}`;
    write(dir, "CLAUDE.local.md", original);
    migrated(dir);
    const r = migrate(dir, ["claude-md"]);
    assert.match(r.stdout, /The old workflow section in CLAUDE\.local\.md/);
    assert.match(r.stdout, /git doesn't track CLAUDE\.local\.md, so the change isn't committed: a copy of the file as it is now is kept first/);
    const a = migrate(dir, ["claude-md", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(r.stdout)[1]]);
    ok(a);
    assert.equal(read(dir, "CLAUDE.local.md"), "# Mine\n");
    const copy = /A copy of it as it was is in (.+); rollback puts it back\./.exec(a.stdout)?.[1];
    assert.ok(copy, a.stdout);
    assert.equal(fs.readFileSync(copy, "utf8"), original);
    assert.doesNotMatch(a.stdout, /commit includes it/);
    commitIt(dir);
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
    // The owner's untracked spike, there before the migration, in a folder it fills.
    write(dir, "acceptance/my-spike.spec.ts", "// mine\n");
    migrated(dir);
    fillRest(dir);
    fakePlaywright(dir);
    write(dir, "notes.txt", "mine, not the migration's\n");
    write(dir, "acceptance/.results/acceptance-results.json", "{}\n"); // the library's output, which git ignores
    const { show, r: c } = commitIt(dir);
    assert.match(show.stdout, /^ {2}add {5}\.claude\/skills\/verify-app\/features\/greeting\.md$/m); // made after --apply, by the guide step
    assert.match(show.stdout, /Untracked files that were there before the migration \(yours\):\n {4}acceptance\/my-spike\.spec\.ts/);
    assert.doesNotMatch(show.stdout, /^ {2}add {5}acceptance\/my-spike/m);
    assert.match(c.stdout, /Committed the migration as [0-9a-f]{7} on kit-migrate\./);
    assert.match(c.stdout, /Not in the commit \(check none of it belongs there\):\n[\s\S]*acceptance\/my-spike\.spec\.ts/);
    assert.match(c.stdout, /The PR is the owner's to open/);
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "1");
    const files = git(dir, "show", "--name-status", "--format=", "HEAD").split("\n");
    assert.ok(files.some((l) => /^R\d*\t\.claude\/hooks\/guard-config\.json\t\.claude\/orchestrator-kit\.json$/.test(l) || l === "A\t.claude/orchestrator-kit.json"), files.join("\n"));
    for (const f of REMOVED.filter((x) => x !== ".claude/hooks/guard-config.json")) assert.ok(files.includes(`D\t${f}`), f);
    for (const f of ["acceptance/_kit/ac.ts", ".claude/skills/verify-app/features/greeting.md", "package.json"]) assert.ok(files.some((l) => l.endsWith(`\t${f}`)), f);
    assert.ok(!files.some((l) => /notes\.txt|node_modules|CLAUDE\.md|my-spike|\.results/.test(l)), files.join("\n"));
    assert.equal(pushToMain(dir), "deny"); // the plugin is on

    // Before the merge only the "on base branch" checks fail.
    assert.deepEqual(doctor(dir).fails.sort(), ["Acceptance library on base branch", "Verification guide on base branch"]);
    // The PR merged.
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "kit-migrate");
    const d = doctor(dir);
    assert.equal(d.status, 0, d.stdout + d.stderr);
    assert.deepEqual(d.fails, []);

    // Rolling back (whole repo): a plain revert of the migration commit is enough.
    git(dir, "revert", "--no-edit", "HEAD");
    assert.ok(!fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
    const now = snapshot(dir);
    for (const f of [...OLD_FILES, "CLAUDE.md", "package.json"]) assert.ok(now[f]?.equals(oldTree[f]), `${f} isn't back as it was`);
    assert.equal(read(dir, "acceptance/my-spike.spec.ts"), "// mine\n");
    assert.equal(pushToMain(dir), "allow");
  });
  test("just for me: rollback reverts the commit, removes the config and project file, and puts back what git never had", () => {
    const dir = oldRepo({ claude: false });
    const localSettings = '{\n    "env": { "API_TOKEN": "x" }\n}\n';
    write(dir, ".claude/settings.local.json", localSettings);
    const local = `# Mine\n\n${workflowSection(LATEST)}`;
    write(dir, "CLAUDE.local.md", local);
    const oldTree = snapshot(dir);
    migrated(dir, ["--mode", "just-me"]);
    const cm = migrate(dir, ["claude-md"]);
    ok(migrate(dir, ["claude-md", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(cm.stdout)[1]]));
    commitIt(dir);
    git(dir, "switch", "-q", "main");
    // Not merged yet: the commit isn't in main's history.
    assert.match(migrate(dir, ["rollback"]).stderr, /The migration's commit [0-9a-f]{7} isn't in this branch's history/);
    git(dir, "merge", "-q", "--no-ff", "-m", "merge the migration", "kit-migrate");
    assert.equal(pushToMain(dir), "deny");
    // A plain revert would leave the config: the plugin stays on.
    const show = migrate(dir, ["rollback"]);
    ok(show);
    assert.match(show.stdout, /1\. create the branch kit-migrate-rollback from main, and revert the migration's commit [0-9a-f]{7} there/);
    assert.match(show.stdout, /delete \.claude\/orchestrator-kit\.json: this machine's, never committed; as the migration left it/);
    assert.match(show.stdout, /delete \.claude\/orchestrator-kit\/project\.md: this machine's, never committed; as the migration left it/);
    assert.match(show.stdout, /rewrite \.claude\/settings\.local\.json: unchanged since the migration; put back as it was before it/);
    assert.match(show.stdout, /rewrite CLAUDE\.local\.md: unchanged since the migration; the old workflow section is put back/);
    assert.match(show.stdout, /a copy of it as it is now goes in .*orchestrator-kit-backups/);
    const id = /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1];
    assert.ok(fs.existsSync(file(dir, ".claude/orchestrator-kit.json")), "the show changed nothing");
    for (const args of [["rollback", "--apply"], ["rollback", "--apply", "--expect", "0123456789abcdef"]]) {
      assert.equal(migrate(dir, args).status, 1);
      assert.ok(fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
    }
    ok(migrate(dir, ["rollback", "--apply", "--expect", id]));
    assert.equal(git(dir, "branch", "--show-current"), "kit-migrate-rollback");
    assert.ok(!fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
    assert.ok(!fs.existsSync(file(dir, ".claude/orchestrator-kit")));
    const now = snapshot(dir);
    for (const f of [...OLD_FILES, "CLAUDE.md", "CLAUDE.local.md", ".claude/settings.local.json", "package.json"]) assert.ok(now[f]?.equals(oldTree[f]), `${f} isn't back as it was`);
    assert.equal(pushToMain(dir), "allow"); // the plugin is quiet; the old kit's hooks are back
  });
  // A just-for-me migration, committed and merged, then weeks of use: new
  // approvals in settings.local.json, a new section in CLAUDE.local.md, the
  // project file filled in, a new blocked command in the config.
  function usedForWeeks() {
    const dir = oldRepo({ claude: false });
    write(dir, ".gitignore", "CLAUDE.local.md\n.claude/settings.local.json\n");
    commitAll(dir, "ignore this machine's files");
    write(dir, ".claude/settings.local.json", `${JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }, null, 2)}\n`);
    write(dir, "CLAUDE.local.md", `# Local\n\n${workflowSection(LATEST)}`);
    migrated(dir, ["--mode", "just-me"]);
    const cm = migrate(dir, ["claude-md"]);
    ok(migrate(dir, ["claude-md", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(cm.stdout)[1]]));
    commitIt(dir);
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge the migration", "kit-migrate");
    const sl = json(dir, ".claude/settings.local.json");
    sl.permissions.allow.push("Bash(gh pr view:*)");
    write(dir, ".claude/settings.local.json", `${JSON.stringify(sl, null, 2)}\n`);
    fs.appendFileSync(file(dir, "CLAUDE.local.md"), "\n## Added after the migration\n\nThe DB password rotates monthly.\n");
    fs.appendFileSync(file(dir, ".claude/orchestrator-kit/project.md"), "\nOWNER: weeks of filled-in facts.\n");
    const cfg = json(dir, ".claude/orchestrator-kit.json");
    cfg.blockedCommands.push({ command: "npm", args: ["run", "db:drop"] });
    write(dir, ".claude/orchestrator-kit.json", `${JSON.stringify(cfg, null, 2)}\n`);
    return dir;
  }
  test("rollback keeps what changed since the migration: it undoes only the migration's own edits, says what is lost, and copies everything first", () => {
    const dir = usedForWeeks();
    const now = { sl: read(dir, ".claude/settings.local.json"), cl: read(dir, "CLAUDE.local.md"), pj: read(dir, ".claude/orchestrator-kit/project.md"), cfg: read(dir, ".claude/orchestrator-kit.json") };
    const show = migrate(dir, ["rollback"]);
    ok(show);
    assert.match(show.stdout, /delete \.claude\/orchestrator-kit\.json: this machine's, never committed; CHANGED SINCE THE MIGRATION \(below\), and those changes go with it; a copy is kept\n[\s\S]*?\+\s+"db:drop"/);
    assert.match(show.stdout, /delete \.claude\/orchestrator-kit\/project\.md: [^\n]*CHANGED SINCE THE MIGRATION[\s\S]*?\+ OWNER: weeks of filled-in facts\./);
    assert.match(show.stdout, /rewrite \.claude\/settings\.local\.json: changed since the migration: only the migration's own edits are undone, and the later changes are kept\.\n[\s\S]*?-\s+"enabledPlugins": \{/);
    assert.match(show.stdout, /rewrite CLAUDE\.local\.md: changed since the migration: the old workflow section is put back after the line it followed \("# Local"\), and the later changes are kept\n[\s\S]*?\+ ## Agent workflow/);
    const id = /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1];
    const r = migrate(dir, ["rollback", "--apply", "--expect", id]);
    ok(r);
    // Later approvals kept, the migration's plugin switch gone.
    assert.deepEqual(json(dir, ".claude/settings.local.json"), { permissions: { allow: ["Bash(npm test)", "Bash(gh pr view:*)"] } });
    // The section is back where it was, and the later section is kept.
    const cl = read(dir, "CLAUDE.local.md");
    assert.match(cl, /^# Local\n\n## Agent workflow\n[\s\S]*- \*\*Deploys:\*\* Fridays only\n\n## Added after the migration\n\nThe DB password rotates monthly\.\n$/);
    // A copy of each file as it was just before, named in the report.
    for (const [rel, text] of [[".claude/settings.local.json", now.sl], ["CLAUDE.local.md", now.cl], [".claude/orchestrator-kit/project.md", now.pj], [".claude/orchestrator-kit.json", now.cfg]]) {
      const m = new RegExp(`(?:deleted|rewrote) ${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(copy of it as it was: (.+)\\)`).exec(r.stdout);
      assert.ok(m, `${rel}: ${r.stdout}`);
      assert.equal(fs.readFileSync(m[1], "utf8"), text, rel);
    }
    assert.ok(!fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
  });
  test("rollback's id covers the files' contents: a change after the preview is refused", () => {
    const dir = usedForWeeks();
    const id = /--apply --expect ([0-9a-f]{16})/.exec(migrate(dir, ["rollback"]).stdout)[1];
    fs.appendFileSync(file(dir, ".claude/orchestrator-kit/project.md"), "one more fact\n");
    const r = migrate(dir, ["rollback", "--apply", "--expect", id]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to roll back/);
    assert.equal(git(dir, "branch", "--show-current"), "main");
    assert.ok(fs.existsSync(file(dir, ".claude/orchestrator-kit.json")));
  });
  test("whole repo: rollback leaves alone an untracked file the migration never changed", () => {
    const dir = oldRepo();
    write(dir, ".claude/settings.local.json", `${JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }, null, 2)}\n`);
    migrated(dir);
    assert.deepEqual(json(dir, ".claude/settings.local.json"), { permissions: { allow: ["Bash(npm test)"] } });
    commitIt(dir);
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "kit-migrate");
    const later = `${JSON.stringify({ permissions: { allow: ["Bash(npm test)", "Bash(gh pr view:*)"] }, env: { X: "1" } }, null, 2)}\n`;
    write(dir, ".claude/settings.local.json", later);
    const show = migrate(dir, ["rollback"]);
    assert.doesNotMatch(show.stdout, /settings\.local\.json/);
    ok(migrate(dir, ["rollback", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1]]));
    assert.equal(read(dir, ".claude/settings.local.json"), later);
  });
  test("with .claude/ ignored and the old kit force-added, the settings change goes in with the removal", () => {
    const dir = oldRepo();
    write(dir, ".gitignore", ".claude/\ndocs/agents/\n");
    git(dir, "add", ".gitignore");
    git(dir, "commit", "-q", "-m", "ignore .claude/");
    migrated(dir, ["--mode", "just-me"]);
    const { show } = commitIt(dir);
    assert.match(show.stdout, /^ {2}change {2}\.claude\/settings\.json$/m);
    assert.doesNotMatch(git(dir, "show", "HEAD:.claude/settings.json"), /\.claude\/hooks\//);
    assert.match(git(dir, "show", "--name-status", "--format=", "HEAD"), /D\t\.claude\/hooks\/command-guard\.mjs/);
  });
  test("commit refuses to remove a hook the committed settings.json still runs", () => {
    const dir = oldRepo();
    const wiring = json(dir, ".claude/settings.json").hooks;
    migrated(dir);
    // Something puts the old wiring back after --apply.
    const s = json(dir, ".claude/settings.json");
    write(dir, ".claude/settings.json", JSON.stringify({ ...s, hooks: wiring }, null, 2));
    const show = migrate(dir, ["commit"]);
    assert.match(show.stdout, /the commit removes [^\n]*\.claude\/hooks\/command-guard\.mjs[^\n]*, but the \.claude\/settings\.json it commits still runs them/);
    const r = migrate(dir, ["commit", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1]]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to commit: the commit removes/);
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "0");
  });
  test("a permission rule that names a removed file doesn't stop the commit", () => {
    const dir = oldRepo();
    const s = json(dir, ".claude/settings.json");
    s.permissions.allow = ["Bash(node scripts/worktree.mjs list)"];
    s.permissions.deny.push("Edit(/.claude/hooks/guard-config.json)");
    write(dir, ".claude/settings.json", JSON.stringify(s, null, 2));
    commitAll(dir, "permission rules");
    migrated(dir);
    const { show } = commitIt(dir);
    assert.doesNotMatch(show.stdout, /still runs/);
    assert.match(git(dir, "show", "HEAD:.claude/settings.json"), /Bash\(node scripts\/worktree\.mjs list\)/);
  });
  test("rollback still works when the backup folder is gone, keeping a copy before it deletes", () => {
    const dir = oldRepo();
    migrated(dir, ["--mode", "just-me"]);
    commitIt(dir);
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "kit-migrate");
    const cfg = json(dir, ".claude/orchestrator-kit.json");
    write(dir, ".claude/orchestrator-kit.json", JSON.stringify({ ...cfg, maxTickets: 5 }, null, 2));
    const changed = read(dir, ".claude/orchestrator-kit.json");
    fs.rmSync(file(dir, ".git/orchestrator-kit-backups"), { recursive: true, force: true });
    const show = migrate(dir, ["rollback"]);
    ok(show);
    assert.match(show.stdout, /delete \.claude\/orchestrator-kit\.json: [^\n]*CHANGED SINCE THE MIGRATION, and those changes go with it \(the copy of it as the migration left it is gone, so no diff\)/);
    const r = migrate(dir, ["rollback", "--apply", "--expect", /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1]]);
    ok(r);
    const copy = /deleted \.claude\/orchestrator-kit\.json \(copy of it as it was: (.+)\)/.exec(r.stdout)?.[1];
    assert.ok(copy, r.stdout);
    assert.equal(fs.readFileSync(copy, "utf8"), changed);
    // Merged and run again: already rolled back, no new branch.
    git(dir, "switch", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge the rollback", "kit-migrate-rollback");
    git(dir, "branch", "-D", "kit-migrate-rollback");
    const again = migrate(dir, ["rollback"]);
    ok(again);
    assert.match(again.stdout, /^Already rolled back: [0-9a-f]{7} Revert "Migrate to the orchestrator-kit plugin" reverts the migration's commit [0-9a-f]{7}\. Nothing was changed\.$/m);
    assert.equal(git(dir, "branch", "--list", "kit-migrate-rollback"), "");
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
  test("commit refuses without its id, with a stale one, or with something else staged; it never sweeps that in", () => {
    const dir = oldRepo();
    migrated(dir);
    const show = migrate(dir, ["commit"]);
    ok(show);
    const id = /--apply --expect ([0-9a-f]{16})/.exec(show.stdout)[1];
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "0", "showing commits nothing");
    assert.match(migrate(dir, ["commit", "--apply"]).stderr, /--apply needs --expect/);
    // The guide changes after the list was shown: a stale id.
    fs.appendFileSync(file(dir, ".claude/skills/verify-app/SKILL.md"), "\nmore\n");
    assert.match(migrate(dir, ["commit", "--apply", "--expect", id]).stderr, /Refusing to commit: the files changed since the list was shown/);
    // The owner stages unrelated work.
    write(dir, "src/wip.mjs", "export const wip = 1;\n");
    fs.appendFileSync(file(dir, "server.mjs"), "// wip\n");
    git(dir, "add", "src/wip.mjs", "server.mjs");
    const again = migrate(dir, ["commit"]);
    assert.match(again.stdout, /Staged, and not the migration's \(unstage them before committing\):\n {4}server\.mjs\n {4}src\/wip\.mjs/);
    const id2 = /--apply --expect ([0-9a-f]{16})/.exec(again.stdout)[1];
    const r = migrate(dir, ["commit", "--apply", "--expect", id2]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to commit: these are staged and aren't the migration's:\n {2}server\.mjs\n {2}src\/wip\.mjs/);
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "0");
    // Unstaged, it commits the migration alone; the owner's work stays as it was.
    git(dir, "restore", "--staged", "src/wip.mjs", "server.mjs");
    commitIt(dir);
    const files = git(dir, "show", "--name-only", "--format=", "HEAD");
    assert.doesNotMatch(files, /wip|server\.mjs/);
    assert.match(git(dir, "status", "--porcelain"), /server\.mjs/);
    // Run again after a later change, it amends the one commit.
    fs.appendFileSync(file(dir, ".claude/skills/verify-app/SKILL.md"), "\nlater\n");
    const { r: amended } = commitIt(dir);
    assert.match(amended.stdout, /Amended the migration as/);
    assert.equal(git(dir, "rev-list", "--count", "main..kit-migrate"), "1");
    assert.match(git(dir, "show", "HEAD:.claude/skills/verify-app/SKILL.md"), /\nlater$/);
    assert.match(git(dir, "show", "--name-only", "--format=", "HEAD"), /\.claude\/hooks\/command-guard\.mjs/); // the first commit's files are still in it
  });
});

describe("pluginHasChange", () => {
  const kitText = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
  const diffOf = (mine) => lineDiff(kitText, mine, 2);
  test("yes when the plugin has the changed lines together, in order, with their context", () => {
    const mine = "a\nb\nc\nX\nd\ne\nf\ng\nh\ni\nj\n";
    assert.equal(pluginHasChange("z\nb\nc\nX\nd\ne\nz\n", diffOf(mine)), true);
  });
  test("no when the lines are there but apart, or out of order", () => {
    const mine = "a\nb\nc\nX\nd\ne\nf\ng\nh\ni\nj\n";
    assert.equal(pluginHasChange("b\nc\nd\ne\nX\n", diffOf(mine)), false);
    assert.equal(pluginHasChange("X\nb\nc\nd\ne\n", diffOf(mine)), false);
  });
  test("no when the plugin still has the lines as the kit shipped them too", () => {
    const mine = "a\nb\nc\nX\nd\ne\nf\ng\nh\ni\nj\n";
    assert.equal(pluginHasChange("b\nc\nX\nd\ne\n\nb\nc\nd\ne\n", diffOf(mine)), false);
  });
  test("no when it has one hunk of two", () => {
    const mine = "a\nb\nc\nX\nd\ne\nf\ng\nh\nY\ni\nj\n";
    const d = diffOf(mine);
    assert.equal(diffHunks(d).length, 2);
    assert.equal(pluginHasChange("b\nc\nX\nd\ne\n", d), false);
    assert.equal(pluginHasChange("b\nc\nX\nd\ne\nf\ng\nh\nY\ni\nj\n", d), true);
  });
});

describe("pluginHasChange at the edges", () => {
  const kitText = "a1\nb1\nc1\nd1\ne1\nf1\ng1\nh1\n";
  test("a hunk at the file's start must be at the plugin's start", () => {
    const d = lineDiff(kitText, "b1\nc1\nd1\ne1\nf1\ng1\nh1\n", 2);
    assert.equal(pluginHasChange("b1\nc1\nd1\nz\n", d), true);
    assert.equal(pluginHasChange("z\nb1\nc1\nd1\n", d), false);
  });
  test("a hunk at the file's end must be at the plugin's end", () => {
    const d = lineDiff(kitText, "a1\nb1\nc1\nd1\ne1\nf1\ng1\n", 2);
    assert.equal(pluginHasChange("z\nf1\ng1\n", d), true);
    assert.equal(pluginHasChange("f1\ng1\nz\n", d), false);
  });
  test("context of only brackets or blank lines on a side isn't enough", () => {
    const kit = "a\nb\nc\n}\n\nx\n}\n\nd\ne\nf\n";
    const d = lineDiff(kit, "a\nb\nc\n}\n\n}\n\nd\ne\nf\n", 2);
    assert.equal(pluginHasChange("q\n}\n\n}\n\nr\n", d), false);
  });
});

describe("undoJson", () => {
  test("undoes the migration's own edits and keeps later ones", () => {
    const before = { permissions: { allow: ["a"] }, hooks: { Stop: [1] } };
    const after = { permissions: { allow: ["a"] }, enabledPlugins: { p: false } };
    const now = { permissions: { allow: ["a", "b"] }, enabledPlugins: { p: false }, env: { X: "1" } };
    const r = undoJson(before, after, now);
    assert.deepEqual(r.value, { permissions: { allow: ["a", "b"] }, env: { X: "1" }, hooks: { Stop: [1] } });
    assert.deepEqual(r.conflicts, []);
  });
  test("a value changed by both is kept as it is now, and named", () => {
    const r = undoJson({ k: 1 }, { k: 2 }, { k: 3 });
    assert.deepEqual(r.value, { k: 3 });
    assert.deepEqual(r.conflicts, ["k"]);
  });
});

describe("reinsertSection", () => {
  const cs = { lines: ["## Agent workflow", "", "facts"], anchor: "intro" };
  test("after the line it followed, a blank line each side", () => {
    assert.equal(reinsertSection("# T\n\nintro\n\n## Later\n", cs).text, "# T\n\nintro\n\n## Agent workflow\n\nfacts\n\n## Later\n");
    assert.equal(reinsertSection("# T\n\nintro\n## Later", cs).text, "# T\n\nintro\n\n## Agent workflow\n\nfacts\n\n## Later");
  });
  test("at the end when that line is gone; not at all when a section with that heading is there, in any case", () => {
    const r = reinsertSection("# T\n\nother\n", cs);
    assert.equal(r.text, "# T\n\nother\n\n## Agent workflow\n\nfacts\n");
    assert.match(r.where, /at the end/);
    assert.equal(reinsertSection("# T\n\n## Agent workflow\n", cs).text, null);
    const twin = reinsertSection("# T\n\n## Agent Workflow (my new one)\n\nnew\n", cs);
    assert.equal(twin.text, null);
    assert.match(twin.why, /it has a section headed "## Agent Workflow \(my new one\)" already, so a second copy isn't added/);
  });
  test("a repeated anchor line: the copy with the same line after it, else the same copy by count", () => {
    const where = { lines: ["## Agent workflow", "", "facts"], anchor: "Kept.", anchorNth: 1, next: "## Later" };
    const text = "# P\n\n## A\n\nKept.\n\n## B\n\nKept.\n\n## Later\n";
    assert.equal(reinsertSection(text, where).text, "# P\n\n## A\n\nKept.\n\n## B\n\nKept.\n\n## Agent workflow\n\nfacts\n\n## Later\n");
    assert.equal(reinsertSection(text, { ...where, next: "## Gone" }).text, "# P\n\n## A\n\nKept.\n\n## Agent workflow\n\nfacts\n\n## B\n\nKept.\n\n## Later\n");
  });
  test("never inside a code fence", () => {
    const where = { lines: ["## Agent workflow", "", "facts"], anchor: "# P", anchorNth: 1, next: null };
    assert.equal(reinsertSection("# P\n\n```md\n# P\n```\n", where).text, "# P\n\n## Agent workflow\n\nfacts\n\n```md\n# P\n```\n");
    assert.equal(reinsertSection("```md\n# P\n```\n", where).text.endsWith("```\n\n## Agent workflow\n\nfacts\n"), true);
    // A copy of the line inside a fence doesn't count: the first copy outside is the one.
    assert.equal(reinsertSection("```md\n# P\n```\n\n# P\n\nlater\n", { ...where, next: "## Gone" }).text, "```md\n# P\n```\n\n# P\n\n## Agent workflow\n\nfacts\n\nlater\n");
  });
  test("sectionPlace records the line before, which copy of it, and the line after", () => {
    const lines = "# P\n\nKept.\n\n```\nKept.\n```\n\nKept.\n\n## Agent workflow\n\nold\n\n## Later\n".split("\n");
    const start = lines.indexOf("## Agent workflow");
    const end = lines.indexOf("## Later");
    assert.deepEqual(sectionPlace(lines, start, end), { anchor: "Kept.", anchorNth: 2, next: "## Later" });
  });
});

describe("settingsCommands", () => {
  test("hook commands, statusLine and helper scripts, never permission rules", () => {
    const s = {
      permissions: { allow: ["Bash(node scripts/worktree.mjs list)"], deny: ["Edit(/.claude/hooks/guard-config.json)"] },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node a.mjs" }] }] },
      statusLine: { type: "command", command: "node line.mjs" },
      apiKeyHelper: "node key.mjs",
      env: { command: "x" },
    };
    assert.deepEqual(settingsCommands(JSON.stringify(s)).sort(), ["node a.mjs", "node key.mjs", "node line.mjs", "x"]);
    assert.deepEqual(settingsCommands("{ not json"), ["{ not json"]);
  });
});

describe("undoSteps", () => {
  test("names each file the stopped run made or changed, and how to put it back", () => {
    const steps = undoSteps(
      { created: [".claude/orchestrator-kit.json"], changed: [".claude/settings.json"], deleted: [".claude/hooks/config.mjs"], changedUntracked: [".claude/settings.local.json"], deletedUntracked: [".claude/settings.orchestrator.json"] },
      { start: "0123456789abcdef0123", startBranch: "main", branch: "kit-migrate", backups: { ".claude/settings.local.json": "C:/b/settings.local.json" } },
    );
    assert.deepEqual(steps, [
      "delete the files it created:\n      .claude/orchestrator-kit.json",
      "git restore --source=0123456789ab --staged --worktree -- .claude/settings.json .claude/hooks/config.mjs",
      "put back .claude/settings.local.json from its copy, C:/b/settings.local.json",
      ".claude/settings.orchestrator.json changed and git can't restore it (no copy was made)",
      "git switch main",
      "git branch -D kit-migrate",
    ]);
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
