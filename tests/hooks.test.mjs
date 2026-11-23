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
// realpath: git reports resolved paths, so compare against the same spelling.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-test-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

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

// --- parallel tickets: a real repo with a ticket worktree ---------------------

const g = (args, cwd) => {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
// A committed repo on main whose verify command fails while a FAIL file
// exists in the folder it runs in.
function mkrepo(name) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, ".claude", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(d, "scripts", "verify.mjs"),
    'import fs from "node:fs"; process.exit(fs.existsSync("FAIL") ? 1 : 0);\n',
  );
  const c = JSON.parse(fs.readFileSync(path.join(hooks, "guard-config.json"), "utf8"));
  fs.writeFileSync(
    path.join(d, ".claude", "hooks", "guard-config.json"),
    JSON.stringify({ ...c, verifyCommand: "node scripts/verify.mjs" }),
  );
  g(["init", "-q", "-b", "main"], d);
  g(["add", "."], d);
  g(["commit", "-qm", "init"], d);
  return d;
}
const main = mkrepo("wt-repo"); // main checkout, on main
const wt = path.join(main, ".claude", "worktrees", "abc-1"); // ticket worktree
g(["worktree", "add", "-q", wt, "-b", "feat/abc-1-x"], main);
const solo = mkrepo("wt-solo"); // a repo with no worktrees
const rel = ".claude/worktrees/abc-1";
const fwd = (p) => p.replaceAll("\\", "/");
const bash = (p) => fwd(p).replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
const decision = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow");

