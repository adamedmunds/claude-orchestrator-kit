// node --test tests/
// What the factory page is told about a repo (scripts/factory-state.mjs):
// each ticket's state from its own files, when one has gone quiet, and that
// one ticket's bad file doesn't hide the others.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { QUIET_MS, repoState } from "../plugins/orchestrator-kit/scripts/factory-state.mjs";
import { busyDay, draft, kitRepoAt, MIN, record } from "./factory-helpers.mjs";
import { tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-factory-state-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const newRepo = () => kitRepoAt(path.join(tmp, `repo-${++n}`));
const now = Date.now();
const projects = path.join(tmp, "projects");
fs.mkdirSync(projects);
const prUrl = (root, number) => `https://github.com/o/r/pull/${number}`;
const stateOf = (repo, more) => repoState(repo.main, { id: "r", name: "shop", now, projects, prUrl, ...more });
const only = (repo) => {
  const s = stateOf(repo);
  assert.deepEqual(s.problems, []);
  assert.equal(s.tickets.length, 1);
  return s.tickets[0];
};
// A session's files, each last written `ago` minutes ago: its transcript,
// and its agents' ({ name: [ago, meta] }).
let s = 0;
function session(ago, agents = {}) {
  const id = `00000000-0000-0000-0000-${String(++s).padStart(12, "0")}`;
  const dir = path.join(projects, "C--some-repo");
  const touch = (file, minutes) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}\n");
    const at = new Date(now - minutes * MIN);
    fs.utimesSync(file, at, at);
  };
  touch(path.join(dir, `${id}.jsonl`), ago);
  for (const [name, [minutes, meta]] of Object.entries(agents)) {
    touch(path.join(dir, id, "subagents", `agent-${name}.jsonl`), minutes);
    if (meta) fs.writeFileSync(path.join(dir, id, "subagents", `agent-${name}.meta.json`), JSON.stringify(meta));
  }
  return id;
}

