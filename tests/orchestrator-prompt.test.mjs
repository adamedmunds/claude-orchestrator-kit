// node --test tests/
// The orchestrator's flow (agents/orchestrator.md, design §3, §6, §12, §15,
// §16) and the verifier's side of it: what the prompts must say, and that
// every kit command, option, skill and step they name exists.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const read = (name) => fs.readFileSync(path.join(plugin, "agents", `${name}.md`), "utf8");
const orch = read("orchestrator");
const verifier = read("verifier");
// A `## ` section's body, up to the next `## ` heading or the end.
const section = (text, heading) => new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
const flow = section(orch, "The flow for a ticket");
// The flow's top-level steps: { number: text up to the next step }.
const steps = Object.fromEntries(
  [...flow.matchAll(/^(\d+)\. ([\s\S]*?)(?=^\d+\. |(?![\s\S]))/gm)].map((m) => [Number(m[1]), m[2]]),
);
const codeSpans = (text) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

describe("the orchestrator's flow: steps", () => {
  test("the flow's steps are numbered 1, 2, 3, ... with nothing skipped", () => {
    const numbers = [...flow.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    assert.ok(numbers.length >= 10, "too few steps");
    assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
  });
  test("every step the prompt refers to exists, sub-steps included", () => {
    const last = Object.keys(steps).length;
    const refs = [...orch.matchAll(/\bsteps? (\d+)([a-z])?(?:[–-](\d+))?(?: and (\d+))?/g)];
    assert.ok(refs.length >= 5, "too few step references to be checking anything");
    for (const [ref, n, sub, to, and] of refs) {
      for (const k of [n, to, and].filter(Boolean)) assert.ok(Number(k) >= 1 && Number(k) <= last, `${ref}: there's no step ${k}`);
      if (sub) assert.match(steps[Number(n)], new RegExp(`^ *${sub}\\. `, "m"), `${ref}: step ${n} has no ${sub}.`);
    }
  });
});

describe("the orchestrator's flow: what it must do", () => {
  test("only ready tickets start; refine runs first otherwise, and its checklist is copied into the brief", () => {
    const ready = steps[1];
    assert.match(ready, /^\*\*Ready\?\*\* Only ready tickets start\./);
    for (const kind of ["unit", "web", "api", "db", "owner"]) assert.ok(ready.includes(`\`${kind}\``), kind);
    assert.match(ready, /no open product questions/);
    assert.match(ready, /run the `orchestrator-kit:refine` skill on it .*with the owner before anything else/);
    assert.match(ready, /`<run folder>\/refined\.md`/);
    assert.match(ready, /same `<ticket>-<slug>` for the worktree/);
    assert.match(orch, /Copy it from `refined\.md`'s `## Done checklist` as it is \(same ids, words and tags\)/);
    assert.match(orch, /`<run folder>` is `<notes folder>\/runs\/<ticket>-<slug>\/` in the main checkout/);
  });
  test("Understand runs how and why", () => {
    const understand = steps[2];
    assert.match(understand, /^\*\*Understand\.\*\*/);
    assert.match(understand, /`orchestrator-kit:how`/);
    assert.match(understand, /Run `orchestrator-kit:why` before changing code another team owns/);
  });
  test("the brief lists the acceptance feature folders and the tagged checklist", () => {
    const brief = steps[5];
    assert.match(brief, /the acceptance feature folders it touches \(`acceptance\/<feature>\/`/);
    assert.match(brief, /under a heading `## Done checklist`/);
    assert.match(brief, /`- AC1 \(web\): /);
  });
  test("bug tickets: reproduce first, the failing test or case committed before the fix, before and after on the page", () => {
    const build = steps[6];
    assert.match(build, /\*\*Bug tickets\*\*[^:]*: reproduce it before anything is fixed\./);
    assert.match(build, /see it fail for the bug's reason, commit it/);
    assert.match(build, /commits the failing test before the fix/);
    assert.match(build, /shows before and after/);
    assert.match(verifier, /\*\*Reproducing a bug\*\* \(when the orchestrator asks, before any fix\)/);
    assert.match(verifier, /caption starts "Before the fix:"/);
  });
  test("the verifier runs for every ticket; only web items take the browser slot", () => {
    assert.match(section(orch, "Your agents"), /`verifier` \([^)]*\): runs for every ticket\./);
    assert.match(steps[7], /^\*\*Verify for real, every ticket\.\*\*/);
    const slot = /\*\*The browser\.\*\*[^\n]*/.exec(orch)?.[0] ?? "";
    assert.match(slot, /A verifier run with `web` items uses it, so only one of those at a time/);
    assert.match(slot, /only `unit`, `api`, `db` and `owner` items doesn't take the slot/);
    assert.doesNotMatch(orch, /\*\*The verifier\.\*\* Subagents share one Playwright browser/, "the old one-verifier-at-a-time rule");
    assert.match(verifier, /The orchestrator runs one verifier with `web` items at a time/);
    assert.doesNotMatch(verifier, /Only one verifier runs at a time/);
  });
  test("apps restart after every new commit, before the verifier or a re-verify", () => {
    const apps = section(orch, "Apps");
    assert.match(apps, /\*\*Restart it after every new commit on the branch\*\*, before the verifier or a re-verify runs/);
    assert.match(apps, /`orchestrator-kit-reverify` and the verifier's `orchestrator-kit-evidence build` refuse an app that started before/);
    assert.match(apps, /`--app-url 'none'` only when there are no acceptance results at all/);
    assert.match(verifier, /after each commit, restart the ticket's app from the worktree/);
  });
  test("the base app: a worktree of origin/<base>, its URL and commit to the verifier, the migration-slot exception", () => {
    const apps = section(orch, "Apps");
    assert.match(apps, /`git -C '<main checkout>' worktree add --detach '<worktreesDir>\/_base-<base>' 'origin\/<base>'`/);
    assert.match(apps, /`git -C '<base worktree>' checkout --detach 'origin\/<base>'`/);
    assert.match(apps, /Give the verifier its URL and its commit \(`git -C '<base worktree>' rev-parse HEAD`\)/);
    assert.match(apps, /\*\*A ticket holding the migration slot\*\* can't be compared this way/);
    assert.match(apps, /a verification guide that says how to run the base against a separate database/);
    assert.match(steps[7], /the whole library, with the base app's URL and commit, and whether the ticket holds the migration slot/);
    assert.match(verifier, /unless the orchestrator says its base app runs against a separate database/);
  });
  test("before the PR: the whole library at the tip, ready at HEAD, page and body, then push and gh pr create as separate commands", () => {
    const pr = steps[10];
    assert.match(pr, /^\*\*Open the PR\.\*\*/);
    assert.match(pr, /The PR gate needs the whole acceptance library to have run at the branch's latest commit/);
    assert.match(pr, /again only when commits land after it/);
    assert.match(pr, /`orchestrator-kit-evidence ready '<evidence folder>\/evidence\.json' --head '<full SHA of the worktree's HEAD>'`/);
    assert.match(pr, /\*\*Push, then open the PR, as two separate commands:\*\* `git -C '<worktree>' push -u origin HEAD`, then `gh pr create --base <base> --head <branch> --body-file '<run folder>\/pr-body\.md'`/);
    assert.match(pr, /never edit `evidence\.json` by hand/i);
    // No code span puts a push and a PR (or a commit and a gated command) on one line.
    for (const span of codeSpans(orch)) {
      assert.ok(!(/git[^`]*\bpush\b/.test(span) && /gh pr (create|new)/.test(span)), `push and PR on one line: ${span}`);
      assert.ok(!(/\bgit[^`]*\bcommit\b/.test(span) && /(\bpush\b|gh pr create)/.test(span)), `commit and push/PR on one line: ${span}`);
    }
    // The library-at-the-tip rule reaches the verifier too.
    assert.match(verifier, /the PR gate needs the whole library to have run at the latest commit/);
  });
  test("after the PR opens, the orchestrator re-verifies, republishes, edits the body, comments, and pushes only when covered", () => {
    const after = steps[11];
    assert.match(after, /^\*\*After the PR opens\*\*, it stays yours until it merges/);
    assert.match(after, /gets re-verified \(below\), which also updates the page, the PR body and the PR/);
    assert.match(after, /The push gate blocks a push until the evidence covers the commit being pushed/);
    const rv = section(orch, "Re-verifying");
    for (const part of ["`proofPages` is `publish`", "push the commit first, as its own command", "gh pr edit <number> --body-file", "gh pr comment <number> --body-file", "Evidence updated for commit"])
      assert.ok(rv.includes(part), part);
  });
  test("fix tickets and follow-ups: drafted with the PR, posted only on the owner's approval, paste-ready when the tracker is out of reach", () => {
    const after = steps[11];
    assert.match(after, /\*\*Follow-up and fix tickets\*\* are posted only once the owner approves them/);
    assert.match(after, /reuse it/);
    assert.match(after, /if it isn't reachable from here, give the owner the approved text ready to paste/);
    assert.match(steps[10], /any drafted follow-up and fix tickets for their approval/);
    assert.match(verifier, /add a fix ticket to the draft's `followUps`/);
    assert.match(verifier, /"status": "draft"/);
  });
  test("the board shows how many checks are set aside", () => {
    assert.match(orch, /\*\*how many acceptance checks are set aside\*\* \(tagged `@flaky`: `setAside` in the latest whole-library run's `library\.json`/);
  });
  test("owner answers go in the draft, never in evidence.json", () => {
    const owner = steps[9];
    assert.match(owner, /Record each answer in the verifier's draft/);
    assert.match(owner, /"status": "OWNER CONFIRMED"/);
    assert.match(owner, /"deferred": true/);
    assert.match(owner, /Then re-verify/);
  });
  test("the old self-contained flow text is gone", () => {
    assert.doesNotMatch(orch, /^## Understanding the code$/m);
    assert.doesNotMatch(orch, /\*\*The PR gates\.\*\* A hook blocks/);
    assert.doesNotMatch(orch, /Send `verifier` \(one at a time\) every `web`, `api` and `db` checklist item/);
  });
  test("the verifier runs the two checks the build pins to HEAD", () => {
    assert.match(verifier, /`orchestrator-kit-prove-tests --worktree '<worktree>' --base 'origin\/<base>' --runner 'node-test' --out '<evidence folder>\/tests-fail-before\.json'`/);
    assert.match(verifier, /`orchestrator-kit-changed-cases --worktree '<worktree>' --base 'origin\/<base>' --out '<evidence folder>\/changed-cases\.json'`/);
  });
});

// Every kit command the two prompts give: the command exists, its
// subcommand (if any) is one it takes, and every option is in its usage.
describe("the prompts' kit commands", () => {
  const bin = path.join(plugin, "bin");
  const scriptOf = (cmd) => {
    const m = /\.\.\/(scripts\/[\w-]+\.mjs)/.exec(fs.readFileSync(path.join(bin, cmd), "utf8"));
    return path.join(plugin, m[1]);
  };
  const usageCache = new Map();
  // The --help text; the script's source when --help doesn't print one
  // (orchestrator-kit-wt only runs inside a kit repo).
  const usage = (cmd) => {
    if (!usageCache.has(cmd)) {
      const r = spawnSync(process.execPath, [scriptOf(cmd), "--help"], { cwd: kit, encoding: "utf8" });
      const text = `${r.stdout}\n${r.stderr}`;
      usageCache.set(cmd, /Usage: /.test(text) ? text : fs.readFileSync(scriptOf(cmd), "utf8"));
    }
    return usageCache.get(cmd);
  };
  for (const [name, text] of [["orchestrator", orch], ["verifier", verifier]]) {
    const uses = codeSpans(text)
      .map((s) => /^(orchestrator-kit-[a-z-]+)(.*)$/.exec(s))
      .filter(Boolean);
    test(`${name}: names kit commands`, () => assert.ok(uses.length >= (name === "orchestrator" ? 6 : 5)));
    for (const [span, cmd, rest] of uses)
      test(`${name}: ${span.slice(0, 70)}`, () => {
        assert.ok(fs.existsSync(path.join(bin, cmd)), `no command ${cmd}`);
        const u = usage(cmd);
        const sub = /^ ([a-z][a-z-]*)\b/.exec(rest)?.[1];
        // Whole words only: `--app` isn't `--app-url`.
        const has = (word) => new RegExp(`${word}(?![a-z-])`).test(u);
        if (sub) assert.ok(has(`${cmd} ${sub}`), `${cmd} has no subcommand ${sub}`);
        for (const [, flag] of rest.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)) assert.ok(has(flag), `${cmd} takes no ${flag}`);
      });
  }
});

describe("the prompts' skills", () => {
  const skills = path.join(plugin, "skills");
  const named = [...new Set([...orch.matchAll(/`orchestrator-kit:([a-z][a-z-]*[a-z])`/g)].map((m) => m[1]))];
  test("the orchestrator names the skills it runs", () => assert.ok(named.includes("how") && named.includes("refine")));
  for (const s of named.filter((x) => x !== "refine"))
    test(`orchestrator-kit:${s} is a skill`, () => assert.ok(fs.existsSync(path.join(skills, s, "SKILL.md")), s));
  // /refine is built on its own branch; this checks it once both are merged.
  test("orchestrator-kit:refine is a skill", { skip: !fs.existsSync(path.join(skills, "refine")) && "the refine skill isn't on this branch yet" }, () =>
    assert.ok(fs.existsSync(path.join(skills, "refine", "SKILL.md"))));
});