describe("command guard: following cd, git -C and subshells to the branch", () => {
  const v = (cmd, where, ps = false) => check(cmd, where, ps, config)?.decision ?? "allow";
  const onM = main;
  const onW = wt;
  // [command, session folder, expected]
  const cases = [
    ["git commit -m x", onM, "deny"],
    ["git commit -m x", onW, "allow"],
    ["git cherry-pick abc123", onM, "deny"],
    ["git revert HEAD", onM, "deny"],
    ["git am patch.mbox", onM, "deny"],
    ["git cherry-pick --abort", onM, "allow"],
    ["git revert --continue", onM, "allow"],
    ["git am --skip", onM, "allow"],
    ["git push origin feat/x", onM, "allow"],
    [`git -C ${rel} commit -m x`, onM, "allow"],
    [`git -C ${fwd(wt)} commit -m x`, onM, "allow"],
    [`git -C ${rel} commit -m "never git commit on main"`, onM, "allow"],
    [`cd ${rel} && git commit -m x`, onM, "allow"],
    [`cd ${rel} && cd ../../.. && git commit -m x`, onM, "deny"],
    [`git -C ${rel} push -u origin HEAD`, onM, "allow"],
    [`cd ${rel} && git push origin HEAD`, onM, "allow"],
    ["cd $WT && git push origin HEAD", onM, "deny"],
    ["git -C $WT commit -m x", onM, "deny"],
    ["git -C ../../.. commit -m x", onW, "deny"],
    [`cd ${fwd(main)} && git push`, onW, "deny"],
    [`cd "${main}" && git push`, onW, "deny"],
    [`cd "${main}" && git commit -m x`, onW, "deny"],
    [`(cd ${rel} && git log -1) && git push origin HEAD`, onM, "deny"],
    [`(cd ${rel} && git commit -m x)`, onM, "allow"],
    [`pushd ${rel} && git log -1; popd; git push`, onM, "deny"],
    [`pushd ${rel} && git commit -m x; popd`, onM, "allow"],
    ["popd; git commit -m x", onW, "allow"],
    ["cd /nowhere/at/all && git push", onM, "deny"],
    ["cd /nowhere/at/all && git commit -m x", onW, "allow"],
    [`cd -P ${fwd(main)} && git push`, onW, "deny"],
    [`cd -- ${fwd(main)} && git commit -m x`, onW, "deny"],
    [`if cd ${fwd(main)}; then git push; fi`, onW, "deny"],
    [`if cd ${rel}; then git commit -m x; fi`, onM, "allow"],
    [`bash -c "cd ${rel} && git commit -m x"`, onM, "allow"],
    [`cd ${rel} && bash -c "git commit -m x"`, onM, "allow"],
    // updating the protected branch from upstream is fine, merging other work into it isn't
    ["git pull", onM, "allow"],
    ["git pull --ff-only", onM, "allow"],
    ["git pull origin main", onM, "allow"],
    ["git pull origin feat/abc-1-x", onM, "deny"],
    ["git pull origin feat/abc-1-x", onW, "allow"],
    ["git merge origin/main", onM, "allow"],
    ["git merge --no-edit origin/main", onM, "allow"],
    ['git merge -m "sync" origin/main', onM, "allow"],
    ["git merge @{u}", onM, "allow"],
    ["git merge @{upstream}", onM, "allow"],
    ["git merge", onM, "allow"],
    ["git merge --abort", onM, "allow"],
    ["git merge FETCH_HEAD", onM, "deny"],
    ["git merge -", onM, "deny"],
    ["git merge feat/abc-1-x", onM, "deny"],
    ["git merge --ff-only feat/abc-1-x", onM, "deny"],
    ["git merge origin/main feat/abc-1-x", onM, "deny"],
    ["git merge feat/other", onW, "allow"],
    [`git -C ${rel} merge origin/main`, onM, "allow"],
  ];
  if (process.platform === "win32")
    cases.push(
      [`cd ${bash(main)} && git push`, onW, "deny"],
      [`cd ${bash(main)} && git push origin HEAD`, onW, "deny"],
      [`cd ${bash(main)} && git commit -m x`, onW, "deny"],
      [`git -C ${bash(main)} push`, onW, "deny"],
      [`cd ${bash(wt)} && git commit -m x`, onM, "allow"],
    );
  for (const [cmd, where, want] of cases)
    test(`${JSON.stringify(cmd).slice(1, 80)} [${where === onM ? "main" : "ticket"}] -> ${want}`, () =>
      assert.equal(v(cmd, where), want));

  test("PowerShell Set-Location", () =>
    assert.equal(v("Set-Location .claude\\worktrees\\abc-1; git commit -m x", onM, true), "allow"));
  test("PowerShell Set-Location -Path", () =>
    assert.equal(v("Set-Location -Path .claude\\worktrees\\abc-1; git commit -m x", onM, true), "allow"));
  test("PowerShell Push/Pop-Location", () =>
    assert.equal(v("Push-Location .claude\\worktrees\\abc-1; Pop-Location; git commit -m x", onM, true), "deny"));
  test("PowerShell git -C with backslashes", () =>
    assert.equal(v("git -C .claude\\worktrees\\abc-1 push -u origin HEAD", onM, true), "allow"));
  test("PowerShell here-string body", () =>
    assert.equal(v("$msg = @'" + NL + "git push origin main" + NL + "'@" + NL + "git commit -m $msg", onW, true), "allow"));
  test("an unknown folder is judged by the session's folder, not cwd", () =>
    assert.equal(check("cd $X && git commit -m x", wt, false, config, 0, main)?.decision, "deny"));

  test("other protected branch names come from the config", () => {
    const dev = repo("on-develop", "develop");
    const cfg = { ...config, protectedBranches: ["develop"] };
    const d = (cmd) => check(cmd, dev, false, cfg)?.decision ?? "allow";
    assert.equal(d("git commit -m x"), "deny");
    assert.equal(d("git merge origin/develop"), "allow");
    assert.equal(d("git merge origin/main"), "deny");
    assert.equal(d("git pull origin develop"), "allow");
    assert.equal(d("git push origin develop"), "deny");
    assert.equal(check("git commit -m x", main, false, cfg), null); // main isn't protected here
  });

  test("the hook passes the session folder through", () => {
    const r = (command, cwd) =>
      decision(runHook("command-guard.mjs", { tool_name: "Bash", tool_input: { command }, cwd }, { CLAUDE_PROJECT_DIR: main }));
    assert.equal(r("git commit -m x", main), "deny");
    assert.equal(r(`git -C ${fwd(wt)} commit -m x`, main), "allow");
    assert.equal(r("git commit -m x", wt), "allow");
  });
});

describe("implementer guard", () => {
  const v = (agent_type, file_path, cwd = main, project = main) =>
    decision(runHook("implementer-guard.mjs", { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd }, { CLAUDE_PROJECT_DIR: project }));
  test("blocks code in the main checkout", () => assert.equal(v("implementer", path.join(main, "src", "a.ts")), "deny"));
  test("allows code in a worktree", () => assert.equal(v("implementer", path.join(wt, "src", "a.ts")), "allow"));
  test("relative path from the worktree", () => assert.equal(v("implementer", "src/a.ts", wt), "allow"));
  test("CLAUDE_PROJECT_DIR inside a worktree still finds the main checkout", () =>
    assert.equal(v("implementer", path.join(main, "src", "a.ts"), wt, wt), "deny"));
  test("allows the notes folder in the main checkout", () =>
    assert.equal(v("implementer", path.join(main, "docs", "agents", "mockups", "m.html")), "allow"));
  test("blocks .. out of the notes folder", () =>
    assert.equal(v("implementer", path.join(main, "docs", "agents", "..", "..", "src", "a.ts")), "deny"));
  test("allows files outside the repo", () => assert.equal(v("implementer", path.join(tmp, "x.md")), "allow"));
  test("leaves other agents alone", () => assert.equal(v("claude", path.join(main, "src", "a.ts")), "allow"));
  test("no worktrees: main checkout is fine", () =>
    assert.equal(v("implementer", path.join(solo, "src", "a.ts"), solo, solo), "allow"));
  test("main checkout on a feature branch is fine", () => {
    g(["checkout", "-q", "-b", "feat/solo-work"], main);
    try {
      assert.equal(v("implementer", path.join(main, "src", "a.ts")), "allow");
    } finally {
      g(["checkout", "-q", "main"], main);
    }
  });
});

