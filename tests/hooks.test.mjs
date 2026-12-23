// node --test tests/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { check } from "../plugins/orchestrator-kit/hooks/command-rules.mjs";
import { DEFAULTS, IMPLEMENTER, loadConfig, needsLibrary, ORCHESTRATOR, VERIFIER } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { startFile } from "../plugins/orchestrator-kit/hooks/scope.mjs";
import { spawnRetry } from "../plugins/orchestrator-kit/hooks/worktrees.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const hooks = path.join(plugin, "hooks");
// The example config (today's guard-config.json) and where a repo keeps it.
const exampleConfig = path.join(plugin, "templates", "orchestrator-kit.json");
const cfgFile = (dir) => path.join(dir, ".claude", "orchestrator-kit.json");
// realpath: git reports resolved paths, so compare against the same spelling.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-test-")));
// Agent ids for the stop gate, unique to this run: the gate keeps per-agent
// counters in the real temp folder, named by the project path's end and the
// agent_id, and Windows reuses process ids, so an id built from the pid could
// read a counter an earlier run left behind. AID("b1") is the same id all
// through this run.
const agentIds = new Map();
const AID = (name) => {
  if (!agentIds.has(name)) agentIds.set(name, `${String(name).replace(/[^\w-]/g, "")}-${crypto.randomUUID()}`);
  return agentIds.get(name);
};
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  // The stop gate's per-agent state files: this run's projects (their names
  // hold the end of the project path, so this run's folder name), and every
  // file for an id this run handed out.
  const ids = [...agentIds.values()];
  for (const f of fs.readdirSync(os.tmpdir()))
    if (/^orch-kit-(bounces|vbounces|worktree|start)-/.test(f) && (f.includes(path.basename(tmp)) || ids.some((id) => f.endsWith(`-${id}`) || f.endsWith(`-${id}.json`))))
      fs.rmSync(path.join(os.tmpdir(), f), { recursive: true, force: true });
});

// On a busy machine a process sometimes fails to start at all. That says
// nothing about the hook under test, so retry it, and never read a run that
// didn't happen as an answer.
function spawn(cmd, args, opts) {
  const r = spawnRetry(cmd, args, opts, 5);
  if (r.error) assert.fail(`couldn't run ${cmd} ${args.join(" ")}: ${r.error.message}`);
  return r;
}
// A guard says nothing (exit 0, no output) to allow; anything else is a crash.
const decision = (r) => {
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
};
const reason = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
// The stop gate always exits 0. It lets the agent stop by printing nothing, and
// sends it back with {"decision":"block","reason"} on stdout. An exit 2 with
// the reason on stderr can be read as a non-blocking error (when stderr says a
// file is missing), so it must never be the way it bounces; stderr stays empty.
const gate = (r) => {
  assert.equal(r.status, 0, `stop gate exited ${r.status}: ${r.stderr}`);
  assert.equal(r.stderr, "", "the stop gate writes nothing on stderr");
  if (!r.stdout) return "stop";
  const out = JSON.parse(r.stdout);
  // A loud stop is a stop: allowed, with a message for the user (and the
  // scope warnings file; see stop-gate.mjs's warnLoudly). loudMessage reads it.
  if (out.decision === undefined && typeof out.systemMessage === "string") return "stop";
  assert.equal(out.decision, "block", r.stdout);
  assert.equal(typeof out.reason, "string");
  return "block";
};
const gateReason = (r) => (gate(r) === "block" ? JSON.parse(r.stdout).reason : "");
// The message of a loud stop ("" for a quiet one or a bounce).
const loudMessage = (r) => (gate(r) === "stop" && r.stdout ? JSON.parse(r.stdout).systemMessage : "");

function repo(name, branch) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  spawn("git", ["init", "-q", "-b", "main"], { cwd: dir });
  if (branch !== "main") spawn("git", ["checkout", "-q", "-b", branch], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.copyFileSync(exampleConfig, cfgFile(dir));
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
  return spawn(process.execPath, [path.join(hooks, file)], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("orchestrator guard", () => {
  const env = { CLAUDE_PROJECT_DIR: onFeat };
  const decide = (agent_type, file_path, extra = {}) =>
    decision(runHook("orchestrator-guard.mjs", { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd: onFeat, ...extra }, env));
  test("blocks the orchestrator editing code", () => assert.equal(decide(ORCHESTRATOR, path.join(onFeat, "src", "a.ts")), "deny"));
  test("allows its notes folder", () => assert.equal(decide(ORCHESTRATOR, path.join(onFeat, "docs", "agents", "runs", "x", "brief.md")), "allow"));
  test("blocks .. escapes", () => assert.equal(decide(ORCHESTRATOR, "docs/agents/../../src/a.ts"), "deny"));
  test("allows its scratchpad", () =>
    assert.equal(decide(ORCHESTRATOR, path.join(tmp, "scratch", "n.md"), { scratchpad_dir: path.join(tmp, "scratch") }), "allow"));
  test("blocks a sibling of the scratchpad", () =>
    assert.equal(decide(ORCHESTRATOR, path.join(tmp, "scratch-x", "n.md"), { scratchpad_dir: path.join(tmp, "scratch") }), "deny"));
  test("allows its memory folder", () => {
    const slug = path.resolve(onFeat).replace(/[^a-zA-Z0-9]/g, "-");
    assert.equal(decide(ORCHESTRATOR, path.join(os.homedir(), ".claude", "projects", slug, "memory", "m.md")), "allow");
  });
  test("leaves implementers alone", () => assert.equal(decide(IMPLEMENTER, path.join(onFeat, "src", "a.ts")), "allow"));
  test("leaves normal sessions alone", () => assert.equal(decide(undefined, path.join(onFeat, "src", "a.ts")), "allow"));
});

describe("implementer stop gate", () => {
  const proj = repo("stop-gate", "feat/x");
  const setVerify = (cmd) => {
    const p = cfgFile(proj);
    const c = JSON.parse(fs.readFileSync(p, "utf8"));
    fs.writeFileSync(p, JSON.stringify({ ...c, verifyCommand: cmd }));
  };
  const stop = (input) => gate(runHook("implementer-stop.mjs", { cwd: proj, ...input }, { CLAUDE_PROJECT_DIR: proj }));
  test("passes when verify passes", () => {
    setVerify('node -e "process.exit(0)"');
    assert.equal(stop({ agent_id: AID("a1") }), "stop");
  });
  test("sends back twice, then lets it stop, then a resumed run is gated again", () => {
    setVerify('node -e "process.exit(1)"');
    assert.deepEqual([1, 2, 3, 4].map(() => stop({ agent_id: AID("b1") })), ["block", "block", "stop", "block"]);
    setVerify('node -e "process.exit(0)"');
    assert.equal(stop({ agent_id: AID("b1") }), "stop"); // and clears the counter
  });
  test("without an agent id it bounces once", () => {
    setVerify('node -e "process.exit(1)"');
    assert.equal(stop({}), "block");
    assert.equal(stop({ stop_hook_active: true }), "stop");
  });
  // Claude Code reads an exit 2 with empty stdout whose stderr says a file is
  // missing as a non-blocking error, which would let the agent stop unverified.
  test("a verify failure that mentions a missing file still blocks", () => {
    setVerify(`node -e "console.log('Error: ENOENT: No such file or directory, open x.json'); process.exit(1)"`);
    const r = runHook("implementer-stop.mjs", { cwd: proj, agent_id: AID("c1") }, { CLAUDE_PROJECT_DIR: proj });
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /No such file or directory/);
  });
});

// --- parallel tickets: a real repo with a ticket worktree ---------------------

const g = (args, cwd) => {
  const r = spawn("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
// A committed repo on main whose verify command fails while a FAIL file
// exists in the folder it runs in, printing the file's text on stderr.
// Without `config` it has no .claude/orchestrator-kit.json: not a kit repo.
function mkrepo(name, { config = true } = {}) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(d, "scripts", "verify.mjs"),
    'import fs from "node:fs";\nif (fs.existsSync("FAIL")) {\n  process.stderr.write(fs.readFileSync("FAIL", "utf8"));\n  process.exit(1);\n}\n',
  );
  const c = JSON.parse(fs.readFileSync(exampleConfig, "utf8"));
  if (config) fs.writeFileSync(cfgFile(d), JSON.stringify({ ...c, verifyCommand: "node scripts/verify.mjs" }));
  else fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { verify: "node scripts/verify.mjs" } }));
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

// --- when the hooks can't tell: git with no answer, odd folders, bad config ----

// A repo (on main, with a ticket worktree) whose .git/config has a bad line:
// every git command in it exits 128 with "fatal: bad config line ...". Git
// uses 128 for any fatal error, so that must not read as "not a checkout".
const corrupt = mkrepo("corrupt");
g(["worktree", "add", "-q", path.join(corrupt, ".claude", "worktrees", "abc-2"), "-b", "feat/abc-2-x"], corrupt);
fs.appendFileSync(path.join(corrupt, ".git", "config"), NL + "[[[bad" + NL);
// A real folder outside any repo: git says "not a git repository". It has the
// kit config, so the hooks treat it as a kit project and ask git.
const plain = path.join(tmp, "plain");
fs.mkdirSync(path.join(plain, ".claude"), { recursive: true });
fs.copyFileSync(exampleConfig, cfgFile(plain));
// The same answer must hold when the user's locale would translate git's message.
const german = { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" };

// Runs a hook with only `bin` on PATH, so git is whatever `bin` holds (or
// missing). `input` is sent as is when it's a string.
const withoutPath = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
const runIn = (bin, file, input, project = main) =>
  spawn(process.execPath, [path.join(hooks, file)], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...withoutPath, PATH: bin, CLAUDE_PROJECT_DIR: project },
  });
const noGit = path.join(tmp, "bin-empty"); // a PATH with no git on it
fs.mkdirSync(noGit);
// A git that starts but gives no answer: it runs node on a script named after
// its first argument in the folder it runs in (`git branch ...` runs
// ./branch), and with no such script node exits 1. Stands in for git dying at
// start-up (on Windows, exit 0xC0000142) or failing in some other way.
const brokenGit = path.join(tmp, "bin-broken");
fs.mkdirSync(brokenGit);
if (process.platform === "win32") {
  const exe = path.join(brokenGit, "git.exe");
  try {
    fs.linkSync(process.execPath, exe);
  } catch {
    fs.copyFileSync(process.execPath, exe);
  }
} else {
  const sh = path.join(brokenGit, "git");
  fs.writeFileSync(sh, `#!/bin/sh\n[ -f "$1" ] && exec "${process.execPath}" "$@"\nexit 1\n`);
  fs.chmodSync(sh, 0o755);
}
// A folder where that broken git answers from scripts: `scripts(dir)` maps a
// git subcommand to the JS it runs there. Used for answers real git only gives
// in a race (it finds the main checkout, then contradicts itself). Each has
// the kit config.
function fakeCheckout(name, scripts) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
  fs.copyFileSync(exampleConfig, cfgFile(d));
  for (const [sub, js] of Object.entries(scripts(d))) fs.writeFileSync(path.join(d, sub), js);
  return d;
}
const says = (text) => `process.stdout.write(${JSON.stringify(text)});\n`;
const notARepo =
  'process.stderr.write("fatal: not a git repository (or any of the parent directories): .git\\n"); process.exit(128);\n';
// A repo whose orchestrator-kit.json exists but isn't valid JSON (a trailing
// comma). It protects `develop`, and it's on develop: falling back to the
// defaults would protect only main and let a commit here through.
const badConfig = repo("bad-config", "develop");
fs.writeFileSync(cfgFile(badConfig), '{ "protectedBranches": ["develop"], }\n');
// A repo with no orchestrator-kit.json at all: not a kit repo.
const noConfig = path.join(tmp, "no-config");
fs.mkdirSync(noConfig);
g(["init", "-q", "-b", "main"], noConfig);

describe("command guard: following cd, git -C and subshells to the branch", () => {
  // No open PR for any branch: these cases are about protected branches, not the PR gates.
  const v = (cmd, where, ps = false) => check(cmd, where, ps, config, 0, where, { openPr: () => null })?.decision ?? "allow";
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
  test("blocks code in the main checkout", () => assert.equal(v(IMPLEMENTER, path.join(main, "src", "a.ts")), "deny"));
  test("allows code in a worktree", () => assert.equal(v(IMPLEMENTER, path.join(wt, "src", "a.ts")), "allow"));
  test("relative path from the worktree", () => assert.equal(v(IMPLEMENTER, "src/a.ts", wt), "allow"));
  test("CLAUDE_PROJECT_DIR inside a worktree still finds the main checkout", () =>
    assert.equal(v(IMPLEMENTER, path.join(main, "src", "a.ts"), wt, wt), "deny"));
  test("allows the notes folder in the main checkout", () =>
    assert.equal(v(IMPLEMENTER, path.join(main, "docs", "agents", "mockups", "m.html")), "allow"));
  test("blocks .. out of the notes folder", () =>
    assert.equal(v(IMPLEMENTER, path.join(main, "docs", "agents", "..", "..", "src", "a.ts")), "deny"));
  test("allows files outside the repo", () => assert.equal(v(IMPLEMENTER, path.join(tmp, "x.md")), "allow"));
  test("leaves other agents alone", () => assert.equal(v("claude", path.join(main, "src", "a.ts")), "allow"));
  test("no worktrees: main checkout is fine", () =>
    assert.equal(v(IMPLEMENTER, path.join(solo, "src", "a.ts"), solo, solo), "allow"));
  test("main checkout on a feature branch is fine", () => {
    g(["checkout", "-q", "-b", "feat/solo-work"], main);
    try {
      assert.equal(v(IMPLEMENTER, path.join(main, "src", "a.ts")), "allow");
    } finally {
      g(["checkout", "-q", "main"], main);
    }
  });
});

// From Claude Code v2.1.271 an agent may hand its report over with the
// SubagentHandback tool: last_assistant_message then holds only its closing
// text, and the report is that call's `message` input in its transcript.
// These are the entry shapes Claude Code writes.
const handback = (message) =>
  JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_x", name: "SubagentHandback", input: { message } }] },
  });
const toolResult = JSON.stringify({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x" }] },
});
const brief = JSON.stringify({ type: "user", message: { content: "brief" } });
// A SendMessage resume: the start of a new run in the same transcript.
const coordinator = (text) =>
  JSON.stringify({
    type: "user",
    isMeta: true,
    origin: { kind: "coordinator" },
    message: { role: "user", content: `The coordinator sent a message while you were working:${NL}${text}` },
  });
const said = (text) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const hookFeedback = JSON.stringify({
  type: "user",
  isMeta: true,
  hookText: true,
  hookTextLead: "Stop hook feedback",
  message: { content: `Stop hook feedback:${NL}npm run verify failed in ...` },
});
const enforceNudge = JSON.stringify({
  type: "user",
  isMeta: true,
  message: { content: "[handback-send-enforce] Your report has not been delivered. Call SubagentHandback." },
});
let transcripts = 0;
const transcript = (...entries) => {
  const t = path.join(tmp, `handback-${transcripts++}.jsonl`);
  fs.writeFileSync(t, entries.join(NL));
  return t;
};
const closing = "Report delivered.";
const asksForLine = /End your report with a line `WORKTREE: <absolute path>`/;

