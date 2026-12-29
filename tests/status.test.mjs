// node --test tests/
// orchestrator-kit-status (scripts/status.mjs, status-lib.mjs): recording
// where a ticket is, the board written from every ticket's record, and what
// orchestrator-kit-wt records by itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { readStatus } from "../plugins/orchestrator-kit/scripts/status-lib.mjs";
import { kitRepoAt } from "./factory-helpers.mjs";
import { commitAll, git, plugin, runScript, script, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-status-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const newRepo = (config) => kitRepoAt(path.join(tmp, `repo-${++n}`), config);
const SESSION = "11111111-2222-3333-4444-555555555555";
const status = (repo, ...args) => runScript("status.mjs", args, repo.main, { CLAUDE_CODE_SESSION_ID: SESSION });
const ok = (repo, ...args) => {
  const r = status(repo, ...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const refused = (repo, args, why) => {
  const r = status(repo, ...args);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, why);
};
const read = (repo, run) => {
  const { status: s, problem, missing } = readStatus(path.join(repo.runs, run));
  assert.ok(s, problem ?? (missing && `no status in ${run}`));
  return s;
};
const board = (repo) => fs.readFileSync(path.join(repo.runs, "board.md"), "utf8");

// Commands started at the same moment: each one's exit code and what it said.
const together = (repo, commands) =>
  Promise.all(
    commands.map(
      (args) =>
        new Promise((resolve) => {
          const p = spawn(process.execPath, [script("status.mjs"), ...args], { cwd: repo.main });
          let text = "";
          for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (text += d));
          p.on("close", (code) => resolve({ code, text }));
        }),
    ),
  );

describe("recording a ticket", () => {
  test("a new ticket gets a run folder named after its title, and later changes find it by its key", () => {
    const repo = newRepo();
    assert.match(ok(repo, "ABC-1", "--title", "Refund part of a payment", "--step", "agree"), /^ABC-1: Agreeing what to build\. New run folder: abc-1-refund-part-of-a-payment\.$/m);
    assert.equal(ok(repo, "abc-1", "--step", "build", "--part", "2/4"), "ABC-1: Building part 2 of 4.\n");
    const s = read(repo, "abc-1-refund-part-of-a-payment");
    assert.deepEqual([s.ticket, s.title, s.step, s.by, s.part, s.parts, s.session], ["ABC-1", "Refund part of a payment", "build", "builder", 2, 4, SESSION]);
    assert.deepEqual(s.history.map((h) => [h.step, h.by, h.label]), [["agree", "lead", "Questions"], ["build", "builder", "Part 2"]]);
  });
  test("an existing run folder, such as the one /refine made, is used", () => {
    const repo = newRepo();
    fs.mkdirSync(path.join(repo.runs, "abc-1-partial-refunds"));
    ok(repo, "ABC-1", "--title", "Something else", "--step", "agree");
    assert.deepEqual(fs.readdirSync(repo.runs).sort(), ["abc-1-partial-refunds", "board.md"]);
  });
  test("it works from a ticket's worktree too, and writes in the main checkout", () => {
    const repo = newRepo();
    commitAll(repo.main);
    const wt = path.join(repo.main, ".claude", "worktrees", "abc-1");
    git(repo.main, "worktree", "add", "-q", wt, "-b", "feat/abc-1-x");
    const r = runScript("status.mjs", ["abc-1", "--title", "X", "--step", "plan"], wt);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(repo, "abc-1-x").step, "plan");
    assert.equal(fs.existsSync(path.join(wt, "notes")), false);
  });
  test("each step starts with its usual worker, and --by hands it over within the step", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "X", "--step", "plan");
    const by = (...args) => (ok(repo, "ABC-1", ...args), read(repo, "abc-1-x").by);
    assert.equal(by("--step", "build", "--part", "1/2"), "builder");
    assert.equal(by("--by", "reviewer"), "reviewer");
    assert.equal(by("--part", "2/2"), "builder");
    assert.equal(by("--step", "test"), "tester");
    assert.equal(by("--step", "review"), "reviewer");
    assert.equal(by("--by", "builder"), "builder");
    assert.equal(ok(repo, "ABC-1", "--by", "reviewer"), "ABC-1: Final review, round 3.\n");
    // Getting the owner's check or the PR ready isn't the reviewer's work.
    assert.equal(ok(repo, "ABC-1", "--step", "check"), "ABC-1: Getting your check ready.\n");
    assert.equal(ok(repo, "ABC-1", "--step", "pr"), "ABC-1: Getting the pull request ready.\n");
    assert.equal(ok(repo, "ABC-1", "--pr", "7"), "ABC-1: Looking after pull request #7.\n");
  });
  test("asking the owner: what, the list and the detail; the wait goes on until something else happens", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "X", "--step", "check", "--ask", "Try 2 things", "--todo", "One", "--todo", "Two", "--detail", "On your phone");
    const { waiting } = read(repo, "abc-1-x");
    assert.deepEqual([waiting.ask, waiting.todo, waiting.detail], ["Try 2 things", ["One", "Two"], "On your phone"]);
    ok(repo, "ABC-1", "--port", "3000");
    assert.deepEqual(read(repo, "abc-1-x").waiting, waiting, "a port says nothing about the answer");
    ok(repo, "ABC-1", "--answered");
    assert.equal(read(repo, "abc-1-x").waiting, null);
    ok(repo, "ABC-1", "--ask", "Merge it?");
    ok(repo, "ABC-1", "--by", "builder");
    assert.equal(read(repo, "abc-1-x").waiting, null, "work going on means they answered");
  });
  test("a shared thing has one holder: a second is refused by name, until it is given back or the ticket ends", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "One", "--step", "build", "--holds", "migration-slot", "--port", "3000");
    ok(repo, "ABC-2", "--title", "Two", "--step", "build");
    refused(repo, ["ABC-2", "--holds", "migration-slot"], /ABC-1 holds the migration slot/);
    assert.deepEqual(read(repo, "abc-2-two").holds, []);
    ok(repo, "ABC-1", "--holds", "migration-slot"); // its own: fine to say again
    ok(repo, "ABC-1", "--step", "merged");
    assert.deepEqual([read(repo, "abc-1-one").holds, read(repo, "abc-1-one").port], [[], null]);
    ok(repo, "ABC-2", "--holds", "migration-slot");
    ok(repo, "ABC-2", "--releases", "migration-slot");
    assert.deepEqual(read(repo, "abc-2-two").holds, []);
  });
  test("what it refuses, writing nothing", () => {
    const repo = newRepo();
    for (const [args, why] of [
      [["ABC-1", "--step", "plan"], /give its --title/],
      [["not a key", "--step", "plan"], /isn't a ticket key/],
      [["../../abc-1", "--title", "X"], /isn't a ticket key/],
      [["ABC-1", "--title", "X", "--step", "testing"], /--step must be one of queued, agree/],
      [["ABC-1", "--title", "X", "--by", "me"], /--by must be one of/],
      [["ABC-1", "--title", "X", "--part", "3/2"], /--part must be like 2\/4/],
      [["ABC-1", "--title", "X", "--port", "http"], /--port must be a number/],
      [["ABC-1", "--title", "X", "--ask", "x".repeat(81)], /80 characters at most, not 81\. Put the rest in --detail/],
      [["ABC-1", "--title", "X", "--todo", "Look"], /go with --ask/],
      [["ABC-1", "--title", "X", "--ask", "A?", "--blocked", "ABC-2"], /give one/],
      [["ABC-1", "--title", "X", "--step", "merged", "--ask", "A?"], /isn't in flight/],
      [["ABC-1", "--title"], /--title needs a value/],
      [["ABC-1", "--colour", "red"], /Unknown option --colour/],
      [["ABC-1", "ABC-2", "--step", "plan"], /One ticket at a time/],
      [["ABC-1"], /Nothing to change/],
      [["--step", "plan"], /Which ticket\?/],
    ])
      refused(repo, args, why);
    assert.deepEqual(fs.readdirSync(repo.runs), []);
  });
  test("a broken status file is never overwritten", () => {
    const repo = newRepo();
    const file = path.join(repo.runs, "abc-1-x", "status.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{ "version": 1, "tic');
    refused(repo, ["ABC-1", "--step", "plan"], /can't be read: it isn't valid JSON/);
    assert.equal(fs.readFileSync(file, "utf8"), '{ "version": 1, "tic');
  });
  test("a ticket with several run folders: the one still open, or the folder's name", () => {
    const repo = newRepo();
    ok(repo, "abc-1-first", "--title", "First", "--step", "build");
    ok(repo, "abc-1-second", "--title", "Second", "--step", "plan");
    refused(repo, ["ABC-1", "--step", "test"], /2 run folders: abc-1-first, abc-1-second/);
    ok(repo, "abc-1-first", "--step", "merged");
    ok(repo, "ABC-1", "--step", "test");
    assert.deepEqual([read(repo, "abc-1-first").step, read(repo, "abc-1-second").step], ["merged", "test"]);
  });
  test("the next PR of a merged ticket is a record of its own, and the merged one stays as it was", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "Part one", "--step", "pr", "--pr", "7");
    ok(repo, "ABC-1", "--step", "merged");
    const merged = read(repo, "abc-1-part-one");
    refused(repo, ["ABC-1", "--step", "agree"], /ABC-1 is merged\. For another PR of it, give that one a --title of its own.*abc-1-part-one/);
    refused(repo, ["ABC-1", "--title", "Part one", "--step", "agree"], /ABC-1 is merged/);
    assert.match(ok(repo, "ABC-1", "--title", "Part two", "--step", "agree"), /New run folder: abc-1-part-two\./);
    ok(repo, "ABC-1", "--step", "build");
    assert.deepEqual(read(repo, "abc-1-part-one"), merged);
    assert.deepEqual([read(repo, "abc-1-part-two").step, read(repo, "abc-1-part-two").pr], ["build", null]);
    ok(repo, "abc-1-part-one", "--step", "pr"); // by its folder's name, it can be opened again
    assert.equal(read(repo, "abc-1-part-one").step, "pr");
  });
  test("a slot stays taken when the ticket that may hold it can't be read", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "One", "--step", "build", "--holds", "migration-slot");
    ok(repo, "ABC-2", "--title", "Two", "--step", "build");
    const file = path.join(repo.runs, "abc-1-one", "status.json");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\}\s*$/, ""));
    refused(repo, ["ABC-2", "--holds", "migration-slot"], /abc-1-one may hold the migration slot, but its status can't be read/);
    ok(repo, "ABC-2", "--holds", "default-port");
  });
  test("commands at the same moment: one gets the slot, and no change is lost", async () => {
    const repo = newRepo();
    const keys = [1, 2, 3, 4, 5].map((i) => `ABC-${i}`);
    for (const k of keys) ok(repo, k, "--title", "X", "--step", "build");
    const out = await together(repo, [...keys.map((k) => [k, "--holds", "migration-slot"]), ["ABC-1", "--port", "3001"], ["ABC-1", "--pr", "9"], ["ABC-1", "--title", "Y"]]);
    assert.equal(out.slice(0, 5).filter((o) => o.code === 0).length, 1, out.map((o) => o.text).join(""));
    assert.equal(keys.filter((k) => read(repo, `${k.toLowerCase()}-x`).holds.length).length, 1);
    const s = read(repo, "abc-1-x");
    assert.deepEqual([s.port, s.pr, s.title], [3001, 9, "Y"]);
    assert.deepEqual(fs.readdirSync(repo.runs).filter((f) => f.startsWith(".")), [], "the lock is gone");
  });
  test("a lock left by a command that was stopped doesn't hold up the next for long", () => {
    const repo = newRepo();
    const lock = path.join(repo.runs, ".status.lock");
    fs.writeFileSync(lock, "1");
    const old = new Date(Date.now() - 11_000);
    fs.utimesSync(lock, old, old);
    ok(repo, "ABC-1", "--title", "X", "--step", "build");
    assert.equal(fs.existsSync(lock), false);
  });
  test("outside a kit repo it says so", () => {
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    assert.match(runScript("status.mjs", [], plain).stderr, /Not inside a git repo/);
    git(plain, "init", "-q");
    assert.match(runScript("status.mjs", [], plain).stderr, /isn't set up for the orchestrator kit/);
  });
});

