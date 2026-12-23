// node --test tests/
// A repo with no acceptance library ("acceptance": false in the kit config):
// a server plugin, a package or a CLI, with no web app to drive. One ticket
// with only unit and owner items goes all the way, through the real commands
// and with no app running: setup, evidence, the PR gate, the page and the PR
// body, then a new commit, re-verified and pushed. The same ticket in a repo
// whose config doesn't say so is still held back.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { check } from "../plugins/orchestrator-kit/hooks/command-rules.mjs";
import { loadConfig } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { commitAll, fixtureRepo, git, runScript, tempDir } from "./setup-helpers.mjs";

const TICKET = "SAMPLE-12";
const BR = "feat/sample-12-approval";
const UNIT_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAmount } from "../src/refunds.mjs";

test("asks for a manager's approval over 1000", () => {
  assert.equal(parseAmount("1000.01").error, "Refunds over 1000.00 need a manager's approval");
});
`;
const DRAFT = {
  ticket: TICKET,
  title: "Refunds over 1000 need a manager's approval",
  base: "main",
  summary: { what: "Big refunds ask for a manager's approval.", why: "Support asked for it.", scope: "", outOfScope: "", tradeoffs: "" },
  checklist: [
    { id: "AC1", text: "Amounts over 1000 ask for approval", kind: "unit", status: "PASS", evidence: [{ type: "test", file: "test/limit.test.mjs", name: "asks for a manager's approval over 1000" }] },
    {
      id: "AC2",
      text: "Support agree the wording",
      kind: "owner",
      status: "OWNER CONFIRMED",
      evidence: [],
      owner: { note: "Happy with it", confirmedAt: null, confirmedOn: "2026-12-23T15:00:00Z" },
    },
  ],
  review: { rounds: 1, fixed: [], notes: [] },
};
const HELD_BACK = "the full set of saved acceptance checks hasn't been run";

describe("a repo with no acceptance library: a unit-only ticket, from setup to a pushed PR", () => {
  const tmp = tempDir("orch-kit-no-library-");
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(tmp, "repo");
  const wt = path.join(repo, ".claude", "worktrees", "sample-12");
  const W = wt.replaceAll("\\", "/");
  const run = path.join(repo, "docs", "agents", "runs", "sample-12-approval");
  const evidence = path.join(run, "evidence");
  const file = path.join(evidence, "evidence.json");
  const configFile = path.join(repo, ".claude", "orchestrator-kit.json");
  const out = (name) => path.join(tmp, name);
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const kit = (name, ...args) => runScript(name, args, wt);
  const ok = (r) => (assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`), r);
  const ready = () => kit("evidence.mjs", "ready", file, "--head", git(wt, "rev-parse", "HEAD"));
  const gate = (cmd, pr = null) => check(cmd, repo, false, loadConfig(repo), 0, repo, { openPr: () => pr }) ?? { decision: "allow", reason: "" };
  const CREATE = `gh pr create --base main --head ${BR} --title t --body-file b.md`;
  const PUSH = `git -C ${W} push origin HEAD`;
  const reverify = (...more) => kit("reverify.mjs", "--worktree", wt, "--evidence-dir", evidence, "--app-url", "none", "--runner", "node-test", ...more);
  // Runs `fn` with the main checkout's config changed by `change`.
  const withConfig = (change, fn) => {
    const was = fs.readFileSync(configFile, "utf8");
    const c = JSON.parse(was);
    change(c);
    fs.writeFileSync(configFile, JSON.stringify(c));
    try {
      return fn();
    } finally {
      fs.writeFileSync(configFile, was);
    }
  };

  before(() => {
    fixtureRepo(repo);
    ok(runScript("kit-init.mjs", ["--mode", "whole-repo", "--no-acceptance"], repo));
    commitAll(repo, "kit setup");
    git(repo, "worktree", "add", "-q", "-b", BR, wt);
    const src = path.join(wt, "src", "refunds.mjs");
    fs.writeFileSync(src, fs.readFileSync(src, "utf8").replace("need a manager", "need a manager's approval"));
    fs.writeFileSync(path.join(wt, "test", "limit.test.mjs"), UNIT_TEST);
    commitAll(wt, "ask for approval over 1000");
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(run, "brief.md"), "# SAMPLE-12\n\n## Done checklist\n\n- AC1 (unit): Amounts over 1000 ask for approval\n- AC2 (owner): Support agree the wording\n");
    const draft = structuredClone(DRAFT);
    draft.checklist[1].owner.confirmedAt = git(wt, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(evidence, "draft.json"), JSON.stringify(draft, null, 2));
    ok(kit("prove-tests.mjs", "--worktree", wt, "--base", "main", "--runner", "node-test", "--out", out("tfb.json")));
    ok(kit("changed-cases.mjs", "--worktree", wt, "--base", "main", "--out", out("cc.json")));
    ok(
      kit("evidence.mjs", "build", "--draft", path.join(evidence, "draft.json"), "--worktree", wt, "--evidence-dir", evidence, "--app-url", "none", "--tests-fail-before", out("tfb.json"), "--changed-cases", out("cc.json")),
    );
  });

  test("the evidence is ready with no library run, and the PR may open", () => {
    assert.equal(read().library, null);
    assert.match(ok(ready()).stdout, /^Ready for a PR at /);
    assert.deepEqual(gate(CREATE), { decision: "allow", reason: "" });
  });

  test("the main checkout's config decides: without the key, or with true, the library is still needed, whatever the ticket's own copy says", () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(wt, ".claude", "orchestrator-kit.json"), "utf8")).acceptance, false);
    for (const change of [(c) => delete c.acceptance, (c) => (c.acceptance = true)])
      withConfig(change, () => {
        const r = ready();
        assert.equal(r.status, 1);
        assert.ok(r.stdout.includes(HELD_BACK), r.stdout);
        assert.equal(gate(CREATE).decision, "deny");
        assert.ok(gate(CREATE).reason.includes(HELD_BACK), gate(CREATE).reason);
      });
  });

  test("the page and the PR body say there are no saved checks, and don't call it not ready", () => {
    ok(kit("proof-page.mjs", file));
    const html = fs.readFileSync(path.join(evidence, "index.html"), "utf8");
    const body = ok(kit("pr-body.mjs", file)).stdout;
    for (const text of [html, body]) {
      assert.match(text, /This repo keeps no saved acceptance checks/);
      assert.doesNotMatch(text, /Not ready for a PR|hasn't run yet|not known until the full set runs/);
    }
    withConfig(
      (c) => delete c.acceptance,
      () => assert.match(ok(kit("pr-body.mjs", file)).stdout, /Not ready for a PR yet/),
    );
  });

  test("a new commit: re-verified with no app, ready, and the open PR may be pushed", () => {
    fs.writeFileSync(path.join(wt, "README.md"), "# sample app\n\nA note.\n");
    commitAll(wt, "docs: a note");
    const sha = git(wt, "rev-parse", "HEAD");
    assert.equal(gate(PUSH, 7).decision, "deny", "stale evidence still blocks the push");
    const r = ok(reverify("--pr", "7"));
    assert.match(r.stdout, /passed \(1\): AC1/);
    assert.match(r.stdout, new RegExp(`^Ready for a PR at ${sha.slice(0, 7)}\\.$`, "m"));
    assert.match(r.stderr, /Library: this repo has none/);
    assert.equal(read().commit, sha);
    assert.deepEqual(gate(PUSH, 7), { decision: "allow", reason: "" });
  });

  test("a failing check still holds the PR back", () => {
    const src = path.join(wt, "src", "refunds.mjs");
    const good = fs.readFileSync(src, "utf8");
    fs.writeFileSync(src, good.replace("manager's approval", "manager's yes"));
    commitAll(wt, "break the wording");
    const r = ok(reverify());
    assert.match(r.stdout, /Not ready for a PR at [\s\S]*AC1 .* fails/);
    assert.match(gate(PUSH, 7).reason, /"AC1" .* fails/);
    fs.writeFileSync(src, good);
    commitAll(wt, "put it back");
  });

  test("evidence with acceptance results can't be re-verified without the app they need", () => {
    const dir = path.join(tmp, "with-acceptance");
    fs.cpSync(evidence, dir, { recursive: true });
    const edit = (name, change) => {
      const f = path.join(dir, name);
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      change(d);
      fs.writeFileSync(f, JSON.stringify(d));
    };
    const web = { id: "AC3", text: "The list shows it", kind: "web", status: "PASS" };
    edit("draft.json", (d) => d.checklist.push({ ...web, evidence: [] }));
    edit("evidence.json", (d) =>
      d.checklist.push({
        ...web,
        checkedAt: d.commit,
        evidence: [{ type: "acceptance", spec: "acceptance/a/a.spec.ts", test: "t", titlePath: ["a/a.spec.ts", "t"], step: "AC 3: x", status: "passed", video: null, startMs: 0, endMs: 10 }],
      }),
    );
    const before = fs.readFileSync(path.join(dir, "evidence.json"), "utf8");
    const r = kit("reverify.mjs", "--worktree", wt, "--evidence-dir", dir, "--app-url", "none", "--runner", "node-test");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--app-url none.*acceptance results.*--app-url/);
    assert.equal(fs.readFileSync(path.join(dir, "evidence.json"), "utf8"), before);
  });
});