describe("implementer stop gate: worktrees", () => {
  const stop = (input, project = main) => runHook("implementer-stop.mjs", { cwd: main, ...input }, { CLAUDE_PROJECT_DIR: project });
  let n = 0;
  const id = () => AID(`wt-${n++}`);
  const withFail = (dir, fn) => {
    fs.writeFileSync(path.join(dir, "FAIL"), "");
    try {
      return fn();
    } finally {
      fs.rmSync(path.join(dir, "FAIL"));
    }
  };
  test("passes when verify passes in the named worktree", () =>
    assert.equal(gate(stop({ agent_id: id(), last_assistant_message: `Done.${NL}WORKTREE: ${wt}` })), "stop"));
  test("reads a markdown-wrapped line", () =>
    assert.equal(gate(stop({ agent_id: id(), last_assistant_message: `- **WORKTREE:** ${BT}${wt}${BT}` })), "stop"));
  if (process.platform === "win32")
    test("reads a Git Bash path", () =>
      assert.equal(gate(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${bash(wt)}` })), "stop"));
  test("runs verify in the worktree, not the main checkout", () =>
    withFail(wt, () => {
      const r = stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${wt}` });
      assert.equal(gate(r), "block");
      assert.match(gateReason(r), /failed in .*abc-1/);
    }));
  test("a failing main checkout doesn't block a passing worktree", () =>
    withFail(main, () => assert.equal(gate(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${wt}` })), "stop")));
  test("the main checkout can be named (e.g. a mockup-only run)", () =>
    withFail(wt, () => assert.equal(gate(stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${main}` })), "stop")));
  test("missing line while worktrees exist bounces twice, then lets it stop", () => {
    const a = id();
    assert.deepEqual([1, 2, 3].map(() => gate(stop({ agent_id: a, last_assistant_message: "Done." }))), ["block", "block", "stop"]);
  });
  test("a follow-up report without the line reuses the earlier folder", () => {
    const a = id();
    withFail(wt, () => assert.equal(gate(stop({ agent_id: a, last_assistant_message: `WORKTREE: ${wt}` })), "block"));
    assert.equal(gate(stop({ agent_id: a, last_assistant_message: "Fixed the lint." })), "stop");
  });
  test("a BLOCKED report may stop without the line", () =>
    assert.equal(gate(stop({ agent_id: id(), last_assistant_message: "BLOCKED: which colour?" })), "stop"));
  test("a bogus path bounces", () => {
    const r = stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${path.join(tmp, "nope")}` });
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /isn't a checkout/);
  });
  test("no worktrees: the main checkout without the line", () =>
    assert.equal(gate(stop({ agent_id: id(), last_assistant_message: "Done.", cwd: solo }, solo)), "stop"));
  test("falls back to the transcript", () => {
    const t = path.join(tmp, "t.jsonl");
    fs.writeFileSync(
      t,
      [
        JSON.stringify({ type: "user", message: { content: "go" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `ok${NL}WORKTREE: ${wt}` }] } }),
      ].join(NL),
    );
    withFail(main, () => assert.equal(gate(stop({ agent_id: id(), agent_transcript_path: t })), "stop"));
  });

  // The report handed over with SubagentHandback.
  const handedBack = (t, extra = {}) => stop({ agent_id: id(), agent_transcript_path: t, last_assistant_message: closing, ...extra });
  test("a WORKTREE line only in the handback report runs verify there", () => {
    const t = transcript(
      JSON.stringify({ type: "user", message: { content: "go" } }),
      "{not json", // one broken line doesn't hide the rest
      handback(`Done: the slice.${NL}${NL}WORKTREE: ${wt}`),
      toolResult,
    );
    assert.equal(gate(handedBack(t)), "stop");
    withFail(wt, () => assert.match(gateReason(handedBack(t)), /failed in .*abc-1/));
  });
  test("the last handback wins over an older one", () => {
    const t = transcript(
      handback(`First go.${NL}WORKTREE: ${main}`),
      toolResult,
      JSON.stringify({ type: "user", message: { content: "fix the lint" } }),
      handback(`Second go.${NL}WORKTREE: ${wt}`),
      toolResult,
    );
    withFail(wt, () => assert.match(gateReason(handedBack(t)), /failed in .*abc-1/));
  });
  test("a BLOCKED handback report may stop without the line", () => {
    const t = transcript(handback(`BLOCKED: which colour?${NL}${NL}Options: red, blue.`), toolResult);
    assert.equal(gate(handedBack(t)), "stop");
  });
  test("an unreadable transcript: asks for the line as before", () =>
    assert.match(gateReason(handedBack(path.join(tmp, "missing.jsonl"))), asksForLine));
  // A SendMessage resume adds to the same transcript, so a handback from an
  // earlier run is still in it. Only one written after the latest coordinator
  // message is the current run's report.
  test("a handback from before a resume doesn't stand in for the current run", () => {
    const t = transcript(brief, handback(`BLOCKED: which colour?${NL}Options: red, blue.`), toolResult, coordinator("Use red."), said("Done, used red."));
    assert.match(gateReason(handedBack(t, { last_assistant_message: "Done." })), asksForLine);
    // Without a final message, the current run's last text is the report.
    assert.match(gateReason(stop({ agent_id: id(), agent_transcript_path: t })), asksForLine);
  });
  test("a handback after a coordinator message counts", () => {
    const toWorktree = transcript(
      brief,
      handback("BLOCKED: which colour?"),
      toolResult,
      coordinator("Use red."),
      handback(`Done, used red.${NL}WORKTREE: ${wt}`),
      toolResult,
    );
    withFail(wt, () => assert.match(gateReason(handedBack(toWorktree)), /failed in .*abc-1/));
    const blockedNow = transcript(
      brief,
      handback(`Done.${NL}WORKTREE: ${wt}`),
      toolResult,
      coordinator("Now make it blue."),
      handback("BLOCKED: which blue?"),
      toolResult,
    );
    withFail(wt, () => assert.equal(gate(handedBack(blockedNow)), "stop"));
  });
  test("a handback after stop-hook feedback or the enforce nudge counts", () => {
    const t = transcript(
      brief,
      coordinator("Fix the lint."),
      said("Fixed."),
      hookFeedback,
      said("Added the line."),
      enforceNudge,
      handback(`Fixed the lint.${NL}WORKTREE: ${wt}`),
      toolResult,
    );
    withFail(wt, () => assert.match(gateReason(handedBack(t)), /failed in .*abc-1/));
  });
});

// --- the kit acts only in kit repos, and only for its own agents ------------

// A hook that does nothing: exit 0, nothing on stdout or stderr.
const silent = (r) => {
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
};
// Plugin hooks run in every repo. One without .claude/orchestrator-kit.json
// isn't a kit repo, so every hook allows or lets the agent stop, even for the
// kit's own (namespaced) agents, and even where it would otherwise deny: a
// ticket worktree exists, the main checkout is on main, verify fails.
describe("not a kit repo (no .claude/orchestrator-kit.json): every hook does nothing", () => {
  const nokit = mkrepo("no-kit", { config: false });
  const nokitWt = path.join(nokit, ".claude", "worktrees", "abc-3");
  g(["worktree", "add", "-q", nokitWt, "-b", "feat/abc-3-x"], nokit);
  fs.writeFileSync(path.join(nokit, "FAIL"), "verify fails here");
  fs.writeFileSync(path.join(nokitWt, "FAIL"), "verify fails here");
  const run = (file, input, bin) =>
    bin ? runIn(bin, file, input, nokit) : runHook(file, input, { CLAUDE_PROJECT_DIR: nokit });
  const src = path.join(nokit, "src", "a.ts");

  test("the config loader says so", () => assert.equal(loadConfig(nokit), null));
  for (const bin of [null, noGit])
    describe(bin ? "git can't run" : "git works", () => {
      test("orchestrator guard: the kit's orchestrator editing code", () =>
        silent(run("orchestrator-guard.mjs", { agent_type: ORCHESTRATOR, tool_name: "Edit", tool_input: { file_path: src }, cwd: nokit }, bin)));
      test("implementer guard: the kit's implementer editing the main checkout", () =>
        silent(run("implementer-guard.mjs", { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: src }, cwd: nokit }, bin)));
      for (const command of ["git push origin main", "git commit -m x", "gh pr merge 1 --squash", "gh pr merge 1 --merge", "npx supabase db push"])
        test(`command guard: ${command}`, () =>
          silent(run("command-guard.mjs", { agent_type: ORCHESTRATOR, tool_name: "Bash", tool_input: { command }, cwd: nokit }, bin)));
      for (const msg of ["Done.", `Done.${NL}WORKTREE: ${nokitWt}`])
        test(`stop gate: the kit's implementer stops though verify fails (${msg.includes("WORKTREE") ? "worktree" : "no line"})`, () =>
          silent(run("implementer-stop.mjs", { agent_type: IMPLEMENTER, agent_id: AID("nokit"), last_assistant_message: msg, cwd: nokit }, bin)));
    });
  for (const file of ["orchestrator-guard.mjs", "implementer-guard.mjs", "command-guard.mjs", "implementer-stop.mjs"])
    test(`${file}: unreadable hook input`, () => silent(runIn(noGit, file, "{", nokit)));
  // No config anywhere above the project folder either.
  for (const [label, project] of [
    ["ticket worktree", nokitWt],
    ["subfolder", path.join(nokit, "scripts")],
  ])
    test(`CLAUDE_PROJECT_DIR is a ${label}: every hook still does nothing`, () => {
      const env = { CLAUDE_PROJECT_DIR: project };
      const at = { cwd: project };
      silent(runHook("orchestrator-guard.mjs", { ...at, agent_type: ORCHESTRATOR, tool_name: "Edit", tool_input: { file_path: src } }, env));
      silent(runHook("implementer-guard.mjs", { ...at, agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: src } }, env));
      for (const command of [`git -C ${fwd(nokit)} commit -m x`, "gh pr merge 1 --squash", "npx supabase db push"])
        silent(runHook("command-guard.mjs", { ...at, tool_name: "Bash", tool_input: { command } }, env));
      silent(
        runHook(
          "implementer-stop.mjs",
          { ...at, agent_type: IMPLEMENTER, agent_id: AID(`nokit-${label.length}`), last_assistant_message: `WORKTREE: ${nokitWt}` },
          env,
        ),
      );
    });
  test("the worktree script refuses to run", () => {
    const r = spawn(process.execPath, [path.join(plugin, "scripts", "worktree.mjs"), "list"], { cwd: nokit, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /isn't set up for the orchestrator kit: there's no .*orchestrator-kit\.json/);
  });
});

// In a kit repo, a bare "orchestrator" or "implementer" (a project's own copy
// of an agent, say) isn't the kit's agent: plugin agents are namespaced.
describe("bare agent names aren't the kit's agents", () => {
  const fail = (fn) => {
    fs.writeFileSync(path.join(wt, "FAIL"), "");
    try {
      return fn();
    } finally {
      fs.rmSync(path.join(wt, "FAIL"));
    }
  };
  const editIn = (file, agent_type, file_path) =>
    decision(runHook(file, { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd: main }, { CLAUDE_PROJECT_DIR: main }));
  const code = path.join(main, "src", "a.ts");
  test("orchestrator guard: bare orchestrator is left alone, the kit's is blocked", () => {
    assert.equal(editIn("orchestrator-guard.mjs", "orchestrator", code), "allow");
    assert.equal(editIn("orchestrator-guard.mjs", ORCHESTRATOR, code), "deny");
  });
  test("implementer guard: bare implementer is left alone, the kit's is blocked", () => {
    assert.equal(editIn("implementer-guard.mjs", "implementer", code), "allow");
    assert.equal(editIn("implementer-guard.mjs", IMPLEMENTER, code), "deny");
  });
  test("other plugins' agents of the same name are left alone", () => {
    assert.equal(editIn("orchestrator-guard.mjs", "other-kit:orchestrator", code), "allow");
    assert.equal(editIn("implementer-guard.mjs", "other-kit:implementer", code), "allow");
  });
  test("stop gate: bare implementer may stop, the kit's is sent back", () =>
    fail(() => {
      const stop = (agent_type) =>
        gate(
          runHook(
            "implementer-stop.mjs",
            { agent_type, agent_id: AID(`bare-${agent_type.length}`), last_assistant_message: `WORKTREE: ${wt}`, cwd: main },
            { CLAUDE_PROJECT_DIR: main },
          ),
        );
      assert.equal(stop("implementer"), "stop");
      assert.equal(stop(IMPLEMENTER), "block");
    }));
});

