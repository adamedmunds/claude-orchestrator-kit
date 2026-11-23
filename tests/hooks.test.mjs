// node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { check } from "../template/.claude/hooks/command-rules.mjs";
import { loadConfig } from "../template/.claude/hooks/config.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hooks = path.join(kit, "template", ".claude", "hooks");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-test-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function repo(name, branch) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  if (branch !== "main") spawnSync("git", ["checkout", "-q", "-b", branch], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".claude", "hooks"), { recursive: true });
  fs.copyFileSync(path.join(hooks, "guard-config.json"), path.join(dir, ".claude", "hooks", "guard-config.json"));
  return dir;
}
const onMain = repo("on-main", "main");
const onFeat = repo("on-feat", "feat/x");
const config = loadConfig(onFeat);

const BT = "`";
const NL = "\n";
const verdict = (cmd, where = onFeat, ps = false) => check(cmd, where, ps, config)?.decision ?? "allow";

describe("command guard: blocked commands", () => {
  for (const cmd of [
    "npx supabase db push",
    "npx supabase db push --linked",
    "cd x && npx supabase db reset",
    "npx -y supabase db push",
    "supabase db reset --local",
    "npx supabase@latest db push",
    "npm exec -- supabase db push",
    "./node_modules/.bin/supabase db push",
    "npx supabase --debug db push",
    "npx supabase --workdir . db reset",
    'bash -c "npx supabase db push"',
    "$r = npx supabase db reset",
  ])
    test(cmd, () => assert.equal(verdict(cmd, onFeat, cmd.startsWith("$")), "deny"));
  for (const cmd of ["npx supabase migration up", "npx supabase start", "npx supabase db diff", "npm run db:push"])
    test(`allows ${cmd}`, () => assert.equal(verdict(cmd), "allow"));
  test("PowerShell backslash path", () =>
    assert.equal(verdict(".\\node_modules\\.bin\\supabase db reset", onFeat, true), "deny"));
});

describe("command guard: protected branches", () => {
  const deny = [
    "git push origin main",
    "git push -u origin main",
    "git push origin HEAD:main",
    "git push --force origin +main",
    "git push origin feat/x:refs/heads/main",
    "git push --all",
    "git -C /repo push origin main",
    "git -c x=y push origin main",
    "git --no-pager push origin main",
    'git push origin "main"',
    "git push origin 'main'",
    "git push origin \\" + NL + "main",
    "FOO=1 git push origin main",
    "(git push origin main)",
    "if true; then git push origin main; fi",
    "git.exe push origin main",
    "Git push origin main",
    "git push origin --delete main",
    "git status && git push origin main",
    "env GIT_TRACE=1 git push origin main",
    "gh pr merge 12 --merge && git checkout main && git push origin main",
  ];
  for (const cmd of deny) test(cmd, () => assert.equal(verdict(cmd), "deny"));
  for (const cmd of [
    "git push",
    "git push origin",
    "git push -u origin HEAD",
    "git push origin @",
    "git push -u origin $(git branch --show-current)",
    "git push origin 2>&1",
    "git push -u origin 2>&1 | tail -5",
  ])
    test(`on main: ${cmd}`, () => assert.equal(verdict(cmd, onMain), "deny"));
  for (const cmd of [
    "git push",
    "git push -u origin HEAD",
    "git push -u origin feat/maintenance",
    "git push -u origin feat/x  # not main",
    "git log --oneline main",
    "git fetch origin main && git merge origin/main",
    "git pull origin main",
    "echo main",
  ])
    test(`allows ${cmd}`, () => assert.equal(verdict(cmd), "allow"));
  test("allows push --tags on main", () => assert.equal(verdict("git push origin --tags", onMain), "allow"));
  test("PowerShell continuation", () => assert.equal(verdict("git push origin " + BT + NL + "main", onFeat, true), "deny"));
  test("PowerShell quoted git path", () =>
    assert.equal(verdict('& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main', onFeat, true), "deny"));
  test("PowerShell assignment capture", () => assert.equal(verdict("$out = git push origin main 2>&1", onFeat, true), "deny"));
  test("comment with apostrophe doesn't swallow the push", () =>
    assert.equal(verdict("# push it (it's new)" + NL + "git push -u origin HEAD", onMain), "deny"));
});

describe("command guard: merges", () => {
  test("asks for a merge", () => assert.equal(verdict("gh pr merge 12 --merge --delete-branch"), "ask"));
  test("asks with -R", () => assert.equal(verdict("gh -R o/r pr merge 12 --merge"), "ask"));
  for (const cmd of ["gh pr merge 12 --squash", "gh pr merge 12 -s", "gh pr merge 12 -sd", "gh pr merge 12 --squash=true", "gh --repo o/r pr merge 1 --squash"])
    test(`denies ${cmd}`, () => assert.equal(verdict(cmd), "deny"));
  test("allows gh pr create", () => assert.equal(verdict("gh pr create --base main"), "allow"));
});

