// node --test tests/
// orchestrator-kit-agent-limit (scripts/agent-limit.mjs): how many tickets
// may be in flight at once, and that the orchestrator is told it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { kitRepoAt, record } from "./factory-helpers.mjs";
import { commitAll, git, runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-limit-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const newRepo = (config) => kitRepoAt(path.join(tmp, `repo-${++n}`), config);
const ran = (name, repo, args) => {
  const r = runScript(name, args, repo.main ?? repo);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const limit = (repo, ...args) => ran("agent-limit.mjs", repo, args);
const status = (repo, ...args) => ran("status.mjs", repo, args);
const refused = (cwd, args, why) => {
  const r = runScript("agent-limit.mjs", args, cwd);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, why);
};
// `count` tickets in flight, one that waits its turn and one that has merged.
const withTickets = (repo, count) => {
  for (let i = 1; i <= count; i++) record(repo, `abc-${i}`, [[60, { title: `Ticket ${i}`, step: "build" }]]);
  record(repo, "abc-98", [[60, { title: "Next one", step: "queued" }]]);
  record(repo, "abc-99", [[60, { title: "Done one", step: "pr" }], [30, { step: "merged" }]]);
};

describe("the agent limit", () => {
  test("is 3 until someone says otherwise, or the repo's own maxTickets", () => {
    assert.match(limit(newRepo()), /: up to 3 tickets at once, with one agent building each\. 0 in flight now\.\nThat is the repo's own default/);
    assert.match(limit(newRepo({ maxTickets: 5 })), /: up to 5 tickets at once,/);
    assert.match(limit(newRepo({ maxTickets: 1 })), /: up to 1 ticket at once,/);
  });
  test("20 sets it: the orchestrator is told so at once, and there is nothing to commit", () => {
    const repo = newRepo();
    fs.writeFileSync(path.join(repo.main, ".gitignore"), "notes/\n"); // the config is in git, as in a repo that shares it
    commitAll(repo.main, "start");
    withTickets(repo, 4);
    assert.match(status(repo), /\n\n4 of 3 tickets in flight\.\n$/);
    assert.match(limit(repo, "20"), /: up to 20 tickets at once \(it was 3\), with one agent building each\. 4 in flight now\.\nSet on this computer only\. The repo's own default is 3\.\n$/);
    assert.match(limit(repo), /: up to 20 tickets at once, with/);
    assert.match(status(repo), /\n\n4 of 20 tickets in flight\.\n$/);
    assert.equal(git(repo.main, "status", "--porcelain").trim(), "");
  });
  test("a second number replaces the first, and `default` goes back to the repo's own, also when nothing was set", () => {
    const repo = newRepo({ maxTickets: 4 });
    limit(repo, "20");
    assert.match(limit(repo, "8"), /up to 8 tickets at once \(it was 20\)/);
    assert.match(limit(repo, "default"), /up to 4 tickets at once \(it was 8\)[\s\S]*the repo's own default/);
    assert.match(limit(repo, "default"), /up to 4 tickets at once, with/);
  });
  test("from inside a ticket's worktree, it is the same limit", () => {
    const repo = newRepo();
    fs.writeFileSync(path.join(repo.main, "a.txt"), "a\n");
    commitAll(repo.main, "start");
    const wt = path.join(repo.main, ".claude", "worktrees", "abc-1");
    git(repo.main, "worktree", "add", "-q", wt, "-b", "feat/abc-1-x");
    limit(wt, "12");
    assert.match(limit(repo), /up to 12 tickets at once, with/);
  });
  test("one below what is in flight stops nothing, and says so", () => {
    const repo = newRepo();
    withTickets(repo, 4);
    assert.match(limit(repo, "2"), /up to 2 tickets at once \(it was 3\)[\s\S]*4 in flight now\.[\s\S]*The ones in flight carry on\. A new one starts once there is room\./);
    assert.doesNotMatch(limit(repo, "4"), /carry on/);
  });
  test("anything that isn't a number from 1 to 999 is refused, and changes nothing", () => {
    const repo = newRepo();
    limit(repo, "7");
    for (const bad of [["0"], ["-1"], ["2.5"], ["twenty"], ["1000"], ["1e2"], [""], ["5", "6"]]) refused(repo.main, bad, /^Usage: /);
    assert.match(limit(repo), /up to 7 tickets/);
  });
  test("a git setting changed by hand into something else doesn't count", () => {
    const repo = newRepo({ maxTickets: 6 });
    git(repo.main, "config", "--local", "orchestrator-kit.agent-limit", "lots");
    assert.match(limit(repo), /up to 6 tickets/);
    assert.match(limit(repo, "9"), /up to 9 tickets/);
  });
  test("a folder the kit isn't set up in is refused", () => {
    const dir = path.join(tmp, "plain");
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    refused(dir, ["20"], /isn't set up for the orchestrator kit/);
  });
});

test("orchestrator-kit-status says how many are in flight when a ticket starts, waits its turn or ends, and not at each step between", () => {
  const repo = newRepo();
  limit(repo, "20");
  assert.match(status(repo, "abc-1", "--title", "One", "--step", "agree"), /\n1 of 20 tickets in flight\.\n$/);
  assert.match(status(repo, "abc-2", "--title", "Two", "--step", "queued"), /\n1 of 20 tickets in flight\.\n$/);
  assert.match(status(repo, "abc-2", "--step", "agree"), /\n2 of 20 tickets in flight\.\n$/);
  assert.equal(status(repo, "abc-1", "--step", "build", "--part", "1/2"), "ABC-1: Building part 1 of 2.\n");
  assert.match(status(repo, "abc-1", "--step", "merged"), /\n1 of 20 tickets in flight\.\n$/);
  assert.match(status(repo, "abc-2", "--step", "dropped"), /\n0 of 20 tickets in flight\.\n$/);
});