// A session can start in a ticket worktree (`claude -w`, or cd'ing there) or
// a subfolder, so CLAUDE_PROJECT_DIR isn't always the main checkout. The
// config is found by walking up from it. In the design's default "just for
// me" mode the config is gitignored, so only the main checkout has it: a
// session in a worktree must still be guarded by it.
describe("config found above the project folder (worktree or subfolder sessions)", () => {
  const gi = mkrepo("gitignored-config", { config: false });
  fs.writeFileSync(path.join(gi, ".gitignore"), [".claude/orchestrator-kit.json", ".claude/worktrees/", ""].join(NL));
  g(["add", ".gitignore"], gi);
  g(["commit", "-qm", "ignore the kit config"], gi);
  const c = JSON.parse(fs.readFileSync(exampleConfig, "utf8"));
  fs.writeFileSync(cfgFile(gi), JSON.stringify({ ...c, verifyCommand: "node scripts/verify.mjs" }));
  const giWt = path.join(gi, ".claude", "worktrees", "abc-5");
  g(["worktree", "add", "-q", giWt, "-b", "feat/abc-5-x"], gi);
  const giSub = path.join(gi, "src");
  fs.mkdirSync(giSub);
  test("the worktree has no config of its own", () => assert.equal(fs.existsSync(cfgFile(giWt)), false));

  for (const [label, project] of [
    ["ticket worktree", giWt],
    ["subfolder", giSub],
  ])
    describe(`CLAUDE_PROJECT_DIR is a ${label}`, () => {
      const env = { CLAUDE_PROJECT_DIR: project };
      const cmd = (command) =>
        runHook("command-guard.mjs", { agent_type: ORCHESTRATOR, tool_name: "Bash", tool_input: { command }, cwd: project }, env);
      const edit = (file, agent_type, file_path) =>
        runHook(file, { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd: project }, env);
      for (const command of ["npx supabase db push", `git -C ${fwd(gi)} commit -m x`, `cd ${fwd(gi)} && git commit -m x`, "gh pr merge 1 --squash"])
        test(`command guard denies ${command.replace(fwd(gi), "<main>")}`, () => assert.equal(decision(cmd(command)), "deny"));
      test("command guard still asks for a merge", () => assert.equal(decision(cmd("gh pr merge 1 --merge")), "ask"));
      test("orchestrator guard: code is denied, the main checkout's notes folder is allowed", () => {
        const r = edit("orchestrator-guard.mjs", ORCHESTRATOR, path.join(gi, "src", "a.ts"));
        assert.equal(decision(r), "deny");
        assert.match(reason(r), /doesn't edit/);
        assert.equal(decision(edit("orchestrator-guard.mjs", ORCHESTRATOR, path.join(gi, "docs", "agents", "b.md"))), "allow");
      });
      test("implementer guard: an edit of the main checkout is denied", () => {
        const r = edit("implementer-guard.mjs", IMPLEMENTER, path.join(gi, "src", "a.ts"));
        assert.equal(decision(r), "deny");
        assert.match(reason(r), /is in the main checkout/);
        assert.equal(decision(edit("implementer-guard.mjs", IMPLEMENTER, path.join(giWt, "src", "a.ts"))), "allow");
      });
      test("stop gate: runs verify in the named worktree and sends back on failure", () => {
        fs.writeFileSync(path.join(giWt, "FAIL"), "boom in the worktree");
        try {
          const r = runHook(
            "implementer-stop.mjs",
            { agent_type: IMPLEMENTER, agent_id: AID(`gi-${label.length}`), last_assistant_message: `WORKTREE: ${giWt}`, cwd: project },
            env,
          );
          assert.equal(gate(r), "block");
          assert.match(gateReason(r), /failed in .*abc-5[\s\S]*boom in the worktree/);
        } finally {
          fs.rmSync(path.join(giWt, "FAIL"));
        }
      });
    });

  // When the main checkout and the worktree's branch both have a config, the
  // implementer guard and stop gate use the main checkout's, as the legacy
  // hooks did: a ticket branch can't loosen its own checks.
  test("the main checkout's config wins over a ticket branch's own copy", () => {
    const d = mkrepo("diverged-config");
    const dWt = path.join(d, ".claude", "worktrees", "abc-6");
    g(["worktree", "add", "-q", dWt, "-b", "feat/abc-6-x"], d);
    fs.writeFileSync(cfgFile(dWt), JSON.stringify({ protectedBranches: [], verifyCommand: 'node -e "process.exit(0)"' }));
    g(["commit", "-qam", "loosen the checks"], dWt);
    const env = { CLAUDE_PROJECT_DIR: dWt };
    const r = runHook("implementer-guard.mjs", { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(d, "src", "a.ts") }, cwd: dWt }, env);
    assert.equal(decision(r), "deny");
    fs.writeFileSync(path.join(dWt, "FAIL"), "");
    try {
      const s = runHook("implementer-stop.mjs", { agent_type: IMPLEMENTER, agent_id: AID("div"), last_assistant_message: `WORKTREE: ${dWt}`, cwd: dWt }, env);
      assert.equal(gate(s), "block");
    } finally {
      fs.rmSync(path.join(dWt, "FAIL"));
    }
  });
  // And when only the ticket branch has a config (the kit is being set up in
  // that ticket), a session there is guarded by it.
  test("a config only on the ticket branch still guards a session there", () => {
    const d = mkrepo("branch-only-config", { config: false });
    const dWt = path.join(d, ".claude", "worktrees", "abc-7");
    g(["worktree", "add", "-q", dWt, "-b", "feat/abc-7-x"], d);
    fs.mkdirSync(path.join(dWt, ".claude"), { recursive: true });
    fs.copyFileSync(exampleConfig, cfgFile(dWt));
    const env = { CLAUDE_PROJECT_DIR: dWt };
    const r = runHook("implementer-guard.mjs", { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(d, "src", "a.ts") }, cwd: dWt }, env);
    assert.equal(decision(r), "deny");
  });
  // ~/.claude is Claude Code's user folder, not a project's: a config there
  // doesn't make every folder under home a kit repo.
  // The project is a plain folder (no .git), so only the home skip stops the
  // walk from taking the home folder's config; the command is one that config
  // blocks.
  const fakeHome = path.join(tmp, "fake-home");
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.copyFileSync(exampleConfig, cfgFile(fakeHome));
  const underHome = path.join(fakeHome, "code", "some-folder");
  fs.mkdirSync(underHome, { recursive: true });
  const fromHome = (home) =>
    runHook(
      "command-guard.mjs",
      { tool_name: "Bash", tool_input: { command: "npx supabase db push" }, cwd: underHome },
      { CLAUDE_PROJECT_DIR: underHome, HOME: home, USERPROFILE: home },
    );
  test("a config in the home folder's .claude is ignored", () => silent(fromHome(fakeHome)));
  test("the home folder is matched whatever the drive letter's case", { skip: process.platform !== "win32" && "Windows only" }, () =>
    silent(fromHome(fakeHome.replace(/^[A-Z]:/, (d) => d.toLowerCase()))));
});