describe("command guard: text that only mentions commands", () => {
  for (const cmd of [
    'git commit -m "hook blocks supabase db push and gh pr merge --squash"',
    'git commit -m "docs: hooks; supabase db push is blocked"',
    'git commit -m "x && gh pr merge now asks"',
    "echo gh pr merge 1",
    'gh pr create --body "never git push origin main"',
    "git commit -F - <<'EOF'" + NL + "git push origin main is blocked" + NL + "supabase db reset too" + NL + "EOF",
    'gh pr create --body "$(cat <<\'EOF\'' + NL + "gh pr merge asks" + NL + "EOF" + NL + ')"',
    "git commit -F - <<'EOF'" + NL + "use " + BT + "x" + BT + NL + "git push origin main is blocked" + NL + "EOF",
    'node -e "console.log(1 << 2)"',
    'cat <<< "x"',
    "echo 'abc",
    'echo "abc',
    "",
  ])
    test(JSON.stringify(cmd).slice(0, 70), () => assert.equal(verdict(cmd), "allow"));
  test("PowerShell here-string body", () =>
    assert.equal(verdict("gh pr create --body @'" + NL + "Don't run:" + NL + "npx supabase db push" + NL + "'@", onFeat, true), "allow"));
  test("heredoc ending in a backtick line doesn't swallow a later push", () =>
    assert.equal(verdict("git commit -F - <<'EOF'" + NL + "fix " + BT + "foo" + BT + NL + "EOF" + NL + "git push origin main"), "deny"));
  test("bit shift in multi-line node -e doesn't swallow a later push", () =>
    assert.equal(verdict('node -e "const m = 1<<n;' + NL + 'console.log(m)"' + NL + "git push origin main"), "deny"));
});

describe("command guard: config", () => {
  test("no protected branches means pushes are allowed", () =>
    assert.equal(check("git push origin main", onFeat, false, { ...config, protectedBranches: [] }), null));
  test("squash allowed when blockSquash is off", () =>
    assert.equal(check("gh pr merge 1 --squash", onFeat, false, { ...config, merge: { blockSquash: false, askOwner: true } })?.decision, "ask"));
  test("large input stays fast", () => {
    const t = Date.now();
    check("@'x ".repeat(200000), onFeat, true, config);
    check("a<<EOF ".repeat(200000), onFeat, false, config);
    assert.ok(Date.now() - t < 3000);
  });
});

function runHook(file, input, env = {}) {
  return spawnSync("node", [path.join(hooks, file)], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("orchestrator guard", () => {
  const env = { CLAUDE_PROJECT_DIR: onFeat };
  const decide = (agent_type, file_path, extra = {}) => {
    const r = runHook("orchestrator-guard.mjs", { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd: onFeat, ...extra }, env);
    return r.stdout.includes('"deny"') ? "deny" : "allow";
  };
  test("blocks the orchestrator editing code", () => assert.equal(decide("orchestrator", path.join(onFeat, "src", "a.ts")), "deny"));
  test("allows its notes folder", () => assert.equal(decide("orchestrator", path.join(onFeat, "docs", "agents", "runs", "x", "brief.md")), "allow"));
  test("blocks .. escapes", () => assert.equal(decide("orchestrator", "docs/agents/../../src/a.ts"), "deny"));
  test("allows its scratchpad", () =>
    assert.equal(decide("orchestrator", path.join(tmp, "scratch", "n.md"), { scratchpad_dir: path.join(tmp, "scratch") }), "allow"));
  test("blocks a sibling of the scratchpad", () =>
    assert.equal(decide("orchestrator", path.join(tmp, "scratch-x", "n.md"), { scratchpad_dir: path.join(tmp, "scratch") }), "deny"));
  test("allows its memory folder", () => {
    const slug = path.resolve(onFeat).replace(/[^a-zA-Z0-9]/g, "-");
    assert.equal(decide("orchestrator", path.join(os.homedir(), ".claude", "projects", slug, "memory", "m.md")), "allow");
  });
  test("leaves implementers alone", () => assert.equal(decide("implementer", path.join(onFeat, "src", "a.ts")), "allow"));
  test("leaves normal sessions alone", () => assert.equal(decide(undefined, path.join(onFeat, "src", "a.ts")), "allow"));
});

describe("implementer stop gate", () => {
  const proj = repo("stop-gate", "feat/x");
  const setVerify = (cmd) => {
    const p = path.join(proj, ".claude", "hooks", "guard-config.json");
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    fs.writeFileSync(p, JSON.stringify({ ...c, verifyCommand: cmd }));
  };
  const stop = (input) => runHook("implementer-stop.mjs", { cwd: proj, ...input }, { CLAUDE_PROJECT_DIR: proj }).status;
  test("passes when verify passes", () => {
    setVerify('node -e "process.exit(0)"');
    assert.equal(stop({ agent_id: "a1" }), 0);
  });
  test("sends back twice, then lets it stop, then a resumed run is gated again", () => {
    setVerify('node -e "process.exit(1)"');
    assert.deepEqual([1, 2, 3, 4].map(() => stop({ agent_id: "b1" })), [2, 2, 0, 2]);
    setVerify('node -e "process.exit(0)"');
    assert.equal(stop({ agent_id: "b1" }), 0); // and clears the counter
  });
  test("without an agent id it bounces once", () => {
    setVerify('node -e "process.exit(1)"');
    assert.equal(stop({}), 2);
    assert.equal(stop({ stop_hook_active: true }), 0);
  });
});