describe("the board", () => {
  test("has what it takes to pick each ticket up again: step, wait, branch, worktree, port, PR, folder, holders, checks set aside", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "Pipes | and\nlines", "--step", "check", "--port", "3000", "--holds", "default-port", "--pr", "#12", "--ask", "Try 2 things on your phone");
    ok(repo, "ABC-2", "--title", "Second", "--step", "queued", "--note", "Needs refining");
    ok(repo, "ABC-3", "--title", "Third", "--step", "merged", "--pr", "9");
    ok(repo, "ABC-4", "--title", "Fourth", "--step", "build", "--blocked", "ABC-1");
    for (const [run, setAside, ranAt] of [["abc-1-pipes-and-lines", 3, "2026-01-02T00:00:00Z"], ["abc-3-third", 5, "2026-01-01T00:00:00Z"]]) {
      fs.mkdirSync(path.join(repo.runs, run, "evidence"), { recursive: true });
      fs.writeFileSync(path.join(repo.runs, run, "evidence", "library.json"), JSON.stringify({ setAside, ranAt }));
    }
    const out = ok(repo);
    assert.equal(out, `${board(repo)}\n2 of 3 tickets in flight.\n`);
    assert.match(out, /^\| ABC-1 \| Pipes \\\| and lines \| 6\. check \| \*\*Waits for the owner:\*\* Try 2 things on your phone \| .* \| 3000 \| #12 \| abc-1-pipes-and-lines \|$/m);
    assert.match(out, /^\| ABC-4 \| Fourth \| 3\. build \| Waits for ABC-1 \|/m);
    assert.match(out, /^- \*\*Default port:\*\* ABC-1$/m);
    assert.match(out, /^- \*\*Migration slot:\*\* free$/m);
    assert.match(out, /^- \*\*Checks set aside:\*\* 3 \(ABC-1, 2026-01-02\)$/m);
    assert.match(out, /## Up next[\s\S]*\| ABC-2 \| Second \| Needs refining \| abc-2-second \|/);
    assert.match(out, /## Merged lately\n\n- ABC-3 Third \(#9\), /);
  });
  test("a ticket whose status can't be read is listed, and the others still are", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "One", "--step", "build");
    fs.mkdirSync(path.join(repo.runs, "abc-2-two"));
    for (const [text, why] of [["{", /it isn't valid JSON/], ["[]", /it isn't a JSON object/], ['{"version":1}', /`ticket` is missing/]]) {
      fs.writeFileSync(path.join(repo.runs, "abc-2-two", "status.json"), text);
      const out = ok(repo);
      assert.match(out, /^\| ABC-1 \|/m);
      assert.match(/## Can't be read\n\n(.*)/.exec(out)[1], why);
    }
  });
  test("a file from when the browser was shared still loads, and nothing lists the browser any more", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "One", "--step", "test", "--holds", "default-port");
    const file = path.join(repo.runs, "abc-1-one", "status.json");
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...old, holds: ["default-port", "browser"] }));
    const out = ok(repo);
    assert.match(out, /^\| ABC-1 \| One \| 4\. test \| Testing \|/m);
    assert.match(out, /^- \*\*Default port:\*\* ABC-1$/m);
    assert.doesNotMatch(out, /can't be read|browser/i);
    ok(repo, "ABC-1", "--step", "review");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).holds, ["default-port"]);
    refused(repo, ["ABC-1", "--holds", "browser"], /--holds must be one of migration-slot, default-port, not browser/);
  });
  test("a board kept by hand is moved to board-notes.md, once, and never lost", () => {
    const repo = newRepo();
    fs.writeFileSync(path.join(repo.runs, "board.md"), "# My board\n\nABC-1 is nearly done\n");
    assert.match(ok(repo, "ABC-1", "--title", "One", "--step", "build"), /written by hand, so that copy is now .*board-notes\.md\. Cut it down/);
    assert.equal(fs.readFileSync(path.join(repo.runs, "board-notes.md"), "utf8"), "# My board\n\nABC-1 is nearly done\n");
    assert.match(board(repo), /^\| ABC-1 \|[\s\S]*Notes kept by hand are in `board-notes\.md`/m);
    assert.doesNotMatch(ok(repo, "ABC-1", "--step", "test"), /by hand/);
    // A second one, written over the command's: board-notes.md is kept too.
    fs.writeFileSync(path.join(repo.runs, "board.md"), "# Mine again\n");
    ok(repo, "ABC-1", "--step", "review");
    const kept = fs.readdirSync(repo.runs).filter((f) => f.startsWith("board-notes"));
    assert.deepEqual(kept.map((f) => fs.readFileSync(path.join(repo.runs, f), "utf8")).sort(), ["# Mine again\n", "# My board\n\nABC-1 is nearly done\n"]);
  });
  test("a line added by hand to the command's own board is kept too", () => {
    const repo = newRepo();
    ok(repo, "ABC-1", "--title", "One", "--step", "build");
    fs.appendFileSync(path.join(repo.runs, "board.md"), "Remember the seed data\n");
    assert.match(ok(repo), /written by hand, so that copy is now .*board-notes\.md/);
    assert.match(fs.readFileSync(path.join(repo.runs, "board-notes.md"), "utf8"), /^Remember the seed data$/m);
    assert.doesNotMatch(board(repo), /seed data/);
  });
  test("the first commands in a repo, at the same moment: every ticket is on the board, and the hand-kept one is whole", async () => {
    const repo = newRepo();
    fs.writeFileSync(path.join(repo.runs, "board.md"), "# My board\n");
    const out = await together(repo, [1, 2, 3, 4, 5, 6].map((i) => [`ABC-${i}`, "--title", `Ticket ${i}`, "--step", "build"]));
    assert.deepEqual(out.map((o) => o.code), [0, 0, 0, 0, 0, 0], out.map((o) => o.text).join(""));
    for (const i of [1, 2, 3, 4, 5, 6]) assert.match(board(repo), new RegExp(`^\\| ABC-${i} \\|`, "m"));
    assert.equal(fs.readFileSync(path.join(repo.runs, "board-notes.md"), "utf8"), "# My board\n");
    assert.deepEqual(fs.readdirSync(repo.runs).filter((f) => f.startsWith("board")).sort(), ["board-notes.md", "board.md"]);
  });
});