// The config is found by repo, not just by folder: a worktree outside the main
// checkout (or reached through a junction or symlink) finds the main
// checkout's config from its .git file, and a repo nested inside a kit repo
// (its own .git folder, or a submodule's .git file) isn't the kit's.
describe("config found by repo: outside worktrees, links, nested repos", () => {
  const kitMain = mkrepo("boundary-kit", { config: false });
  fs.writeFileSync(path.join(kitMain, ".gitignore"), [".claude/orchestrator-kit.json", ".claude/worktrees/", "vendor/", "libs/", "odd/", ""].join(NL));
  g(["add", ".gitignore"], kitMain);
  g(["commit", "-qm", "ignore"], kitMain);
  const c = JSON.parse(fs.readFileSync(exampleConfig, "utf8"));
  fs.writeFileSync(cfgFile(kitMain), JSON.stringify({ ...c, verifyCommand: "node scripts/verify.mjs" }));
  // A sibling worktree: `git worktree add ../boundary-kit-x`.
  const sibling = path.join(tmp, "boundary-kit-x");
  g(["worktree", "add", "-q", sibling, "-b", "feat/abc-8-x"], kitMain);
  // A worktree inside the checkout, and a junction / symlink to it elsewhere.
  const inner = path.join(kitMain, ".claude", "worktrees", "abc-9");
  g(["worktree", "add", "-q", inner, "-b", "feat/abc-9-x"], kitMain);
  const link = path.join(tmp, "link-to-abc-9");
  let linkError = null;
  try {
    fs.symlinkSync(inner, link, process.platform === "win32" ? "junction" : "dir");
  } catch (e) {
    linkError = `can't create a ${process.platform === "win32" ? "junction" : "symlink"} here: ${e.code ?? e.message}`;
  }

  const enforces = (project, worktree) => {
    const env = { CLAUDE_PROJECT_DIR: project };
    const at = { cwd: project };
    const cmd = (command) => decision(runHook("command-guard.mjs", { ...at, tool_name: "Bash", tool_input: { command } }, env));
    assert.equal(cmd("npx supabase db push"), "deny");
    assert.equal(cmd(`git -C ${fwd(kitMain)} commit -m x`), "deny");
    assert.equal(cmd("gh pr merge 1 --squash"), "deny");
    const code = path.join(kitMain, "src", "a.ts");
    const edit = (file, agent_type) =>
      decision(runHook(file, { ...at, agent_type, tool_name: "Edit", tool_input: { file_path: code } }, env));
    assert.equal(edit("orchestrator-guard.mjs", ORCHESTRATOR), "deny");
    assert.equal(edit("implementer-guard.mjs", IMPLEMENTER), "deny");
    fs.writeFileSync(path.join(worktree, "FAIL"), "boom");
    try {
      const r = runHook(
        "implementer-stop.mjs",
        { ...at, agent_type: IMPLEMENTER, agent_id: AID(`bnd-${path.basename(project)}`), last_assistant_message: `WORKTREE: ${worktree}` },
        env,
      );
      assert.equal(gate(r), "block");
      assert.match(gateReason(r), /failed in [\s\S]*boom/);
    } finally {
      fs.rmSync(path.join(worktree, "FAIL"));
    }
  };
  test("a sibling worktree outside the main checkout: every hook enforces", () => {
    assert.equal(fs.existsSync(cfgFile(sibling)), false);
    enforces(sibling, sibling);
  });
  test("a subfolder of the sibling worktree: enforces too", () => {
    const sub = path.join(sibling, "scripts");
    enforces(sub, sibling);
  });
  test("a junction or symlink to a worktree: every hook enforces", { skip: linkError ?? false }, () => enforces(link, inner));
  // A link to a subfolder has no .git file of its own to follow, so only
  // resolving the link finds the repo.
  const subLink = path.join(tmp, "link-to-kit-scripts");
  if (!linkError) fs.symlinkSync(path.join(kitMain, "scripts"), subLink, process.platform === "win32" ? "junction" : "dir");
  test("a junction or symlink to a subfolder of the main checkout: every hook enforces", { skip: linkError ?? false }, () =>
    enforces(subLink, inner));

  // Repos nested inside the kit repo.
  const nested = path.join(kitMain, "vendor", "other");
  fs.mkdirSync(nested, { recursive: true });
  g(["init", "-q", "-b", "main"], nested);
  const submodule = path.join(kitMain, "libs", "sub");
  fs.mkdirSync(submodule, { recursive: true });
  fs.writeFileSync(path.join(submodule, ".git"), "gitdir: ../../.git/modules/sub\n");
  const noOp = (project) => {
    const env = { CLAUDE_PROJECT_DIR: project };
    const at = { cwd: project };
    const code = path.join(project, "a.ts");
    silent(runHook("orchestrator-guard.mjs", { ...at, agent_type: ORCHESTRATOR, tool_name: "Edit", tool_input: { file_path: code } }, env));
    silent(runHook("implementer-guard.mjs", { ...at, agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: code } }, env));
    for (const command of ["npx supabase db push", "git commit -m x", "gh pr merge 1 --squash"])
      silent(runHook("command-guard.mjs", { ...at, tool_name: "Bash", tool_input: { command } }, env));
    silent(runHook("implementer-stop.mjs", { ...at, agent_type: IMPLEMENTER, agent_id: AID("nest"), last_assistant_message: "Done." }, env));
  };
  test("a repo nested inside a kit repo: every hook does nothing", () => noOp(nested));
  test("a subfolder of the nested repo: every hook does nothing", () => {
    const sub = path.join(nested, "src");
    fs.mkdirSync(sub, { recursive: true });
    noOp(sub);
  });
  test("a submodule-style .git file: every hook does nothing", () => noOp(submodule));
  test("the worktree script refuses to run in the nested repo", () => {
    const r = spawn(process.execPath, [path.join(plugin, "scripts", "worktree.mjs"), "list"], { cwd: nested, encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /isn't set up for the orchestrator kit/);
  });
  test("the worktree script works from the sibling worktree", () => {
    const r = spawn(process.execPath, [path.join(plugin, "scripts", "worktree.mjs"), "list"], { cwd: sibling, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /boundary-kit-x {2}feat\/abc-8-x/);
  });
  // A .git file that can't be understood: can't tell, so deny (and the stop
  // gate sends back), never allow.
  test("a .git file without a gitdir line fails closed", () => {
    const odd = path.join(kitMain, "odd");
    fs.mkdirSync(odd, { recursive: true });
    fs.writeFileSync(path.join(odd, ".git"), "not a gitfile\n");
    const env = { CLAUDE_PROJECT_DIR: odd };
    const r = runHook("command-guard.mjs", { cwd: odd, tool_name: "Bash", tool_input: { command: "echo hi" } }, env);
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /\.git can't be read \(no gitdir line\)/);
    const e = runHook("orchestrator-guard.mjs", { cwd: odd, agent_type: ORCHESTRATOR, tool_name: "Edit", tool_input: { file_path: path.join(odd, "a") } }, env);
    assert.equal(decision(e), "deny");
    const s = runHook("implementer-stop.mjs", { cwd: odd, agent_type: IMPLEMENTER, agent_id: AID("odd"), last_assistant_message: "Done." }, env);
    assert.equal(gate(s), "block");
    assert.match(gateReason(s), /The stop check failed \(.*\.git can't be read/);
  });
});

describe("command guard: if it can't tell, it blocks", () => {
  const guard = (bin, command, cwd, project = main) =>
    runIn(bin, "command-guard.mjs", { tool_name: "Bash", tool_input: { command }, cwd }, project);
  const unreadable = [
    ["git can't run", (command) => guard(noGit, command, main), /\(.+\)/],
    [
      "git fails (bad .git/config)",
      (command) =>
        runHook("command-guard.mjs", { tool_name: "Bash", tool_input: { command }, cwd: corrupt }, { CLAUDE_PROJECT_DIR: corrupt }),
      /\(exit 128: fatal: bad config line/,
    ],
  ];
  const needBranch = [
    "git commit -m x",
    "git push",
    "git push origin HEAD",
    "git cherry-pick abc123",
    "git revert abc123",
    "git am fix.patch",
    "git merge feat/abc-1-x",
    "git pull origin feat/abc-1-x",
  ];
  for (const [label, attempt, detail] of unreadable)
    for (const command of needBranch)
      test(`${label}: ${command} on main -> deny`, () => {
        const r = attempt(command);
        assert.equal(decision(r), "deny");
        assert.match(reason(r), /Couldn't read the branch in .*: git didn't run \(.+\)\. Run the command again\./);
        assert.match(reason(r), detail);
      });
  test("check() itself denies when git can't answer", () => {
    const cfg = loadConfig(corrupt);
    assert.equal(check("git commit -m x", corrupt, false, cfg)?.decision, "deny");
  });
  test("a folder outside any repo is not a checkout: judged by the session's folder", () => {
    for (const env of [{}, german]) {
      const at = (where) =>
        decision(
          runHook(
            "command-guard.mjs",
            { tool_name: "Bash", tool_input: { command: `cd ${fwd(plain)} && git commit -m x` }, cwd: where },
            { ...env, CLAUDE_PROJECT_DIR: main },
          ),
        );
      assert.equal(at(wt), "allow");
      assert.equal(at(main), "deny");
    }
  });
  test("git can't run: a command that needs no branch is allowed", () => {
    assert.equal(decision(guard(noGit, "echo hi", main)), "allow");
    assert.equal(decision(guard(noGit, "git push origin feat/x", main)), "allow");
  });
  test("git started but gave no answer: deny, and never fall back to the session's folder", () => {
    // `home` answers feat/x through the broken git; `bare` gets no answer.
    const home = fakeCheckout("fake-feat", () => ({ branch: 'console.log("feat/x");\n' }));
    const bare = fakeCheckout("fake-bare", () => ({}));
    assert.equal(decision(guard(brokenGit, "git commit -m x", home)), "allow");
    const r = guard(brokenGit, `git -C ${fwd(bare)} commit -m x`, home);
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /Couldn't read the branch in .*fake-bare: git didn't run \(exit 1/);
    assert.equal(decision(guard(brokenGit, `cd ${fwd(bare)} && git push`, home)), "deny");
  });
  for (const raw of ["not json", "null", "42"])
    test(`unreadable hook input ${JSON.stringify(raw)} -> deny`, () => {
      const r = runIn(noGit, "command-guard.mjs", raw);
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /couldn't read the hook input/);
    });
  test("an error in the guard -> deny", () => {
    // A cwd that isn't a path makes following the `cd` throw.
    const r = runIn(noGit, "command-guard.mjs", { tool_name: "Bash", tool_input: { command: "cd x && echo hi" }, cwd: 5 }, onFeat);
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /The command guard failed/);
  });
});

describe("orchestrator-kit.json: a missing file means not a kit repo, a broken one fails closed", () => {
  test("loadConfig: no file gives null (not a kit repo)", () => assert.equal(loadConfig(noConfig), null));
  test("loadConfig: invalid JSON throws instead of using the defaults", () =>
    assert.throws(() => loadConfig(badConfig), /orchestrator-kit\.json can't be used \(invalid JSON/));
  test("loadConfig: a JSON value that isn't an object throws", () => {
    const d = repo("array-config", "feat/x");
    fs.writeFileSync(cfgFile(d), '["main"]');
    assert.throws(() => loadConfig(d), /not a JSON object/);
  });
  test("loadConfig: a byte-order mark is fine", () => {
    const d = repo("bom-config", "feat/x");
    fs.writeFileSync(cfgFile(d), '\uFEFF{ "protectedBranches": ["trunk"] }');
    assert.deepEqual(loadConfig(d).protectedBranches, ["trunk"]);
  });
  const cmd = (command, project) =>
    runHook("command-guard.mjs", { tool_name: "Bash", tool_input: { command }, cwd: project }, { CLAUDE_PROJECT_DIR: project });
  test("command guard: a broken config denies, with the reason", () => {
    for (const command of ["git commit -m x", "echo hi"]) {
      const r = cmd(command, badConfig);
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /orchestrator-kit\.json can't be used/);
    }
  });
  test("command guard: no config file guards nothing", () => {
    assert.equal(decision(cmd("git commit -m x", noConfig)), "allow");
    assert.equal(decision(cmd("echo hi", noConfig)), "allow");
  });
  test("orchestrator guard: a broken config denies, even in the notes folder", () => {
    const r = runHook(
      "orchestrator-guard.mjs",
      { agent_type: ORCHESTRATOR, tool_name: "Edit", tool_input: { file_path: path.join(badConfig, "docs", "agents", "b.md") }, cwd: badConfig },
      { CLAUDE_PROJECT_DIR: badConfig },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /orchestrator-kit\.json can't be used/);
  });
  test("implementer guard: a broken config denies", () => {
    const r = runHook(
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(badConfig, "src", "a.ts") }, cwd: badConfig },
      { CLAUDE_PROJECT_DIR: badConfig },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /orchestrator-kit\.json can't be used/);
  });
  test("other sessions' edits don't read the config", () =>
    assert.equal(
      decision(runHook("orchestrator-guard.mjs", { tool_name: "Edit", tool_input: { file_path: path.join(badConfig, "a.ts") }, cwd: badConfig }, { CLAUDE_PROJECT_DIR: badConfig })),
      "allow",
    ));
  // A value of the wrong type must not quietly turn a rule off: `null` or an
  // object for protectedBranches used to read as "no protected branches", and
  // a string blockedCommands was walked letter by letter.
  const withConfig = (name, value) => {
    const d = repo(name, "main");
    fs.writeFileSync(cfgFile(d), JSON.stringify(value));
    return d;
  };
  const wrong = [
    ["protectedBranches", null],
    ["protectedBranches", { main: true }],
    ["protectedBranches", "main"],
    ["protectedBranches", true],
    ["protectedBranches", 1],
    ["protectedBranches", ["main", ""]],
    ["protectedBranches", ["main", 1]],
    ["blockedCommands", "supabase db push"],
    ["blockedCommands", null],
    ["blockedCommands", [{ args: ["db", "push"] }]],
    ["blockedCommands", [{ command: "supabase", args: "db push" }]],
    ["blockedCommands", [{ command: "supabase", args: ["db", 1] }]],
    ["blockedCommands", ["supabase"]],
    ["merge", null],
    ["merge", true],
    ["merge", ["blockSquash"]],
    ["merge", { blockSquash: "yes" }],
    ["maxVerifyBounces", -1],
    ["maxVerifyBounces", 1.5],
    ["maxVerifyBounces", "2"],
    ["maxVerifyBounces", null],
    ["notesDir", 5],
    ["notesDir", ""],
    ["verifyCommand", ["npm", "test"]],
    ["worktreesDir", null],
    // worktrees outside the main checkout would get no guards
    ["worktreesDir", "../wts/"],
    ["worktreesDir", "a/../../b"],
    ["worktreesDir", path.join(os.tmpdir(), "wts")],
    ...(process.platform === "win32" ? [["worktreesDir", "D:wts"]] : []),
    ["maxTickets", "3"],
    ["worktreeCopy", ".env"],
    ["worktreeSetup", "npm ci"],
    ["worktreeSetup", [{ dir: "apps/web" }]],
    ["ticketPattern", 5],
    ["branchPrefix", null],
    ["conflictingPlugins", "superpowers@claude-plugins-official"],
    ["conflictingPlugins", [""]],
    ["conflictingPlugins", null],
    ["proofPages", "Publish"],
    ["proofPages", "artifact"],
    ["proofPages", ""],
    ["proofPages", true],
    ["proofPages", null],
  ];
  let k = 0;
  for (const [key, value] of wrong)
    test(`loadConfig: ${key} = ${JSON.stringify(value)} throws`, () => {
      const d = withConfig(`typed-${k++}`, { [key]: value });
      assert.throws(() => loadConfig(d), (e) => {
        assert.match(e.message, /orchestrator-kit\.json can't be used/);
        assert.match(e.message, new RegExp(`\`${key}\``));
        return true;
      });
    });
  // People copy the README's example into their config, so it must be
  // plain JSON (no comments) that loadConfig accepts, with every known key.
  test("the README's config example is plain JSON that loads", () => {
    const readme = fs.readFileSync(path.join(kit, "README.md"), "utf8").replace(/\r\n/g, "\n");
    const heading = "## The config: .claude/orchestrator-kit.json";
    assert.ok(readme.includes(heading), `no ${heading} heading`);
    const section = readme.slice(readme.indexOf(heading));
    const m = /```(\w*)\n([\s\S]*?)\n```/.exec(section);
    assert.ok(m, `no code block under ${heading}`);
    assert.equal(m[1], "json");
    const example = JSON.parse(m[2]);
    assert.deepEqual(Object.keys(example).sort(), Object.keys(DEFAULTS).sort());
    const d = withConfig("readme-example", example);
    assert.doesNotThrow(() => loadConfig(d));
  });
  test("a repo has no acceptance library only when its config says false; a config without the key doesn't say", () => {
    assert.equal(DEFAULTS.acceptance, null);
    const load = (name, value) => loadConfig(withConfig(name, value));
    assert.equal(load("acc-none", { notesDir: "docs/agents/" }).acceptance, null);
    assert.equal(needsLibrary(load("acc-unsaid", {})), true);
    assert.equal(needsLibrary(load("acc-true", { acceptance: true })), true);
    assert.equal(needsLibrary(load("acc-false", { acceptance: false })), false);
    assert.equal(needsLibrary(null), true);
    for (const [i, bad] of [null, "false", 0].entries()) assert.throws(() => load(`acc-bad-${i}`, { acceptance: bad }), /`acceptance` must be true or false/);
  });
  test("loadConfig: proofPages is local or publish; a config without it means local", () => {
    assert.equal(DEFAULTS.proofPages, "local");
    assert.equal(loadConfig(withConfig("proof-none", { notesDir: "docs/agents/" })).proofPages, "local");
    for (const v of ["local", "publish"]) assert.equal(loadConfig(withConfig(`proof-${v}`, { proofPages: v })).proofPages, v);
    assert.throws(() => loadConfig(withConfig("proof-bad", { proofPages: "Publish" })), /`proofPages` must be "local" or "publish", not "Publish"/);
  });
  test("loadConfig: worktreesDir outside the checkout is rejected with a clear message, inside is fine", () => {
    assert.throws(() => loadConfig(withConfig("wtdir-out", { worktreesDir: "../wts/" })), /`worktreesDir` must be a folder inside the main checkout.*not "\.\.\/wts\/"/);
    for (const ok of [".claude/worktrees/", "wts", "./a/../wts", "."])
      assert.equal(loadConfig(withConfig(`wtdir-ok-${k++}`, { worktreesDir: ok })).worktreesDir, ok);
  });
  test("loadConfig: present keys of the right type load, missing ones keep their defaults", () => {
    const d = withConfig("typed-ok", {
      protectedBranches: [],
      blockedCommands: [{ command: "rm" }, { command: "supabase", args: ["db", "push"], reason: "no" }],
      merge: { askOwner: false },
      maxVerifyBounces: 0,
      worktreeSetup: ["npm ci", { dir: "apps/web", command: "npm ci" }],
      branchPrefix: "",
      someFutureKey: { anything: 1 },
    });
    const c = loadConfig(d);
    assert.deepEqual(c.protectedBranches, []);
    assert.deepEqual(c.merge, { blockSquash: true, askOwner: false });
    assert.equal(c.maxVerifyBounces, 0);
    assert.equal(c.notesDir, DEFAULTS.notesDir);
    assert.equal(c.verifyCommand, DEFAULTS.verifyCommand);
  });
  for (const value of [null, { main: true }, "main", true])
    test(`command guard: protectedBranches = ${JSON.stringify(value)} denies a commit on main, with the reason`, () => {
      const d = withConfig(`typed-cmd-${k++}`, { protectedBranches: value });
      for (const command of ["git commit -m x", "git push origin main"]) {
        const r = cmd(command, d);
        assert.equal(decision(r), "deny");
        assert.match(reason(r), /orchestrator-kit\.json can't be used .*`protectedBranches`/);
      }
    });
  test("command guard: a string blockedCommands denies, with the reason", () => {
    const d = withConfig("typed-blocked", { blockedCommands: "supabase db push" });
    const r = cmd("npx supabase db push", d);
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /orchestrator-kit\.json can't be used .*`blockedCommands`/);
  });
  for (const value of [null, { main: true }, "main"])
    test(`implementer guard: protectedBranches = ${JSON.stringify(value)} denies, with the reason`, () => {
      const d = withConfig(`typed-impl-${k++}`, { protectedBranches: value });
      const r = runHook(
        "implementer-guard.mjs",
        { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(d, "src", "a.ts") }, cwd: d },
        { CLAUDE_PROJECT_DIR: d },
      );
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /orchestrator-kit\.json can't be used .*`protectedBranches`/);
    });
  test("stop gate: a broken config bounces, with the reason", () => {
    const r = runHook("implementer-stop.mjs", { agent_id: AID("cfg"), last_assistant_message: "Done.", cwd: badConfig }, { CLAUDE_PROJECT_DIR: badConfig });
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /The stop check failed \(orchestrator-kit\.json can't be used/);
  });
});

describe("implementer guard: if it can't tell, it blocks", () => {
  const edit = (bin, agent_type, file_path) =>
    runIn(bin, "implementer-guard.mjs", { agent_type, tool_name: "Edit", tool_input: { file_path }, cwd: main });
  test("git can't run: an implementer edit is denied", () => {
    const r = edit(noGit, IMPLEMENTER, path.join(main, "src", "a.ts"));
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /git didn't run in .*\(.+\)\. Try the edit again\./);
  });
  test("git started but gave no answer: an implementer edit is denied", () =>
    assert.equal(decision(edit(brokenGit, IMPLEMENTER, path.join(wt, "src", "a.ts"))), "deny"));
  test("git fails (bad .git/config): an implementer edit of the main checkout is denied", () => {
    const r = runHook(
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(corrupt, "src", "a.ts") }, cwd: corrupt },
      { CLAUDE_PROJECT_DIR: corrupt },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /git didn't run in .*\(exit 128: fatal: bad config line.*\)\. Try the edit again\./);
  });
  test("a folder outside any repo: an implementer edit there is left alone", () => {
    for (const env of [{}, german])
      assert.equal(
        decision(
          runHook(
            "implementer-guard.mjs",
            { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(plain, "a.ts") }, cwd: plain },
            { ...env, CLAUDE_PROJECT_DIR: plain },
          ),
        ),
        "allow",
      );
  });
  // Git finds the main checkout (with a ticket worktree), then contradicts itself.
  const contradicts = (name, answers) => {
    const d = fakeCheckout(name, (dir) => ({
      "rev-parse": says(path.join(dir, ".git")),
      worktree: says(`worktree ${dir}\nbranch refs/heads/main\n\nworktree ${path.join(dir, "wt")}\nbranch refs/heads/feat/x\n`),
      branch: says("main"),
      ...answers,
    }));
    return runIn(
      brokenGit,
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: path.join(d, "src", "a.ts") }, cwd: d },
      d,
    );
  };
  test("fake git answers like a healthy repo: the edit is denied as usual", () => {
    const r = contradicts("fake-healthy", {});
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /is in the main checkout/);
  });
  test("git finds the main checkout, then says it isn't one: the edit is denied", () => {
    const r = contradicts("fake-no-branch", { branch: notARepo });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /isn't a checkout/);
  });
  test("git finds the main checkout, then lists no checkouts: the edit is denied", () => {
    const r = contradicts("fake-no-list", { worktree: says("") });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /git listed no checkouts/);
  });
  test("git can't run: other agents are left alone", () =>
    assert.equal(decision(edit(noGit, "claude", path.join(main, "src", "a.ts"))), "allow"));
  for (const raw of ["{", "null", "42"])
    test(`unreadable hook input ${JSON.stringify(raw)} -> deny`, () => {
      const r = runIn(noGit, "implementer-guard.mjs", raw);
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /couldn't read the hook input/);
    });
  test("an error in the guard -> deny", () => {
    const r = runHook(
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path: 5 }, cwd: main },
      { CLAUDE_PROJECT_DIR: main },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /The implementer guard failed/);
  });
});

describe("orchestrator guard: if it can't tell, it blocks", () => {
  const orch = (input) => runIn(noGit, "orchestrator-guard.mjs", input, onFeat);
  for (const raw of ["{", "null", "42"])
    test(`unreadable hook input ${JSON.stringify(raw)} -> deny`, () => {
      const r = orch(raw);
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /couldn't read the hook input/);
    });
  test("an error in the guard -> deny", () => {
    const r = orch({ agent_type: ORCHESTRATOR, tool_input: { file_path: 5 }, cwd: onFeat });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /The orchestrator guard failed/);
  });
});