describe("implementer stop gate: worktrees", () => {
  const stop = (input, project = main) => runHook("implementer-stop.mjs", { cwd: main, ...input }, { CLAUDE_PROJECT_DIR: project });
  let n = 0;
  const id = () => `wt-${process.pid}-${n++}`;
  const withFail = (dir, fn) => {
    fs.writeFileSync(path.join(dir, "FAIL"), "");
    try {
      return fn();
    } finally {
      fs.rmSync(path.join(dir, "FAIL"));
    }
  };
  test("passes when verify passes in the named worktree", () =>
    assert.equal(stop({ agent_id: id(), last_assistant_message: `Done.${NL}WORKTREE: ${wt}` }).status, 0));
  test("reads a markdown-wrapped line", () =>
    assert.equal(stop({ agent_id: id(), last_assistant_message: `- **WORKTREE:** ${BT}${wt}${BT}` }).status, 0));
  if (process.platform === "win32")
    test("reads a Git Bash path", () =>
      assert.equal(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${bash(wt)}` }).status, 0));
  test("runs verify in the worktree, not the main checkout", () =>
    withFail(wt, () => {
      const r = stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${wt}` });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /failed in .*abc-1/);
    }));
  test("a failing main checkout doesn't block a passing worktree", () =>
    withFail(main, () => assert.equal(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${wt}` }).status, 0)));
  test("the main checkout can be named (e.g. a mockup-only run)", () =>
    withFail(wt, () => assert.equal(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${main}` }).status, 0)));
  test("missing line while worktrees exist bounces twice, then lets it stop", () => {
    const a = id();
    assert.deepEqual([1, 2, 3].map(() => stop({ agent_id: a, last_assistant_message: "Done." }).status), [2, 2, 0]);
  });
  test("a follow-up report without the line reuses the earlier folder", () => {
    const a = id();
    withFail(wt, () => assert.equal(stop({ agent_id: a, last_assistant_message: `WORKTREE: ${wt}` }).status, 2));
    assert.equal(stop({ agent_id: a, last_assistant_message: "Fixed the lint." }).status, 0);
  });
  test("a BLOCKED report may stop without the line", () =>
    assert.equal(stop({ agent_id: id(), last_assistant_message: "BLOCKED: which colour?" }).status, 0));
  test("a bogus path bounces", () => {
    const r = stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${path.join(tmp, "nope")}` });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /isn't a checkout/);
  });
  test("no worktrees: the main checkout without the line", () =>
    assert.equal(stop({ agent_id: id(), last_assistant_message: "Done.", cwd: solo }, solo).status, 0));
  test("falls back to the transcript", () => {
    const t = path.join(tmp, "t.jsonl");
    fs.writeFileSync(
      t,
      [
        JSON.stringify({ type: "user", message: { content: "go" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `ok${NL}WORKTREE: ${wt}` }] } }),
      ].join(NL),
    );
    withFail(main, () => assert.equal(stop({ agent_id: id(), agent_transcript_path: t }).status, 0));
  });
});

describe("worktree script", () => {
  const script = path.join(kit, "template", "scripts", "worktree.mjs");
  const origin = path.join(tmp, "origin.git");
  const proj = path.join(tmp, "wt-proj");
  fs.mkdirSync(path.join(proj, ".claude", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
  for (const f of ["config.mjs", "worktrees.mjs", "guard-config.json"])
    fs.copyFileSync(path.join(hooks, f), path.join(proj, ".claude", "hooks", f));
  const cfgPath = path.join(proj, ".claude", "hooks", "guard-config.json");
  const baseCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const setCfg = (extra) => fs.writeFileSync(cfgPath, JSON.stringify({ ...baseCfg, worktreeSetup: [], ...extra }));
  setCfg({});
  fs.writeFileSync(path.join(proj, ".gitignore"), ["**/.claude/*", "!/.claude/hooks/", "docs/agents/", "node_modules/", ".env", ""].join(NL));
  fs.writeFileSync(path.join(proj, ".env"), "SECRET=1" + NL);
  fs.writeFileSync(path.join(proj, "sub", "keep.txt"), "x" + NL);
  g(["init", "-q", "--bare", "-b", "main", origin], tmp);
  g(["init", "-q", "-b", "main"], proj);
  g(["add", "."], proj);
  g(["commit", "-qm", "init"], proj);
  g(["remote", "add", "origin", origin], proj);
  g(["push", "-q", "-u", "origin", "main"], proj);

  const wtCmd = (args, cwd = proj) => spawnSync("node", [script, ...args], { cwd, encoding: "utf8" });
  const dir = path.join(proj, ".claude", "worktrees", "abc-7");
  const branch = "feat/abc-7-thing";

  test("add creates the worktree on its branch and copies the env file", () => {
    const r = wtCmd(["add", "ABC-7", "thing"]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /warning/);
    assert.equal(g(["branch", "--show-current"], dir), branch);
    assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "SECRET=1" + NL);
    assert.doesNotMatch(r.stdout, /SECRET/);
    // no upstream: a bare `git push` must not target the protected branch
    assert.notEqual(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: dir }).status, 0);
  });
  test("add refuses an existing ticket", () => assert.equal(wtCmd(["add", "abc-7", "thing"]).status, 1));
  test("add refuses a bad ticket key or slug", () => {
    assert.match(wtCmd(["add", "abc_8", "x"]).stderr, /Ticket key looks wrong/);
    assert.match(wtCmd(["add", "abc-8", "Bad_Slug"]).stderr, /Slug/);
  });
  test("list shows every checkout, also from inside a worktree", () => {
    for (const cwd of [proj, dir]) {
      const r = wtCmd(["list"], cwd);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /main checkout {2}main {2}clean/);
      assert.match(r.stdout, /abc-7 {2}feat\/abc-7-thing {2}clean {2}0 unpushed/);
    }
  });
  test("remove refuses .. and .", () => {
    for (const t of ["..", ".", "../abc-7", "abc-7/.."]) assert.equal(wtCmd(["remove", t]).status, 1, t);
    assert.ok(fs.existsSync(dir));
  });
  test("remove refuses an unregistered ticket", () =>
    assert.match(wtCmd(["remove", "zzz-9"]).stderr, /isn't one of this repo's ticket worktrees/));
  test("remove refuses uncommitted changes", () => {
    fs.writeFileSync(path.join(dir, "new.txt"), "x");
    try {
      assert.match(wtCmd(["remove", "abc-7"]).stderr, /uncommitted changes/);
    } finally {
      fs.rmSync(path.join(dir, "new.txt"));
    }
  });
  test("remove refuses commits that aren't on the remote", () => {
    fs.writeFileSync(path.join(dir, "work.txt"), "x");
    g(["add", "work.txt"], dir);
    g(["commit", "-qm", "work"], dir);
    assert.match(wtCmd(["remove", "abc-7"]).stderr, /aren't on the remote/);
    g(["push", "-q", "origin", "HEAD"], dir);
  });
  test("remove refuses notes in the worktree's notes folder", () => {
    const notes = path.join(dir, "docs", "agents");
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, "brief.md"), "x");
    try {
      assert.match(wtCmd(["remove", "abc-7"]).stderr, /gitignored, so removing would lose them/);
    } finally {
      fs.rmSync(path.join(dir, "docs"), { recursive: true });
    }
  });
  test("remove refuses to run from inside the worktree", () =>
    assert.match(wtCmd(["remove", "abc-7"], dir).stderr, /Run this from the main checkout/));
  test("a clean, pushed worktree is removed with its branch", () => {
    fs.mkdirSync(path.join(dir, "node_modules", "a", "b"), { recursive: true });
    const r = wtCmd(["remove", "abc-7"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(dir));
    assert.notEqual(spawnSync("git", ["rev-parse", "--verify", "--quiet", branch], { cwd: proj }).status, 0);
    assert.doesNotMatch(g(["worktree", "list"], proj), /abc-7/);
  });
  test("setup commands run in the new worktree, in their folder", () => {
    setCfg({ worktreeSetup: [{ dir: "sub", command: `node -e "require('fs').writeFileSync('ran.txt', '')"` }] });
    try {
      const r = wtCmd(["add", "abc-8", "setup"]);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(path.join(proj, ".claude", "worktrees", "abc-8", "sub", "ran.txt")));
    } finally {
      setCfg({});
    }
  });
  test("a failing setup command fails add", () => {
    setCfg({ worktreeSetup: [`node -e "process.exit(3)"`] });
    try {
      const r = wtCmd(["add", "abc-9", "setup"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /failed in/);
    } finally {
      setCfg({});
    }
  });
  test("ticketPattern and branchPrefix come from the config", () => {
    setCfg({ ticketPattern: "^\\d+$", branchPrefix: "issue/" });
    try {
      const r = wtCmd(["add", "42", "fix"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(g(["branch", "--show-current"], path.join(proj, ".claude", "worktrees", "42")), "issue/42-fix");
    } finally {
      setCfg({});
    }
  });
});