describe("a ticket's state", () => {
  test("a busy day: who works, who waits for you or for something else, what's next and merged", () => {
    const day = busyDay(path.join(tmp, "day"), { now, session: session(35) });
    const states = Object.fromEntries(Object.values(day).flatMap((r) => stateOf(r).tickets.map((t) => [t.key, [t.state, t.by, t.step, t.doing]])));
    assert.deepEqual(states, {
      "SHOP-37": ["waiting", "lead", 6, "Try 6 things on your phone"],
      "SHOP-31": ["working", "reviewer", 5, "Final review, round 2"],
      "SHOP-33": ["working", "builder", 3, "Building part 2 of 4"],
      "MAP-42": ["working", "tester", 4, "Testing, 2 of 5 checks passed"],
      "MAP-40": ["quiet", "builder", 3, "Building part 1 of 3"],
      "MAP-41": ["waiting", "lead", 1, "Should blending change tiles you placed by hand?"],
      "BOT-1": ["waiting", "lead", 7, "Can pull request #7 be merged?"],
      "BOT-2": ["blocked", "lead", 2, "Waits for BOT-1"],
    });
    const shop = stateOf(day.shop);
    assert.deepEqual(shop.next.map((t) => [t.key, t.state]), [["SHOP-34", "Needs refining"]]);
    assert.deepEqual(shop.merged.map((t) => t.key), ["SHOP-36", "SHOP-35", "SHOP-32", "SHOP-30", "SHOP-29"]);
  });
  test("a ticket waiting for the owner: what, since when, and where to answer", () => {
    const repo = newRepo();
    record(repo, "abc-1", [[60, { title: "X", step: "build" }], [20, { step: "check", ask: "Try it", todo: ["Tap it"], detail: "On a phone" }], [5, { port: 3000 }]], { now });
    const t = only(repo);
    assert.deepEqual([t.ask, t.todo, t.detail, t.reply, now - t.since], ["Try it", ["Tap it"], "On a phone", "Answer in the shop session in Claude Code.", 20 * MIN]);
  });
  test("progress, checks, decisions, pull request and proof page come from the ticket's files", () => {
    const { shop } = busyDay(path.join(tmp, "day2"), { now });
    record(shop, "shop-37", [[1, { pr: 12 }]], { now });
    const t = stateOf(shop).tickets.find((x) => x.key === "SHOP-37");
    assert.deepEqual(t.progress, ["20 checks agreed", "Split into 5 parts", "All 5 parts built", "14 of 14 passed, and 6 more need you", "Done after 2 rounds", "6 things to try", "#12 is open"]);
    assert.equal(t.decisions.length, 6);
    assert.deepEqual(t.decisions[0], ["\"See your cards\" leaves the basket", "The basket stays saved"], "the newest is first");
    assert.deepEqual(t.pr, { number: 12, url: "https://github.com/o/r/pull/12" });
    assert.equal(t.proof, "/proof/r/shop-37-gift-cards-in-the-phone-app/index.html");
    fs.writeFileSync(path.join(shop.runs, "shop-37-gift-cards-in-the-phone-app", "evidence", "evidence.json"), JSON.stringify({ pageUrl: "https://claude.ai/x" }));
    const proof = () => stateOf(shop).tickets.find((x) => x.key === "SHOP-37").proof;
    assert.equal(proof(), "https://claude.ai/x", "a published page wins");
    fs.writeFileSync(path.join(shop.runs, "shop-37-gift-cards-in-the-phone-app", "evidence", "evidence.json"), JSON.stringify({ pageUrl: "javascript:alert(1)" }));
    assert.match(proof(), /^\/proof\//, "only a web address is a link");
  });
  test("checks: the brief says how many there will be, and a failed one is said", () => {
    const repo = newRepo();
    draft(record(repo, "abc-1", [[60, { title: "X", step: "build" }], [20, { step: "test" }]], { now }), { passed: 3, failed: 1, total: 8, owner: 1 });
    const t = only(repo);
    assert.deepEqual([t.bar, t.doing, t.progress[3]], [[3, 8], "Testing, 3 of 8 checks passed", "3 of 8 passed, 1 failed, and 1 more needs you"]);
  });
  test("the timeline has a block for each stretch of work and each wait for you, and none while it waits for something else", () => {
    const repo = newRepo();
    record(repo, "abc-1", [[60, { title: "X", step: "plan" }], [50, { blocked: "ABC-2" }], [40, { step: "build" }], [30, { ask: "A or B?" }], [10, { answered: true }]], { now });
    assert.deepEqual(only(repo).blocks.map((b) => [b.who, (now - b.from) / MIN, b.to && (now - b.to) / MIN]), [["lead", 60, 50], ["builder", 40, 30], ["you", 30, 10], ["builder", 10, null]]);
  });
  test("a ticket merged over two weeks ago has left the page", () => {
    const repo = newRepo();
    record(repo, "abc-1", [[13 * 24 * 60, { title: "New", step: "merged" }]], { now });
    record(repo, "abc-2", [[15 * 24 * 60, { title: "Old", step: "merged" }]], { now });
    assert.deepEqual(stateOf(repo).merged.map((t) => t.key), ["ABC-1"]);
  });
});

describe("gone quiet", () => {
  const ticket = (id, change = {}) => {
    const repo = newRepo();
    record(repo, "abc-1", [[90, { title: "X", step: "plan", session: id }], [60, { step: "build", ...change }]], { now });
    return only(repo);
  };
  test("nothing from the session for over 15 minutes: quiet since then, and it needs a look", () => {
    assert.equal(QUIET_MS, 15 * MIN);
    const t = ticket(session(16));
    assert.deepEqual([t.state, now - t.since, t.ask], ["quiet", 16 * MIN, "Gone quiet. Check the shop session"]);
    assert.deepEqual(t.blocks.at(-1).who, "you");
    assert.equal(ticket(session(14)).state, "working");
  });
  test("a ticket that waits for you or for something else is never quiet", () => {
    assert.equal(ticket(session(300), { ask: "A or B?" }).state, "waiting");
    assert.equal(ticket(session(300), { blocked: "ABC-2" }).state, "blocked");
  });
  test("an agent at work keeps it awake while the session itself waits", () => {
    assert.equal(ticket(session(40, { a: [2, { description: "ABC-1: build part 1" }] })).state, "working");
  });
  test("with several tickets in one session, a ticket's own agent decides, not another's", () => {
    assert.equal(ticket(session(1, { a: [30, { description: "ABC-1: build part 1" }], b: [1, { description: "ABC-2: test" }] })).state, "quiet");
    // Its agent has finished, so the session has the ticket again.
    assert.equal(ticket(session(1, { a: [30, { description: "ABC-1: build part 1", finished: true }] })).state, "working");
    // ABC-12's agent isn't ABC-1's.
    assert.equal(ticket(session(1, { a: [30, { description: "ABC-12: build" }] })).state, "working");
  });
  test("another ticket's agent at work doesn't hide that the session is stuck on this one", () => {
    assert.equal(ticket(session(40, { b: [1, { description: "ABC-2: build part 1" }] })).state, "quiet");
    // An agent that says no ticket could be this one's.
    for (const meta of [null, { description: "Look for the config" }, { description: "Note: not a key" }]) assert.equal(ticket(session(40, { b: [1, meta] })).state, "working", JSON.stringify(meta));
  });
  // The orchestrator runs the whole library itself, so no agent writes
  // anything while it runs: the results do (acceptance/playwright.config.ts).
  test("the whole library running in the ticket's worktree keeps it awake, for as long as cases keep finishing", () => {
    const running = (minutes, more = {}) => {
      const repo = newRepo();
      const worktree = ".claude/worktrees/abc-1";
      record(repo, "abc-1", [[190, { title: "X", step: "review", session: session(100, more.agents), worktree }], [100, { step: "pr", by: "tester" }]], { now });
      const results = path.join(repo.main, ...(more.in ?? worktree).split("/"), "acceptance", ".results", "test-output");
      fs.mkdirSync(results, { recursive: true });
      fs.utimesSync(results, new Date(now - minutes * MIN), new Date(now - minutes * MIN));
      return only(repo);
    };
    const t = running(2);
    assert.deepEqual([t.state, t.doing, t.ask], ["working", "Running every saved check", null]);
    // An agent of its own that stopped earlier doesn't hide the run.
    assert.equal(running(2, { agents: { a: [95, { description: "ABC-1: final review" }] } }).state, "working");
    // The run is over, or stuck: quiet since the last case.
    const over = running(40);
    assert.deepEqual([over.state, now - over.since], ["quiet", 40 * MIN]);
    // A run in the main checkout isn't this ticket's.
    const other = running(2, { in: "." });
    assert.deepEqual([other.state, now - other.since], ["quiet", 100 * MIN]);
  });
  test("no session files to go by: never called quiet", () => {
    for (const id of ["11111111-0000-0000-0000-000000000000", null, "../../x"]) assert.equal(ticket(id).state, "working", String(id));
  });
  test("a change recorded just now counts, whatever the session's files say", () => {
    const repo = newRepo();
    record(repo, "abc-1", [[90, { title: "X", step: "plan", session: session(60) }], [3, { step: "build" }]], { now });
    assert.equal(only(repo).state, "working");
  });
});

describe("files that can't be read", () => {
  test("a broken, half-written or missing status affects only its own ticket, which is named", () => {
    const repo = newRepo();
    const dir = record(repo, "abc-1", [[30, { title: "Good", step: "build" }]], { now });
    const good = fs.readFileSync(path.join(dir, "status.json"), "utf8");
    for (const text of ["", good.slice(0, 200), "null", good.replace('"build"', '"cooking"'), good.replace(/"history":\[[^\]]*\]/, '"history":[]')]) {
      fs.mkdirSync(path.join(repo.runs, "abc-2-bad"), { recursive: true });
      fs.writeFileSync(path.join(repo.runs, "abc-2-bad", "status.json"), text);
      const st = stateOf(repo);
      assert.deepEqual(st.tickets.map((t) => t.key), ["ABC-1"]);
      assert.equal(st.problems.length, 1);
      assert.match(st.problems[0], /^abc-2-bad: its status can't be read/);
    }
    fs.rmSync(path.join(repo.runs, "abc-2-bad"), { recursive: true });
    fs.mkdirSync(path.join(repo.main, ".claude", "worktrees", "abc-3"), { recursive: true });
    fs.mkdirSync(path.join(repo.main, ".claude", "worktrees", "_base-main"));
    assert.deepEqual(stateOf(repo).problems, ["ABC-3: it has a worktree, but no status.json yet"]);
  });
  test("a status from when the browser was shared keeps its ticket on the page", () => {
    const repo = newRepo();
    const file = path.join(record(repo, "abc-1", [[30, { title: "X", step: "test" }]], { now }), "status.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), holds: ["browser"] }));
    assert.deepEqual(stateOf(repo).problems, []);
    assert.equal(only(repo).key, "ABC-1");
  });
  test("bad evidence, decisions or brief leave the ticket as it is", () => {
    const repo = newRepo();
    const dir = record(repo, "abc-1", [[60, { title: "X", step: "build" }], [20, { step: "test" }]], { now });
    fs.mkdirSync(path.join(dir, "evidence"));
    for (const text of ["{", '{"checklist":"x"}', '{"checklist":[null]}']) {
      for (const f of ["draft.json", "evidence.json"]) fs.writeFileSync(path.join(dir, "evidence", f), text);
      fs.writeFileSync(path.join(dir, "decisions.tsv"), "not\ta\tlog");
      fs.writeFileSync(path.join(dir, "brief.md"), "no list here");
      const t = only(repo);
      assert.deepEqual([t.doing, t.bar, t.decisions], ["Testing", null, []]);
    }
  });
  test("a repo that is gone, or whose config is broken, is a problem and not a crash", () => {
    assert.match(repoState(path.join(tmp, "gone"), { id: "r" }).problems[0], /isn't there any more.*\/factory off /);
    const repo = newRepo();
    fs.writeFileSync(path.join(repo.main, ".claude", "orchestrator-kit.json"), "{");
    assert.equal(stateOf(repo).problems.length, 1);
  });
});