describe("implementer stop gate: if it can't tell, it bounces", () => {
  const stop = (input, project = main, env = {}) =>
    runHook("implementer-stop.mjs", { cwd: main, ...input }, { ...env, CLAUDE_PROJECT_DIR: project });
  let n = 0;
  const id = () => AID(`fc-${n++}`);
  // The gate's per-agent state files, as it names them.
  const slug = (project) => path.resolve(project).replace(/[^a-zA-Z0-9]/g, "-").slice(-40);
  const counterOf = (a, project = main) => path.join(os.tmpdir(), `orch-kit-bounces-${slug(project)}-${a}`);
  const savedFolder = (a, project = main) => path.join(os.tmpdir(), `orch-kit-worktree-${slug(project)}-${a}`);

  // If git can't list the checkouts, don't verify the main checkout instead:
  // bounce, and don't remember a folder.
  for (const [label, bin] of [
    ["can't run", noGit],
    ["started but gave no answer", brokenGit],
  ])
    test(`git ${label}: bounces instead of verifying the main checkout`, () => {
      const a = id();
      for (const msg of ["Done.", `Done.${NL}WORKTREE: ${wt}`]) {
        const r = runIn(bin, "implementer-stop.mjs", { agent_id: a, last_assistant_message: msg, cwd: main });
        assert.equal(gate(r), "block");
        assert.match(gateReason(r), /Couldn't list the checkouts: git didn't run \(.+\); try again/);
        assert.equal(fs.existsSync(savedFolder(a)), false);
      }
    });
  test("not a git checkout: bounces instead of verifying it", () => {
    const a = id();
    const r = stop({ agent_id: a, last_assistant_message: "Done.", cwd: plain }, plain);
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /Couldn't list the checkouts: git says .* isn't a checkout/);
    assert.equal(fs.existsSync(savedFolder(a, plain)), false);
  });
  test("git fails (bad .git/config): bounces with git's error", () => {
    const a = id();
    const r = stop({ agent_id: a, last_assistant_message: "Done.", cwd: corrupt }, corrupt);
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /Couldn't list the checkouts: git didn't run \(exit 128: fatal: bad config line.*\); try again/);
    assert.equal(fs.existsSync(savedFolder(a, corrupt)), false);
  });
  test("git finds the main checkout but lists no checkouts: bounces", () => {
    const d = fakeCheckout("fake-empty-list", (dir) => ({
      "rev-parse": says(path.join(dir, ".git")),
      worktree: says(""),
    }));
    const a = id();
    const r = runIn(brokenGit, "implementer-stop.mjs", { agent_id: a, last_assistant_message: `Done.${NL}WORKTREE: ${d}`, cwd: d }, d);
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /Couldn't list the checkouts: git listed no checkouts; try again/);
    assert.equal(fs.existsSync(savedFolder(a, d)), false);
  });
  test("a BLOCKED report may still stop when git can't run", () =>
    assert.equal(
      gate(runIn(noGit, "implementer-stop.mjs", { agent_id: id(), last_assistant_message: "BLOCKED: which colour?", cwd: main })),
      "stop",
    ));
  // An unexpected error in the gate (here: its counter file is a folder, so
  // reading it throws) must send the implementer back, not let it stop.
  test("an error in the gate bounces, within the usual budget", () => {
    const a = id();
    fs.mkdirSync(counterOf(a));
    const msg = `Done.${NL}WORKTREE: ${wt}`;
    const r = stop({ agent_id: a, last_assistant_message: msg });
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /The stop check failed \(.*EISDIR.*\); try again/);
    // The counter can't be used, so Claude Code's loop guard ends it.
    assert.equal(gate(stop({ agent_id: a, last_assistant_message: msg, stop_hook_active: true })), "stop");
    // A BLOCKED report may still stop, also when it's a handback report.
    assert.equal(gate(stop({ agent_id: a, last_assistant_message: "BLOCKED: which colour?" })), "stop");
    const t = transcript(handback("BLOCKED: which colour?"), toolResult);
    assert.equal(gate(stop({ agent_id: a, agent_transcript_path: t, last_assistant_message: closing })), "stop");
  });
  // A counter that reads fine but can't be written never rises, so it can't
  // end the bouncing: Claude Code's loop guard must.
  test(
    "a counter that can't be written falls back to the loop guard",
    { skip: process.getuid?.() === 0 && "root can write a read-only file" },
    () => {
      const a = id();
      const f = counterOf(a);
      fs.writeFileSync(f, "0");
      fs.chmodSync(f, 0o444);
      try {
        const r = stop({ agent_id: a, last_assistant_message: "Done.", stop_hook_active: false });
        assert.equal(gate(r), "block");
        assert.match(gateReason(r), /The stop check failed .*; try again/);
        assert.equal(gate(stop({ agent_id: a, last_assistant_message: "Done.", stop_hook_active: true })), "stop");
      } finally {
        fs.chmodSync(f, 0o666);
      }
    },
  );
  // Once verify has passed, failing to clear the counter (a lock from
  // antivirus or the indexer, say) must not send the agent back. Here verify
  // leaves a non-empty folder where the counter goes, which can't be removed
  // without `recursive`.
  test("a passing verify stops even if the counter can't be removed", () => {
    const d = mkrepo("locked-counter");
    fs.writeFileSync(
      path.join(d, "scripts", "verify.mjs"),
      'import fs from "node:fs";\nimport path from "node:path";\nfs.mkdirSync(path.join(process.env.COUNTER, "x"), { recursive: true });\n',
    );
    const a = id();
    const counter = counterOf(a, d);
    const r = stop({ agent_id: a, last_assistant_message: "Done.", cwd: d }, d, { COUNTER: counter });
    assert.equal(fs.existsSync(path.join(counter, "x")), true, "verify didn't run");
    assert.equal(gate(r), "stop");
  });
  test("a verify failure shows the end of its stderr", () => {
    fs.writeFileSync(path.join(wt, "FAIL"), `first line${NL}boom from verify's stderr${NL}`);
    try {
      const r = stop({ agent_id: id(), last_assistant_message: `WORKTREE: ${wt}` });
      assert.equal(gate(r), "block");
      assert.match(gateReason(r), /failed in [\s\S]*boom from verify's stderr/);
    } finally {
      fs.rmSync(path.join(wt, "FAIL"));
    }
  });
  // The budget comes from the config even when the gate fails before it
  // would normally read it (git can't list the checkouts).
  test("a configured budget above 2 holds when git can't run", () => {
    const d = mkrepo("budget-no-git");
    const p = cfgFile(d);
    fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, "utf8")), maxVerifyBounces: 4 }));
    const a = id();
    const answers = [1, 2, 3, 4, 5].map(() =>
      gate(runIn(noGit, "implementer-stop.mjs", { agent_id: a, last_assistant_message: "Done.", cwd: d }, d)),
    );
    assert.deepEqual(answers, ["block", "block", "block", "block", "stop"]);
  });
  test("without an agent id, a larger configured budget still ends on the loop guard", () => {
    const d = mkrepo("big-budget");
    const p = cfgFile(d);
    fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, "utf8")), maxVerifyBounces: 5 }));
    fs.writeFileSync(path.join(d, "FAIL"), "");
    assert.equal(gate(stop({ last_assistant_message: "Done.", cwd: d }, d)), "block");
    assert.equal(gate(stop({ last_assistant_message: "Done.", cwd: d, stop_hook_active: true }, d)), "stop");
  });
});

describe("spawnRetry", () => {
  test("a process that ran and failed is returned, not run again", () => {
    const log = path.join(tmp, "ran.txt");
    const r = spawnRetry(process.execPath, ["-e", `require("fs").appendFileSync(${JSON.stringify(log)}, "x"); process.exit(3)`]);
    assert.equal(r.status, 3);
    assert.equal(fs.readFileSync(log, "utf8"), "x");
  });
  test("a process that started is never run again, even when its run errors", () => {
    const log = path.join(tmp, "ran-once.txt");
    const r = spawnRetry(
      process.execPath,
      ["-e", `require("fs").appendFileSync(${JSON.stringify(log)}, "x"); console.log("hello")`],
      { encoding: "utf8", maxBuffer: 1 },
    );
    assert.equal(r.error?.code, "ENOBUFS");
    assert.ok(r.pid > 0, `pid ${r.pid}`);
    assert.equal(fs.readFileSync(log, "utf8"), "x");
  });
  test("a command that never starts gives up with the error", () => {
    const r = spawnRetry("orch-kit-no-such-command", [], {}, 2);
    assert.equal(r.pid, 0);
    assert.equal(r.error?.code, "ENOENT");
  });
});

// On Windows the shell itself comes from ComSpec, so pointing that at nothing
// makes every step fail to start (elsewhere the shell is /bin/sh, always there).
describe("verify script", { skip: process.platform !== "win32" && "only Windows can stop the shell starting" }, () => {
  test("a step that never started says so, instead of 'exited null'", () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "COMSPEC"));
    const r = spawn(process.execPath, [path.join(plugin, "templates", "verify.mjs")], {
      cwd: tmp,
      encoding: "utf8",
      env: { ...env, ComSpec: path.join(tmp, "no-such-shell.exe") },
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL {2}unit tests .*didn't start: /);
  });
});