describe("orchestrator-kit-wt keeps the board", () => {
  const remote = path.join(tmp, "remote.git");
  git(tmp, "init", "-q", "--bare", "-b", "main", remote);
  const repo = kitRepoAt(path.join(tmp, "wt-repo"), { protectedBranches: ["main"], worktreeCopy: [], worktreeSetup: [] });
  commitAll(repo.main);
  git(repo.main, "remote", "add", "origin", remote);
  git(repo.main, "push", "-q", "-u", "origin", "main");
  const wt = (...args) => runScript("worktree.mjs", args, repo.main, { CLAUDE_CODE_SESSION_ID: SESSION });

  test("add records the branch, the worktree and the plan step; remove takes the worktree and port off", () => {
    ok(repo, "ABC-1", "--title", "Login copy", "--step", "agree");
    const r = wt("add", "ABC-1", "login-copy");
    assert.equal(r.status, 0, r.stderr);
    let s = read(repo, "abc-1-login-copy");
    assert.deepEqual([s.title, s.step, s.branch, s.worktree, s.base], ["Login copy", "plan", "feat/abc-1-login-copy", ".claude/worktrees/abc-1", "origin/main"]);
    ok(repo, "ABC-1", "--step", "pr", "--port", "3001");
    git(path.join(repo.main, ".claude", "worktrees", "abc-1"), "push", "-q", "origin", "HEAD");
    const gone = wt("remove", "ABC-1");
    assert.equal(gone.status, 0, gone.stderr);
    s = read(repo, "abc-1-login-copy");
    assert.deepEqual([s.step, s.worktree, s.port, s.branch], ["pr", null, null, "feat/abc-1-login-copy"]);
  });
  test("a worktree got back later: the ticket keeps its step and what it builds on", () => {
    const r = wt("add", "ABC-1", "login-copy", "--base", "origin/feat/abc-1-login-copy");
    assert.equal(r.status, 0, r.stderr);
    const s = read(repo, "abc-1-login-copy");
    assert.deepEqual([s.step, s.worktree, s.base], ["pr", ".claude/worktrees/abc-1", "origin/main"]);
  });
  test("a ticket recorded under its title moves to the worktree's folder, so there is one of it", () => {
    ok(repo, "ABC-2", "--title", "Dark mode", "--step", "queued");
    fs.writeFileSync(path.join(repo.runs, "abc-2-dark-mode", "refined.md"), "Status: ready\n");
    const r = wt("add", "ABC-2", "night-theme");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /abc-2 was recorded in abc-2-dark-mode; its record is now in abc-2-night-theme/);
    assert.deepEqual(fs.readdirSync(path.join(repo.runs, "abc-2-night-theme")).sort(), ["refined.md", "status.json"]);
    assert.equal(fs.existsSync(path.join(repo.runs, "abc-2-dark-mode")), false);
    const s = read(repo, "abc-2-night-theme");
    assert.deepEqual([s.title, s.step, s.history.map((h) => h.step)], ["Dark mode", "plan", ["queued", "plan"]]);
  });
  test("...also into a folder that is already there, taking nothing else with it", () => {
    ok(repo, "ABC-4", "--title", "Refund part of a payment", "--step", "agree");
    fs.writeFileSync(path.join(repo.runs, "abc-4-refund-part-of-a-payment", "notes.md"), "kept\n");
    fs.mkdirSync(path.join(repo.runs, "abc-4-partial-refunds"));
    fs.writeFileSync(path.join(repo.runs, "abc-4-partial-refunds", "refined.md"), "Status: ready\n");
    assert.equal(wt("add", "ABC-4", "partial-refunds").status, 0);
    assert.deepEqual(fs.readdirSync(path.join(repo.runs, "abc-4-partial-refunds")).sort(), ["refined.md", "status.json"]);
    assert.deepEqual(fs.readdirSync(path.join(repo.runs, "abc-4-refund-part-of-a-payment")), ["notes.md"]);
    assert.equal(ok(repo, "ABC-4", "--step", "build", "--part", "1/2"), "ABC-4: Building part 1 of 2.\n");
  });
  test("a ticket's PR that is under way keeps its own record when the next one gets a worktree", () => {
    ok(repo, "abc-5-first", "--title", "First", "--step", "pr");
    assert.equal(wt("add", "ABC-5", "second").status, 0);
    assert.deepEqual([read(repo, "abc-5-first").step, read(repo, "abc-5-second").step], ["pr", "plan"]);
  });
  test("a board that can't be written never stops a worktree being made", () => {
    fs.mkdirSync(path.join(repo.runs, "abc-3-x"));
    fs.writeFileSync(path.join(repo.runs, "abc-3-x", "status.json"), "{");
    const r = wt("add", "ABC-3", "x");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /warning: the board wasn't updated: .*it isn't valid JSON/);
    assert.ok(fs.existsSync(path.join(repo.main, ".claude", "worktrees", "abc-3")));
  });
});

// Every command in the orchestrator's table is one the command takes.
describe("the orchestrator's table of options", () => {
  const orch = fs.readFileSync(path.join(plugin, "agents", "orchestrator.md"), "utf8");
  const table = /^## The board\n[\s\S]*?(?=^## )/m.exec(orch)[0].split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| ---"));
  const examples = table.flatMap((row) => [...row.matchAll(/`(--[^`]+)`/g)].map((m) => m[1]));
  const repo = newRepo();
  test("covers every step and worker", () => {
    const text = examples.join("\n");
    for (const word of ["--step agree", "--step queued", "--step build", "--step test", "--step review", "--step check", "--step pr", "--step merged", "--step dropped", "--by lead", "--by builder", "--by tester", "--by reviewer"]) assert.ok(text.includes(word), word);
  });
  for (const [i, example] of examples.entries())
    test(example, () => {
      const key = `ABC-${i + 1}`;
      ok(repo, key, "--title", "X", "--step", "plan");
      const words = [...example.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]);
      ok(repo, key, ...(/^--(todo|detail)/.test(example) ? ["--ask", "A?"] : []), ...words);
      if (example.includes("--holds")) ok(repo, key, "--releases", words.at(-1));
    });
});