describe("worktree script", () => {
  const script = path.join(plugin, "scripts", "worktree.mjs");
  const origin = path.join(tmp, "origin.git");
  const proj = path.join(tmp, "wt-proj");
  fs.mkdirSync(path.join(proj, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
  const cfgPath = cfgFile(proj);
  fs.copyFileSync(exampleConfig, cfgPath);
  const baseCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const setCfg = (extra) => fs.writeFileSync(cfgPath, JSON.stringify({ ...baseCfg, worktreeSetup: [], ...extra }));
  setCfg({});
  fs.writeFileSync(path.join(proj, ".gitignore"), ["**/.claude/*", "!/.claude/orchestrator-kit.json", "docs/agents/", "node_modules/", ".env", ""].join(NL));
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
  // A git that finds the repo, then gives no answer: listing the worktrees
  // (or, once listed, reading the ticket's branch) fails. remove must say so
  // in one line and refuse, not print a stack trace.
  const brokenRemove = (name, scripts) => {
    const d = fakeCheckout(name, (at) => ({
      "rev-parse": says(path.join(at, ".git")),
      ...scripts(at),
    }));
    const ticket = path.join(d, ".claude", "worktrees", "abc-1");
    fs.mkdirSync(ticket, { recursive: true });
    const r = spawn(process.execPath, [script, "remove", "abc-1"], {
      cwd: d,
      encoding: "utf8",
      env: { ...withoutPath, PATH: brokenGit },
    });
    return { r, ticket };
  };
  for (const [name, label, scripts] of [
    ["wt-broken-list", "can't list the worktrees", () => ({})],
    [
      "wt-broken-branch",
      "can't read the ticket's branch",
      (d) => ({ worktree: says(`worktree ${d}\n\nworktree ${path.join(d, ".claude", "worktrees", "abc-1")}\n`) }),
    ],
  ])
    test(`remove: git ${label} -> a clean message, not a stack trace`, () => {
      const { r, ticket } = brokenRemove(name, scripts);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /git didn't run in .*\(exit 1.*\); not removing\./);
      assert.doesNotMatch(r.stderr, /^\s+at /m);
      assert.ok(fs.existsSync(ticket));
    });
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

// --- the acceptance library: only the verifier writes it -----------------------

// The verifier writes acceptance scripts in a ticket worktree and evidence in
// the main checkout's notes folder (runs/<run>/evidence/), nothing else.
describe("verifier guard", () => {
  const write = (agent_type, file_path, { cwd = main, project = main, tool = "Write", bin = null } = {}) => {
    const input = { agent_type, tool_name: tool, tool_input: tool === "NotebookEdit" ? { notebook_path: file_path } : { file_path, content: "x" }, cwd };
    return bin ? runIn(bin, "verifier-guard.mjs", input, project) : runHook("verifier-guard.mjs", input, { CLAUDE_PROJECT_DIR: project });
  };
  const v = (file_path, opts) => decision(write(VERIFIER, file_path, opts));
  const evidence = path.join(main, "docs", "agents", "runs", "abc-1-refund", "evidence");

  for (const [label, p, opts] of [
    ["an acceptance spec in the ticket worktree", path.join(wt, "acceptance", "refunds", "refund.spec.mjs")],
    ["a relative acceptance path from the worktree", "acceptance/refunds/refund.spec.mjs", { cwd: wt }],
    ["the acceptance helper in the worktree", path.join(wt, "acceptance", "_kit", "ac.mjs")],
    ["evidence in the main checkout's notes folder", path.join(evidence, "evidence.json")],
    ["a nested evidence file", path.join(evidence, "video", "ac-2.webm")],
    ["evidence, from a session in the worktree", path.join(evidence, "shot.png"), { cwd: wt, project: wt }],
    ["an acceptance notebook", path.join(wt, "acceptance", "x.ipynb"), { tool: "NotebookEdit" }],
  ])
    test(`allows ${label}`, () => assert.equal(v(p, opts), "allow"));

  for (const [label, p, opts] of [
    ["code in the ticket worktree", path.join(wt, "src", "a.ts")],
    ["code in the main checkout", path.join(main, "src", "a.ts")],
    ["the main checkout's own acceptance folder", path.join(main, "acceptance", "x.spec.mjs")],
    ["the brief", path.join(main, "docs", "agents", "runs", "abc-1-refund", "brief.md")],
    ["the evidence folder's name as a file", evidence],
    ["runs/evidence/ with no run folder", path.join(main, "docs", "agents", "runs", "evidence", "x.png")],
    ["a worktree's copy of the notes folder", path.join(wt, "docs", "agents", "runs", "abc-1-refund", "evidence", "x.png")],
    [".. out of acceptance", path.join(wt, "acceptance", "..", "src", "a.ts")],
    ["a folder called acceptance deeper down", path.join(wt, "src", "acceptance", "a.ts")],
    ["a sibling of acceptance", path.join(wt, "acceptance-old", "a.spec.mjs")],
    ["a file outside the repo", path.join(tmp, "x.md")],
    ["a notebook outside acceptance", path.join(wt, "src", "x.ipynb"), { tool: "NotebookEdit" }],
  ])
    test(`denies ${label}`, () => assert.equal(v(p, opts), "deny"));

  test("the deny says what the verifier may write", () =>
    assert.match(
      reason(write(VERIFIER, path.join(wt, "src", "a.ts"))),
      /writes only acceptance scripts \(acceptance\/ in a ticket worktree\) and evidence \(docs\/agents\/runs\/<ticket>-<slug>\/evidence\//,
    ));

  test("a junction inside acceptance/ can't lead a write out of it", (t) => {
    const lib = path.join(wt, "acceptance");
    const link = path.join(lib, "link");
    fs.mkdirSync(lib, { recursive: true });
    fs.mkdirSync(path.join(wt, "src"), { recursive: true });
    try {
      fs.symlinkSync(path.join(wt, "src"), link, "junction");
    } catch {
      fs.rmSync(lib, { recursive: true, force: true });
      return t.skip("can't make links here");
    }
    try {
      assert.equal(v(path.join(link, "a.ts")), "deny");
    } finally {
      fs.rmdirSync(link); // removes the junction, not its target
      fs.rmSync(lib, { recursive: true, force: true });
    }
  });

  for (const agent of [IMPLEMENTER, ORCHESTRATOR, "verifier", "other-kit:verifier", "claude", undefined])
    test(`leaves ${agent ?? "the main session"} alone`, () => assert.equal(decision(write(agent, path.join(wt, "src", "a.ts"))), "allow"));

  describe("not a kit repo: does nothing", () => {
    const nokit = mkrepo("verifier-no-kit", { config: false });
    const src = path.join(nokit, "src", "a.ts");
    for (const bin of [null, noGit])
      test(bin ? "git can't run" : "git works", () => silent(write(VERIFIER, src, { cwd: nokit, project: nokit, bin })));
    test("unreadable hook input", () => silent(runIn(noGit, "verifier-guard.mjs", "{", nokit)));
  });

  describe("if it can't tell, it blocks", () => {
    for (const raw of ["{", "null", "42"])
      test(`unreadable hook input ${JSON.stringify(raw)} -> deny`, () => {
        const r = runIn(noGit, "verifier-guard.mjs", raw);
        assert.equal(decision(r), "deny");
        assert.match(reason(r), /couldn't read the hook input/);
      });
    test("no file path -> deny", () => {
      const r = runHook("verifier-guard.mjs", { agent_type: VERIFIER, tool_name: "Write", tool_input: {}, cwd: main }, { CLAUDE_PROJECT_DIR: main });
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /couldn't tell which file/);
    });
    test("a file path that isn't text -> deny", () =>
      assert.equal(decision(runHook("verifier-guard.mjs", { agent_type: VERIFIER, tool_input: { file_path: 5 }, cwd: main }, { CLAUDE_PROJECT_DIR: main })), "deny"));
    test("git can't run: even an acceptance write is denied", () => {
      const r = write(VERIFIER, path.join(wt, "acceptance", "a.spec.mjs"), { bin: noGit });
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /git didn't run in .*\(.+\)\. Try it again\./);
    });
    test("git started but gave no answer: denied", () =>
      assert.equal(decision(write(VERIFIER, path.join(wt, "acceptance", "a.spec.mjs"), { bin: brokenGit })), "deny"));
    test("git fails (bad .git/config): denied", () => {
      const cwt = path.join(corrupt, ".claude", "worktrees", "abc-2");
      const r = write(VERIFIER, path.join(cwt, "acceptance", "a.spec.mjs"), { cwd: corrupt, project: corrupt });
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /exit 128: fatal: bad config line/);
    });
    test("a broken config: denied, with the reason", () => {
      const r = write(VERIFIER, path.join(badConfig, "acceptance", "a.spec.mjs"), { cwd: badConfig, project: badConfig });
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /orchestrator-kit\.json can't be used/);
    });
    test("a kit folder outside any git repo: denied", () => {
      const r = write(VERIFIER, path.join(plain, "acceptance", "a.spec.mjs"), { cwd: plain, project: plain });
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /isn't in a git repo/);
    });
  });
});

describe("implementer guard: the acceptance library", () => {
  const v = (file_path, cwd = main, project = main) =>
    runHook("implementer-guard.mjs", { agent_type: IMPLEMENTER, tool_name: "Edit", tool_input: { file_path }, cwd }, { CLAUDE_PROJECT_DIR: project });
  for (const [label, p, cwd, project] of [
    ["in its ticket worktree", path.join(wt, "acceptance", "refunds", "refund.spec.mjs")],
    ["by a relative path from the worktree", "acceptance/refunds/refund.spec.mjs", wt, wt],
    ["the helper", path.join(wt, "acceptance", "_kit", "ac.mjs")],
    ["in the main checkout", path.join(main, "acceptance", "x.spec.mjs")],
    ["in a repo with no worktrees", path.join(solo, "acceptance", "x.spec.mjs"), solo, solo],
  ])
    test(`denies acceptance/ ${label}`, () => {
      const r = v(p, cwd, project);
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /is in the acceptance library, which only the verifier writes/);
    });
  test("allows a folder called acceptance deeper down, and a sibling of acceptance/", () => {
    assert.equal(decision(v(path.join(wt, "src", "acceptance", "a.ts"))), "allow");
    assert.equal(decision(v(path.join(wt, "acceptance-notes.md"))), "allow");
  });
  test("other agents are left to their own guards", () =>
    assert.equal(
      decision(
        runHook(
          "implementer-guard.mjs",
          { agent_type: VERIFIER, tool_input: { file_path: path.join(wt, "acceptance", "a.spec.mjs") }, cwd: main },
          { CLAUDE_PROJECT_DIR: main },
        ),
      ),
      "allow",
    ));
});

// --- the verifier's files: real paths, evidence, odd spellings ----------------

describe("guards: the verifier's files, however the path is spelled", () => {
  const run = (file, agent_type, tool_input, { cwd = main, project = main, tool = "Write" } = {}) =>
    runHook(file, { agent_type, tool_name: tool, tool_input, cwd }, { CLAUDE_PROJECT_DIR: project });
  const impl = (file_path, opts) => run("implementer-guard.mjs", IMPLEMENTER, { file_path }, opts);
  const ver = (file_path, opts) => run("verifier-guard.mjs", VERIFIER, { file_path }, opts);
  const runs = path.join(main, "docs", "agents", "runs", "abc-1-refund");
  const win = process.platform !== "win32" && "Windows only";

  test("verifier: runs/<run>/<not evidence>/ is denied; the folder must be named evidence", () => {
    assert.equal(decision(ver(path.join(runs, "notes", "x.md"))), "deny");
    assert.equal(decision(ver(path.join(runs, "evidence-old", "x.md"))), "deny");
    assert.equal(decision(ver(path.join(runs, "evidence", "x.md"))), "allow");
  });

  test("implementer: evidence is denied, in any run, with or without worktrees", () => {
    for (const [p, project] of [
      [path.join(runs, "evidence", "evidence.json"), main],
      [path.join(main, "docs", "agents", "runs", "other-2-x", "evidence", "shot.png"), main],
      [path.join(solo, "docs", "agents", "runs", "abc-1-x", "evidence", "evidence.json"), solo],
    ]) {
      const r = impl(p, { cwd: project, project });
      assert.equal(decision(r), "deny", p);
      assert.match(reason(r), /is ticket evidence, which only the verifier writes/);
    }
    assert.equal(decision(impl(path.join(runs, "brief-notes.md"))), "allow"); // the rest of the notes folder is fine
  });

  test("implementer: NotebookEdit into acceptance/ is denied", () => {
    const r = run("implementer-guard.mjs", IMPLEMENTER, { notebook_path: path.join(wt, "acceptance", "x.ipynb") }, { tool: "NotebookEdit" });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /acceptance library/);
  });

  test("implementer: a relative path is placed from the call's cwd", () => {
    const r = impl("x.spec.ts", { cwd: path.join(wt, "acceptance") });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /^acceptance\/x\.spec\.ts is in the acceptance library/);
  });

  test("implementer: file_path and notebook_path naming different files is denied; the same file is judged as usual", () => {
    const r = run("implementer-guard.mjs", IMPLEMENTER, { file_path: path.join(wt, "src", "a.ts"), notebook_path: path.join(wt, "acceptance", "a.ipynb") });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /names two different files/);
    const same = path.join(wt, "src", "a.ipynb");
    assert.equal(decision(run("implementer-guard.mjs", IMPLEMENTER, { file_path: same, notebook_path: same })), "allow");
  });

  test("implementer: a junction into acceptance/ doesn't get a write through", (t) => {
    const lib = path.join(wt, "acceptance");
    const link = path.join(wt, "src-lib");
    fs.mkdirSync(lib, { recursive: true });
    try {
      fs.symlinkSync(lib, link, "junction");
    } catch {
      fs.rmSync(lib, { recursive: true, force: true });
      return t.skip("can't make links here");
    }
    try {
      const r = impl(path.join(link, "refund.spec.ts"));
      assert.equal(decision(r), "deny");
      assert.match(reason(r), /acceptance library/);
    } finally {
      fs.rmdirSync(link);
      fs.rmSync(lib, { recursive: true, force: true });
    }
  });

  test("a \\\\?\\ path is the same file: implementer denied, verifier allowed", { skip: win }, () => {
    const p = `\\\\?\\${path.join(wt, "acceptance", "refund.spec.ts")}`;
    assert.equal(decision(impl(p)), "deny");
    assert.equal(decision(ver(p)), "allow");
    const e = `\\\\?\\${path.join(runs, "evidence", "x.png")}`;
    assert.equal(decision(impl(e)), "deny");
    assert.equal(decision(ver(e)), "allow");
  });

  test("a device or volume path can't be placed, so both deny it", { skip: win }, () => {
    for (const p of ["\\\\.\\pipe\\x", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\acceptance\\x.ts"]) {
      assert.match(reason(impl(p)), /can't place/);
      assert.match(reason(ver(p)), /can't place/);
    }
  });

  test("matching ignores case on Windows", { skip: win }, () => {
    const shout = (p) => p.toUpperCase();
    assert.equal(decision(ver(shout(path.join(wt, "acceptance", "a.spec.ts")))), "allow");
    assert.equal(decision(ver(path.join(wt, "Acceptance", "a.spec.ts"))), "allow");
    assert.equal(decision(ver(path.join(main, "docs", "agents", "RUNS", "abc-1-x", "Evidence", "x.png"))), "allow");
    assert.equal(decision(impl(path.join(wt, "ACCEPTANCE", "a.spec.ts"))), "deny");
    assert.equal(decision(impl(shout(path.join(runs, "evidence", "x.png")))), "deny");
  });

  test("verifier: git listing no checkouts denies, even for an evidence path", () => {
    const d = fakeCheckout("fake-no-list-verifier", (dir) => ({
      "rev-parse": says(path.join(dir, ".git")),
      worktree: says(""),
    }));
    const r = runIn(
      brokenGit,
      "verifier-guard.mjs",
      { agent_type: VERIFIER, tool_name: "Write", tool_input: { file_path: path.join(d, "docs", "agents", "runs", "a-1-x", "evidence", "e.json") }, cwd: d },
      d,
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /git listed no checkouts/);
  });

  describe("a custom notesDir", () => {
    const repoDir = mkrepo("custom-notes");
    const c = JSON.parse(fs.readFileSync(cfgFile(repoDir), "utf8"));
    fs.writeFileSync(cfgFile(repoDir), JSON.stringify({ ...c, notesDir: "notes/" }));
    g(["worktree", "add", "-q", path.join(repoDir, ".claude", "worktrees", "abc-9"), "-b", "feat/abc-9-x"], repoDir);
    const at = { cwd: repoDir, project: repoDir };
    test("the verifier writes evidence under it, not under the default", () => {
      assert.equal(decision(ver(path.join(repoDir, "notes", "runs", "abc-9-x", "evidence", "e.json"), at)), "allow");
      assert.equal(decision(ver(path.join(repoDir, "docs", "agents", "runs", "abc-9-x", "evidence", "e.json"), at)), "deny");
    });
    test("the implementer can't write evidence under it, but may write the rest of it", () => {
      assert.match(reason(impl(path.join(repoDir, "notes", "runs", "abc-9-x", "evidence", "e.json"), at)), /ticket evidence/);
      assert.equal(decision(impl(path.join(repoDir, "notes", "runs", "abc-9-x", "mockup.html"), at)), "allow");
    });
  });
});

// --- what an agent changed by any tool: the start record and the stop gates ---

// A fresh repo on main with one ticket worktree, abc-1, and a tracked file
// in each place that matters (`lib`: the acceptance folder's name).
let scopeRepos = 0;
function scopeRepo({ lib = "acceptance" } = {}) {
  const d = mkrepo(`scope-${scopeRepos++}`);
  fs.mkdirSync(path.join(d, "src"));
  fs.writeFileSync(path.join(d, "src", "app.mjs"), "export const app = 1;\n");
  fs.writeFileSync(path.join(d, "src", "other.mjs"), "export const other = 1;\n");
  fs.mkdirSync(path.join(d, lib));
  fs.writeFileSync(path.join(d, lib, "old.spec.ts"), "// a check\n");
  g(["add", "."], d);
  g(["commit", "-qm", "app"], d);
  const w = path.join(d, ".claude", "worktrees", "abc-1");
  g(["worktree", "add", "-q", w, "-b", "feat/abc-1-x"], d);
  return { d, w };
}
let agents = 0;
const agentId = () => AID(`scope-${agents++}`); // unique to this run, and cleaned up after it (see AID)
const startHook = (project, agent_type, agent_id) =>
  runHook("agent-start.mjs", { hook_event_name: "SubagentStart", agent_type, agent_id, cwd: project }, { CLAUDE_PROJECT_DIR: project });
const stopHook = (file, project, input) => runHook(file, { hook_event_name: "SubagentStop", cwd: project, ...input }, { CLAUDE_PROJECT_DIR: project });
const commitIn = (dir, msg = "x") => {
  g(["add", "-A"], dir);
  g(["commit", "-qm", msg], dir);
};
// A spawn prompt (the transcript's first user entry) naming `dir`.
const sentTo = (dir) => transcript(JSON.stringify({ type: "user", message: { role: "user", content: `Brief: ...\nYour worktree: ${dir}\nGo.` } }));
const scopeWarnings = (d) => {
  const f = path.join(d, "docs", "agents", "runs", "scope-warnings.md");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};

describe("agent-start: the start record", () => {
  test("records every checkout's HEAD and uncommitted files for the kit's implementer and verifier", () => {
    const { d, w } = scopeRepo();
    fs.writeFileSync(path.join(w, "src", "app.mjs"), "export const app = 2;\n");
    for (const agent of [IMPLEMENTER, VERIFIER]) {
      const id = agentId();
      silent(startHook(d, agent, id));
      const rec = JSON.parse(fs.readFileSync(startFile(d, id), "utf8"));
      assert.equal(rec.checkouts.length, 2);
      const wt = rec.checkouts.find((c) => path.resolve(c.dir) === path.resolve(w));
      assert.match(wt.head, /^[0-9a-f]{40}$/);
      assert.deepEqual(Object.keys(wt.dirty), ["src/app.mjs"]);
    }
  });
  test("does nothing for other agents, without an agent id, or outside a kit repo", () => {
    const { d } = scopeRepo();
    const nokit = mkrepo(`scope-nokit-${scopeRepos++}`, { config: false });
    for (const [project, agent, id] of [
      [d, ORCHESTRATOR, agentId()],
      [d, "verifier", agentId()],
      [nokit, VERIFIER, agentId()],
    ]) {
      silent(startHook(project, agent, id));
      assert.equal(fs.existsSync(startFile(project, id)), false, `${agent} in ${project}`);
    }
    silent(startHook(d, VERIFIER, undefined));
  });
  test("when it can't make the record (git won't run), it drops an old one and stays silent", () => {
    const { d } = scopeRepo();
    const id = agentId();
    silent(startHook(d, VERIFIER, id));
    assert.ok(fs.existsSync(startFile(d, id)));
    silent(runIn(noGit, "agent-start.mjs", { agent_type: VERIFIER, agent_id: id, cwd: d }, d));
    assert.equal(fs.existsSync(startFile(d, id)), false);
  });
  test("prunes start records more than a day old", () => {
    const { d } = scopeRepo();
    const old = startFile(d, agentId());
    fs.writeFileSync(old, "{}");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
    const fresh = startFile(d, agentId());
    fs.writeFileSync(fresh, "{}");
    silent(startHook(d, VERIFIER, agentId()));
    assert.equal(fs.existsSync(old), false);
    assert.ok(fs.existsSync(fresh));
  });
});

describe("verifier stop gate: nothing changed but acceptance/ in its worktree, nothing in the main checkout", () => {
  // A verifier run: start record, `work`, then the stop.
  const verify = (work, { msg = (w) => `ALL PASS\nWORKTREE: ${w}`, record = true, before, repo, prompt } = {}) => {
    const { d, w } = repo ?? scopeRepo();
    before?.(d, w);
    const id = agentId();
    if (record) silent(startHook(d, VERIFIER, id));
    work(d, w);
    const r = stopHook("verifier-stop.mjs", d, {
      agent_type: VERIFIER,
      agent_id: id,
      last_assistant_message: msg(w),
      ...(prompt ? { agent_transcript_path: prompt(d, w) } : {}),
    });
    return { d, w, id, r, result: gate(r), why: gateReason(r), loud: loudMessage(r) };
  };
  const quiet = (v) => {
    assert.equal(v.result, "stop", v.r.stdout);
    assert.equal(v.r.stdout, "", "a quiet stop");
  };

  test("acceptance/ changes, committed and not, stop quietly", () =>
    quiet(
      verify((d, w) => {
        fs.mkdirSync(path.join(w, "acceptance", "refunds"));
        fs.writeFileSync(path.join(w, "acceptance", "refunds", "refund.spec.ts"), "// new\n");
        commitIn(w, "test(acceptance): refund");
        fs.writeFileSync(path.join(w, "acceptance", "old.spec.ts"), "// edited\n");
      }),
    ));
  test("nothing changed stops quietly (API-only checks)", () => quiet(verify(() => {})));
  test("a change made and put back is no change", () =>
    quiet(
      verify((d, w) => {
        fs.writeFileSync(path.join(w, "src", "app.mjs"), "temp\n");
        commitIn(w);
        g(["revert", "--no-edit", "HEAD"], w);
      }),
    ));

  for (const [label, work, p] of [
    ["an uncommitted edit to src (sed -i)", (d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "x\n"), "src/app.mjs"],
    ["a commit touching src", (d, w) => (fs.writeFileSync(path.join(w, "src", "app.mjs"), "x\n"), commitIn(w)), "src/app.mjs"],
    ["a new lock file (npm i)", (d, w) => fs.writeFileSync(path.join(w, "package-lock.json"), "{}"), "package-lock.json"],
    ["a deleted file", (d, w) => fs.rmSync(path.join(w, "src", "app.mjs")), "src/app.mjs"],
    ["a sibling folder named like the library (acceptance-old/)", (d, w) => (fs.mkdirSync(path.join(w, "acceptance-old")), fs.writeFileSync(path.join(w, "acceptance-old", "a.spec.ts"), "x")), "acceptance-old/a.spec.ts"],
    ["a root file named like the library (acceptance.config.js)", (d, w) => fs.writeFileSync(path.join(w, "acceptance.config.js"), "x"), "acceptance.config.js"],
    ["a staged rename out of src (its source path counts)", (d, w) => g(["mv", "src/app.mjs", "acceptance/app.mjs"], w), "src/app.mjs"],
  ])
    test(`${label} is sent back, with how to put it back`, () => {
      const v = verify(work);
      assert.equal(v.result, "block", v.r.stdout);
      assert.match(v.why, /You changed files you mustn't \(attempt 1 of 2\)/);
      assert.ok(v.why.includes(`in ${v.w}: ${p}`), v.why);
      assert.match(v.why, /Put (it|them) back as at your start \(`git -C '.*' checkout [0-9a-f]{40} -- '<path>'`/);
    });

  test("an uncommitted change in the main checkout: a loud stop naming it, with nothing to undo", () => {
    const v = verify((d) => fs.writeFileSync(path.join(d, "src", "app.mjs"), "x\n"));
    assert.equal(v.result, "stop");
    assert.match(v.loud, /uncommitted changes in the main checkout appeared or changed during the run .*: src\/app\.mjs/);
    assert.doesNotMatch(v.loud, /checkout [0-9a-f]{40}|Put (it|them) back|remove/);
    assert.match(scopeWarnings(v.d), /main checkout[\s\S]*src\/app\.mjs/);
  });
  test("main moving on during the run (a merged PR pulled in, with a new check) isn't the verifier's", () =>
    quiet(
      verify((d) => {
        fs.writeFileSync(path.join(d, "acceptance", "abc2.spec.ts"), "// from a merged PR\n");
        fs.writeFileSync(path.join(d, "src", "app.mjs"), "merged\n");
        commitIn(d, "Merge PR #2");
      }),
    ));
  test("a nested repo made in the worktree (git init src/hide) is sent back", () => {
    const v = verify((d, w) => {
      g(["init", "-q", path.join(w, "src", "hide")], w);
      fs.writeFileSync(path.join(w, "src", "hide", "x.mjs"), "x");
    });
    assert.equal(v.result, "block");
    assert.match(v.why, /src\/hide\//);
  });
  test("a bare file named acceptance isn't the library", () => {
    const v = verify((d, w) => fs.writeFileSync(path.join(w, "acceptance"), "x"), { repo: scopeRepo({ lib: "specs" }) });
    assert.equal(v.result, "block");
    assert.ok(v.why.includes(`in ${v.w}: acceptance.`), v.why);
  });
  test("the brief is read from the first user entry, not a later message", () => {
    const v = verify(() => {}, {
      prompt: (d, w) => {
        const w2 = path.join(d, ".claude", "worktrees", "abc-2");
        g(["worktree", "add", "-q", w2, "-b", "feat/abc-2-z"], d);
        return transcript(
          JSON.stringify({ type: "user", message: { role: "user", content: `Verify ABC-1 in ${w}` } }),
          JSON.stringify({ type: "user", message: { role: "user", content: `Also note ABC-2 lives in ${w2}` } }),
        );
      },
    });
    quiet(v);
  });
  test("a brief naming the worktree in Git Bash form still holds the WORKTREE line to it", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const v = verify(() => {}, {
      msg: (w) => `ALL PASS\nWORKTREE: ${path.join(w, "..", "abc-3")}`,
      prompt: (d, w) => {
        g(["worktree", "add", "-q", path.join(d, ".claude", "worktrees", "abc-3"), "-b", "feat/abc-3-z"], d);
        return sentTo(bash(w));
      },
    });
    assert.equal(v.result, "block");
    assert.match(v.why, /but you were sent to .*abc-1/);
  });

  test("matching acceptance/ ignores case on Windows", { skip: process.platform !== "win32" && "Windows only" }, () =>
    quiet(verify((d, w) => fs.writeFileSync(path.join(w, "Acceptance", "old.spec.ts"), "// edited\n"), { repo: scopeRepo({ lib: "Acceptance" }) })));

  describe("files that already had uncommitted changes when it started", () => {
    const implementersWork = (d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "implementer's work\n");
    test("left alone: a quiet stop", () => quiet(verify(() => {}, { before: implementersWork })));
    for (const [label, work] of [
      ["changed again", (d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "changed again\n")],
      ["thrown away (git checkout -- .)", (d, w) => g(["checkout", "--", "."], w)],
    ])
      test(`${label}: not sent back to undo it, but a loud stop naming the path`, () => {
        const v = verify(work, { before: implementersWork });
        assert.equal(v.result, "stop");
        assert.match(v.loud, /already had uncommitted changes when it started, so they may not be its doing: src\/app\.mjs/);
        assert.match(scopeWarnings(v.d), new RegExp(`${VERIFIER} ${v.id} in .*abc-1[\\s\\S]*src/app\\.mjs`));
      });
    test("with a clean-state change too: sent back, restoring only its own change and told to leave the other", () => {
      const v = verify((d, w) => (fs.writeFileSync(path.join(w, "src", "app.mjs"), "changed again\n"), fs.writeFileSync(path.join(w, "src", "other.mjs"), "x\n")), {
        before: implementersWork,
      });
      assert.equal(v.result, "block");
      assert.ok(v.why.includes(`in ${v.w}: src/other.mjs. Put it back`), v.why);
      assert.match(v.why, /These you must not touch \(they had uncommitted changes before you started, or they're in the main checkout\); say in your report that they changed: src\/app\.mjs\./);
      assert.doesNotMatch(v.why, /src\/app\.mjs\. Put/);
    });
  });

  test("without the WORKTREE line it's sent back to add it", () => {
    const v = verify(() => {}, { msg: () => "ALL PASS" });
    assert.equal(v.result, "block");
    assert.match(v.why, /End your report with a line `WORKTREE: <absolute path>` naming the ticket worktree you checked/);
  });
  test("naming the main checkout is sent back", () => {
    const v = verify(() => {}, { msg: (w) => `ALL PASS\nWORKTREE: ${path.resolve(w, "..", "..", "..")}` });
    assert.equal(v.result, "block");
    assert.match(v.why, /isn't a ticket worktree of this repo/);
  });
  test("a Git Bash path is fine", () => quiet(verify(() => {}, { msg: (w) => `ALL PASS\nWORKTREE: ${process.platform === "win32" ? bash(w) : w}` })));

  test("a WORKTREE line that isn't the worktree its brief names is sent back; the right one passes", () => {
    const other = (d) => {
      const w2 = path.join(d, ".claude", "worktrees", "abc-12");
      if (!fs.existsSync(w2)) g(["worktree", "add", "-q", w2, "-b", "feat/abc-12-y"], d);
      return w2;
    };
    const wrong = verify(() => {}, { prompt: (d) => sentTo(other(d)) });
    assert.equal(wrong.result, "block");
    assert.match(wrong.why, /but you were sent to .*abc-12/);
    quiet(verify(() => {}, { prompt: (d, w) => (other(d), sentTo(w)) }));
  });

  test("sent back at most maxVerifyBounces times, then a loud stop that says what's still wrong", () => {
    const { d, w, id } = verify((d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "x\n"));
    const again = () => stopHook("verifier-stop.mjs", d, { agent_type: VERIFIER, agent_id: id, last_assistant_message: `WORKTREE: ${w}` });
    assert.equal(gate(again()), "block");
    const last = again();
    assert.match(loudMessage(last), /sent back 2 time\(s\), and it's still so: changed from a clean state: src\/app\.mjs/);
    assert.match(scopeWarnings(d), /sent back 2 time\(s\)/);
  });

  test("with no start record: a loud stop, listing what it can see", () => {
    const v = verify((d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "x\n"), { record: false });
    assert.equal(v.result, "stop");
    assert.match(v.loud, /no start record/);
    assert.match(v.loud, /whose they are is unknown: src\/app\.mjs/);
    assert.match(scopeWarnings(v.d), /no start record/);
  });

  test("other agents, and repos without the kit, are left alone", () => {
    const { d, w } = scopeRepo();
    fs.writeFileSync(path.join(w, "src", "app.mjs"), "x\n");
    silent(stopHook("verifier-stop.mjs", d, { agent_type: "verifier", agent_id: agentId(), last_assistant_message: "done" }));
    const nokit = mkrepo(`scope-nokit-${scopeRepos++}`, { config: false });
    silent(stopHook("verifier-stop.mjs", nokit, { agent_type: VERIFIER, agent_id: agentId(), last_assistant_message: "done" }));
  });

  test("if git can't run, it's sent back (fail closed)", () => {
    const { d, w } = scopeRepo();
    const r = runIn(noGit, "verifier-stop.mjs", { agent_type: VERIFIER, agent_id: agentId(), last_assistant_message: `WORKTREE: ${w}`, cwd: d }, d);
    assert.equal(gate(r), "block");
    assert.match(gateReason(r), /git didn't run/);
  });
});

describe("implementer stop gate: the verifier's files are off limits, by any tool", () => {
  const build = (work, { msg = (d, w) => `Done.\nWORKTREE: ${w}`, before, prompt, id = agentId(), repo, record = true } = {}) => {
    const { d, w } = repo ?? scopeRepo();
    before?.(d, w);
    if (record) silent(startHook(d, IMPLEMENTER, id));
    work(d, w);
    const r = stopHook("implementer-stop.mjs", d, {
      agent_type: IMPLEMENTER,
      agent_id: id,
      last_assistant_message: msg(d, w),
      ...(prompt ? { agent_transcript_path: prompt(d, w) } : {}),
    });
    return { d, w, id, r, result: gate(r), why: gateReason(r), loud: loudMessage(r) };
  };
  const evidence = (d, run, text = "{}") => {
    const e = path.join(d, "docs", "agents", "runs", run, "evidence");
    fs.mkdirSync(e, { recursive: true });
    fs.writeFileSync(path.join(e, "evidence.json"), text);
  };

  test("ordinary code changes pass quietly (verify passes)", () => {
    const v = build((d, w) => (fs.writeFileSync(path.join(w, "src", "app.mjs"), "y\n"), commitIn(w)));
    assert.equal(v.result, "stop");
    assert.equal(v.r.stdout, "");
  });
  test("a commit touching acceptance/ (prettier --write .) is sent back", () => {
    const v = build((d, w) => (fs.writeFileSync(path.join(w, "acceptance", "old.spec.ts"), "// reformatted\n"), commitIn(w)));
    assert.equal(v.result, "block");
    assert.match(v.why, /You changed files only the verifier changes \(attempt 1 of 2\):\n- in .*, the acceptance library: acceptance\/old\.spec\.ts/);
  });
  test("an uncommitted acceptance/ change is sent back", () => assert.equal(build((d, w) => fs.rmSync(path.join(w, "acceptance", "old.spec.ts"))).result, "block"));
  test("an uncommitted acceptance/ change in the main checkout: a loud stop naming it, with nothing to undo", () => {
    const v = build((d) => fs.writeFileSync(path.join(d, "acceptance", "old.spec.ts"), "x\n"));
    assert.equal(v.result, "stop");
    assert.match(v.loud, /acceptance\/ files in the main checkout changed during the run .*: acceptance\/old\.spec\.ts/);
    assert.doesNotMatch(v.loud, /checkout [0-9a-f]{40}|Put (it|them) back|remove/);
  });
  test("main moving on during the run (a merged PR with a new check) isn't the implementer's", () => {
    const v = build((d, w) => {
      fs.writeFileSync(path.join(d, "acceptance", "abc2.spec.ts"), "// from a merged PR\n");
      commitIn(d, "Merge PR #2");
      fs.writeFileSync(path.join(w, "src", "app.mjs"), "y\n");
      commitIn(w);
    });
    assert.equal(v.result, "stop");
    assert.equal(v.r.stdout, "", "a quiet stop");
  });
  test("a clean pass still reports its warnings loudly (no start record)", () => {
    const v = build((d, w) => fs.writeFileSync(path.join(w, "src", "app.mjs"), "y\n"), { record: false });
    assert.equal(v.result, "stop");
    assert.match(v.loud, /no start record/);
  });
  test("writing its ticket's evidence is sent back", () => {
    const v = build((d) => evidence(d, "abc-1-refund"));
    assert.equal(v.result, "block");
    assert.match(v.why, /the ticket evidence in .*: abc-1-refund\/evidence\/evidence\.json/);
  });
  test("deleting its ticket's evidence is sent back", () => {
    const v = build((d) => fs.rmSync(path.join(d, "docs", "agents", "runs", "abc-1-refund", "evidence", "evidence.json")), {
      before: (d) => evidence(d, "abc-1-refund"),
    });
    assert.equal(v.result, "block");
    assert.match(v.why, /abc-1-refund\/evidence\/evidence\.json/);
  });
  test("another ticket's evidence (its verifier at work meanwhile) isn't this implementer's", () =>
    assert.equal(build((d) => evidence(d, "abc-12-other")).result, "stop"));
  test("in the main checkout (no ticket), any run's evidence counts", () => {
    const { d } = scopeRepo();
    g(["worktree", "remove", "--force", path.join(d, ".claude", "worktrees", "abc-1")], d);
    const v = build((d2) => evidence(d2, "xyz-3-anything"), { repo: { d, w: d } });
    assert.equal(v.result, "block");
    assert.match(v.why, /xyz-3-anything\/evidence\/evidence\.json/);
  });

  describe("a BLOCKED report without the WORKTREE line is still checked", () => {
    const blockedMsg = () => "BLOCKED: which currency?";
    test("an acceptance/ change in the worktree its brief names is sent back", () => {
      const v = build((d, w) => fs.writeFileSync(path.join(w, "acceptance", "old.spec.ts"), "x\n"), { msg: blockedMsg, prompt: (d, w) => sentTo(w) });
      assert.equal(v.result, "block");
      assert.match(v.why, /acceptance\/old\.spec\.ts/);
    });
    test("nothing changed: a quiet stop", () => {
      const v = build(() => {}, { msg: blockedMsg, prompt: (d, w) => sentTo(w) });
      assert.equal(v.result, "stop");
      assert.equal(v.r.stdout, "");
    });
    test("no worktree named anywhere: the main checkout is checked, and the stop is loud about the rest", () => {
      const v = build((d) => fs.writeFileSync(path.join(d, "acceptance", "old.spec.ts"), "x\n"), { msg: blockedMsg });
      assert.match(v.loud, /acceptance\/old\.spec\.ts/);
      const quietButUnsure = build(() => {}, { msg: blockedMsg });
      assert.match(quietButUnsure.loud, /only the main checkout was checked/);
    });
  });

  test("a WORKTREE line that isn't the worktree its brief names is sent back", () => {
    const v = build(() => {}, { msg: (d) => `Done.\nWORKTREE: ${d}`, prompt: (d, w) => sentTo(w) });
    assert.equal(v.result, "block");
    assert.match(v.why, /but you were sent to .*abc-1/);
  });

  test("a resumed implementer is judged on its new changes, not the verifier's commits in between", () => {
    const repo = scopeRepo();
    const id = agentId();
    const first = build((d, w) => (fs.writeFileSync(path.join(w, "src", "app.mjs"), "y\n"), commitIn(w)), { repo, id });
    assert.equal(first.result, "stop");
    // The ticket's verifier then commits a check, and stops clean.
    const vid = agentId();
    silent(startHook(repo.d, VERIFIER, vid));
    fs.writeFileSync(path.join(repo.w, "acceptance", "refund.spec.ts"), "// new check\n");
    commitIn(repo.w, "test(acceptance): refund");
    assert.equal(gate(stopHook("verifier-stop.mjs", repo.d, { agent_type: VERIFIER, agent_id: vid, last_assistant_message: `WORKTREE: ${repo.w}` })), "stop");
    // The implementer, resumed (same id, no new SubagentStart), fixes src only.
    fs.writeFileSync(path.join(repo.w, "src", "app.mjs"), "fixed\n");
    commitIn(repo.w);
    const resumed = stopHook("implementer-stop.mjs", repo.d, { agent_type: IMPLEMENTER, agent_id: id, last_assistant_message: `Done.\nWORKTREE: ${repo.w}` });
    assert.equal(gate(resumed), "stop", resumed.stdout);
    // ...but touching the check now is still its own change.
    fs.writeFileSync(path.join(repo.w, "acceptance", "refund.spec.ts"), "// edited\n");
    const again = stopHook("implementer-stop.mjs", repo.d, { agent_type: IMPLEMENTER, agent_id: id, last_assistant_message: `Done.\nWORKTREE: ${repo.w}` });
    assert.equal(gate(again), "block");
  });
});

describe("implementer guard: the acceptance folder itself is placed by its real path", () => {
  test("a write into the folder acceptance/ really is (a junction) is denied", (t) => {
    const { d, w } = scopeRepo();
    const real = path.join(w, "specs-real");
    fs.renameSync(path.join(w, "acceptance"), real);
    try {
      fs.symlinkSync(real, path.join(w, "acceptance"), "junction");
    } catch {
      return t.skip("can't make links here");
    }
    const r = runHook(
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Write", tool_input: { file_path: path.join(real, "x.spec.ts") }, cwd: d },
      { CLAUDE_PROJECT_DIR: d },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /acceptance library/);
    fs.rmdirSync(path.join(w, "acceptance"));
  });
});

describe("guards: both paths, and network paths", () => {
  test("implementer: the scope warnings file is off limits", () => {
    const r = runHook(
      "implementer-guard.mjs",
      { agent_type: IMPLEMENTER, tool_name: "Write", tool_input: { file_path: path.join(main, "docs", "agents", "runs", "scope-warnings.md") }, cwd: main },
      { CLAUDE_PROJECT_DIR: main },
    );
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /scope warnings file/);
  });
  const run = (file, agent_type, tool_input) =>
    runHook(file, { agent_type, tool_name: "NotebookEdit", tool_input, cwd: main }, { CLAUDE_PROJECT_DIR: main });
  test("verifier: file_path and notebook_path naming different files is denied; the same file is judged as usual", () => {
    const r = run("verifier-guard.mjs", VERIFIER, { file_path: path.join(wt, "acceptance", "a.ipynb"), notebook_path: path.join(wt, "src", "a.ipynb") });
    assert.equal(decision(r), "deny");
    assert.match(reason(r), /names two different files/);
    const same = path.join(wt, "acceptance", "a.ipynb");
    assert.equal(decision(run("verifier-guard.mjs", VERIFIER, { file_path: same, notebook_path: same })), "allow");
  });
  test("verifier: a notebook_path alone is judged", () =>
    assert.equal(decision(run("verifier-guard.mjs", VERIFIER, { notebook_path: path.join(wt, "src", "a.ipynb") })), "deny"));
  test("implementer: a network path outside the repo's checkouts is denied, admin shares included", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const drive = wt.slice(0, 1);
    for (const p of [
      `\\\\localhost\\${drive}$${wt.slice(2)}\\acceptance\\x.spec.ts`,
      `\\\\?\\UNC\\localhost\\${drive}$${wt.slice(2)}\\src\\a.ts`,
      "\\\\nohost-orch-kit\\share\\a.ts",
    ]) {
      const r = run("implementer-guard.mjs", IMPLEMENTER, { file_path: p });
      assert.equal(decision(r), "deny", p);
      assert.match(reason(r), /can't place the network path/);
    }
  });
});

// A session's stop checks know one repo: its verify command, its checkouts,
// its start records. An agent sent to another repo can't be checked, and
// sending it back can't change that, so it stops the first time, loudly.
describe("stop gates: work in another repo", () => {
  // The session's repo with a ticket worktree, and another repo (no kit config) with a worktree of its own.
  const repos = () => {
    const { d, w } = scopeRepo();
    const other = mkrepo(`scope-other-${scopeRepos++}`, { config: false });
    const ow = path.join(tmp, `scope-other-wt-${scopeRepos++}`);
    g(["worktree", "add", "-q", ow, "-b", "feat/abc-1-x"], other);
    // Verify fails everywhere: a run that is let go was not verified by accident.
    for (const dir of [d, w, other, ow]) fs.writeFileSync(path.join(dir, "FAIL"), "verify ran");
    return { d, w, other, ow };
  };
  const agent = (d, type, prompt) => {
    const id = agentId();
    silent(startHook(d, type, id));
    const file = type === VERIFIER ? "verifier-stop.mjs" : "implementer-stop.mjs";
    return (msg, extra = {}) =>
      stopHook(file, d, { agent_type: type, agent_id: id, last_assistant_message: msg, ...(prompt ? { agent_transcript_path: prompt } : {}), ...extra });
  };

  for (const type of [IMPLEMENTER, VERIFIER]) {
    test(`${type} stops the first time, with a scope warning that names the folder`, () => {
      const { d, ow } = repos();
      const r = agent(d, type, sentTo(ow))(`Done.\nWORKTREE: ${ow}`);
      assert.equal(gate(r), "stop", r.stdout);
      assert.ok(loudMessage(r).includes(`${ow} is in another repo`), r.stdout);
      assert.match(loudMessage(r), /its changes there weren't checked/);
      assert.ok(scopeWarnings(d).includes(`${ow} is in another repo`), scopeWarnings(d));
    });
    test(`${type}: a brief that names this repo's worktree too, for reference, changes nothing`, () => {
      const { d, w, ow } = repos();
      const prompt = transcript(JSON.stringify({ type: "user", message: { role: "user", content: `Your worktree: ${ow}\nThe other half is in ${w}` } }));
      const r = agent(d, type, prompt)(`Done.\nWORKTREE: ${ow}`);
      assert.match(loudMessage(r), /is in another repo/);
    });
    test(`${type}: sent to this repo's worktree but naming another repo is sent back, then stops loudly`, () => {
      const { d, w, ow } = repos();
      const stop = agent(d, type, sentTo(w));
      for (const n of [1, 2]) {
        const r = stop(`Done.\nWORKTREE: ${ow}`);
        assert.equal(gate(r), "block");
        assert.ok(gateReason(r).includes(`but you were sent to ${w} (attempt ${n} of 2)`), gateReason(r));
      }
      assert.match(loudMessage(stop(`Done.\nWORKTREE: ${ow}`)), /sent back 2 time\(s\), and it's still so: its WORKTREE line names/);
    });
    test(`${type}: a folder inside this repo's own checkout isn't another repo`, () => {
      const { d, w } = repos();
      const r = agent(d, type)(`Done.\nWORKTREE: ${path.join(w, "src")}`);
      assert.equal(gate(r), "block");
      assert.match(gateReason(r), /isn't a (checkout|ticket worktree) of this repo/);
    });
    test(`${type}: if git can't tell whose folder it is, it's sent back`, () => {
      const { d } = repos();
      const r = agent(d, type)(`Done.\nWORKTREE: ${corrupt}`);
      assert.equal(gate(r), "block");
      assert.match(gateReason(r), /The stop check failed .*git didn't run/);
    });
    test(`${type}: this repo's main checkout is still checked`, () => {
      const { d, ow } = repos();
      const stop = agent(d, type, sentTo(ow));
      fs.writeFileSync(path.join(d, "acceptance", "old.spec.ts"), "// changed\n");
      assert.match(loudMessage(stop(`Done.\nWORKTREE: ${ow}`)), /is in another repo[\s\S]*main checkout[\s\S]*acceptance\/old\.spec\.ts/);
    });
  }

  test("implementer: a resumed run that doesn't repeat the line isn't asked for it", () => {
    const { d, ow } = repos();
    const stop = agent(d, IMPLEMENTER);
    const t = transcript(brief, handback(`Done.${NL}WORKTREE: ${ow}`), toolResult);
    assert.match(loudMessage(stop(closing, { agent_transcript_path: t })), /is in another repo/);
    fs.appendFileSync(t, `${NL}${coordinator("One question: which file?")}`);
    assert.match(loudMessage(stop("src/a.cs.", { agent_transcript_path: t })), /is in another repo/);
  });
  test("implementer: evidence that changed meanwhile is reported, not blamed on it", () => {
    const { d, ow } = repos();
    const stop = agent(d, IMPLEMENTER, sentTo(ow));
    const e = path.join(d, "docs", "agents", "runs", "abc-2-other", "evidence");
    fs.mkdirSync(e, { recursive: true });
    fs.writeFileSync(path.join(e, "evidence.json"), "{}"); // another ticket's verifier at work
    const r = stop(`Done.\nWORKTREE: ${ow}`);
    assert.equal(gate(r), "stop", r.stdout);
    assert.match(loudMessage(r), /ticket evidence changed during the run[^\n]*abc-2-other/);
  });
});

// Giving up is never silent: the orchestrator is told to expect an entry in
// the scope warnings file whenever a stop check lets an agent go unchecked.
describe("implementer stop gate: letting an unchecked agent go is loud", () => {
  const thirdTry = (d, msg, run = (input) => stopHook("implementer-stop.mjs", d, input)) => {
    const id = agentId();
    const input = { agent_type: IMPLEMENTER, agent_id: id, last_assistant_message: msg, cwd: d };
    for (const _ of [1, 2]) assert.equal(gate(run(input)), "block");
    return loudMessage(run(input));
  };
  test("no WORKTREE line", () => {
    const { d } = scopeRepo();
    assert.match(thirdTry(d, "Done."), /sent back 2 time\(s\), and it's still so: its report has no WORKTREE line, so nothing was checked/);
    assert.match(scopeWarnings(d), /has no WORKTREE line/);
  });
  test("a WORKTREE line naming no checkout at all", () => {
    const { d } = scopeRepo();
    assert.match(thirdTry(d, `Done.\nWORKTREE: ${path.join(tmp, "nope")}`), /it's still so: its WORKTREE line names .*nope, which isn't a checkout, so nothing was checked/);
    assert.match(scopeWarnings(d), /isn't a checkout/);
  });
  test("the check itself keeps failing", () => {
    const { d } = scopeRepo();
    fs.writeFileSync(cfgFile(d), "{ not json");
    assert.match(thirdTry(d, "Done."), /it's still so: the stop check couldn't run: .*orchestrator-kit\.json can't be used/);
    assert.match(scopeWarnings(d), /the stop check couldn't run/);
  });
  test("a BLOCKED report without the line, when the check fails", () => {
    const { d } = scopeRepo();
    fs.writeFileSync(cfgFile(d), "{ not json");
    const input = { agent_type: IMPLEMENTER, agent_id: agentId(), last_assistant_message: "BLOCKED: which colour?", cwd: d };
    assert.match(loudMessage(stopHook("implementer-stop.mjs", d, input)), /its report is BLOCKED with no WORKTREE line, and the stop check couldn't run: .*orchestrator-kit\.json can't be used/);
    assert.match(scopeWarnings(d), /is BLOCKED with no WORKTREE line/);
  });
  test("a verify that keeps failing stays quiet: the orchestrator runs verify itself", () => {
    const { d, w } = scopeRepo();
    fs.writeFileSync(path.join(w, "FAIL"), "");
    assert.equal(thirdTry(d, `Done.\nWORKTREE: ${w}`), "");
  });
});
