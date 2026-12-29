// node --test tests/
// Re-verifying after a new commit (scripts/reverify.mjs, design §12). The
// rules that judge each item are tested with hand-made results (fast); then
// the command runs for real on the sample app, with Playwright and a real
// app server: evidence built at commit A through `orchestrator-kit-evidence
// build`, then a harmless commit, a commit that breaks one web check, and one
// whose database query no longer gives what it should. Needs Playwright (see
// findPlaywright in setup-helpers.mjs) and a POSIX sh for the query.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { prReadiness, validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { appProblem, headMovedAt, listenersOn, processStart } from "../plugins/orchestrator-kit/scripts/app-check.mjs";
import {
  acceptanceFailures,
  checklistDrift,
  descendants,
  draftForBuild,
  draftProblems,
  failNote,
  findShell,
  judge,
  keepForVerifier,
  killTree,
  parseArgs,
  queryFailure,
  runQuery,
  runTree,
  tagPattern,
  testFailures,
} from "../plugins/orchestrator-kit/scripts/reverify.mjs";
import { commitAll, findPlaywright, fixtureRepo, git, plugin, runScript, snapshot, tempDir } from "./setup-helpers.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
// A command that runs far too long: writes its pid to the file it's given,
// then waits a minute.
const SLOW = `import fs from "node:fs";
fs.writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => {}, 60000);
`;
// Whether process `pid` is running.
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
// The pids of `sleep <n>` processes running on this machine.
function sleepsFor(n) {
  if (process.platform === "win32") {
    const cmd = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'sleep.exe' -and $_.CommandLine -like '*${n}*' } | ForEach-Object { $_.ProcessId }`;
    return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true }).stdout.split(/\s+/).filter(Boolean);
  }
  return spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((l) => new RegExp(`\\bsleep ${n.replace(".", "\\.")}\\b`).test(l))
    .map((l) => l.trim().split(/\s+/)[0]);
}

// An acceptance-results.json as the kit's helper writes it; steps as [label, status, error?].
const result = (title, steps, { status, tags = ["@SAMPLE-12"], error } = {}) => ({
  title,
  titlePath: ["refunds/reason.spec.ts", title],
  file: "refunds/reason.spec.ts",
  tags,
  status: status ?? (steps.some((s) => s[1] !== "passed") ? "failed" : "passed"),
  ...(error ? { error } : {}),
  retry: 0,
  commit: B,
  dirty: false,
  steps: steps.map(([label, st, err]) => ({ label, startMs: 0, endMs: 10, status: st, ...(err ? { error: err } : {}) })),
});
const cites = (title) => ({
  type: "acceptance",
  spec: "acceptance/refunds/reason.spec.ts",
  test: title,
  titlePath: ["refunds/reason.spec.ts", title],
  step: "AC 1: x",
  status: "passed",
  video: null,
  startMs: 0,
  endMs: 10,
});
const oldItem = (evidence, extra = {}) => ({ id: "AC1", text: "t", kind: "web", status: "PASS", checkedAt: A, evidence, ...extra });

describe("the acceptance re-run, for one item", () => {
  test("its step passed in a test that passed: nothing failed", () =>
    assert.deepEqual(acceptanceFailures("AC1", oldItem([cites("refunds")]), { results: [result("refunds", [["AC 1: the list", "passed"]])], errors: [] }), []));
  test("its step failed: that's a failure, with the step's error", () => {
    const f = acceptanceFailures("AC1", oldItem([cites("refunds")]), { results: [result("refunds", [["AC 1: the list", "failed", "expected Refunds issued"]])], errors: [] });
    assert.equal(f.length, 1);
    assert.match(f[0], /the step "AC 1: the list" .* failed: expected Refunds issued/);
  });
  test("its step passed but the test failed later: a failure", () => {
    const f = acceptanceFailures("AC1", oldItem([cites("refunds")]), {
      results: [result("refunds", [["AC 1: the list", "passed"], ["AC 2: other", "failed"]], { error: "boom" })],
      errors: [],
    });
    assert.equal(f.length, 1);
    assert.match(f[0], /failed after the step for AC1: boom/);
  });
  test("the test it was checked by didn't run: a failure naming it", () => {
    const f = acceptanceFailures("AC1", oldItem([cites("refunds")]), { results: [], errors: ["spec didn't load"] });
    assert.deepEqual(f, ['the acceptance test "refunds" (acceptance/refunds/reason.spec.ts) didn\'t run (spec didn\'t load)']);
  });
  test("the test ran but has no step for it any more (it stopped before it): a failure", () => {
    const f = acceptanceFailures("AC1", oldItem([cites("refunds")]), { results: [result("refunds", [["Sign in: as support", "failed"]], { error: "no sign-in" })], errors: [] });
    assert.equal(f.length, 1);
    assert.match(f[0], /no longer has a step labelled "AC1: \.\.\."/);
  });
  test("a new test with a failing step for it counts too; another item's or another ticket's steps don't", () => {
    const run = {
      results: [
        result("refunds", [["AC 1: the list", "passed"]]),
        result("new one", [["ac-1: again", "failed"]]),
        result("api", [["AC 2: the API", "failed"]]),
      ],
      errors: [],
    };
    assert.equal(acceptanceFailures("AC1", oldItem([cites("refunds")]), run).length, 1);
    assert.deepEqual(acceptanceFailures("AC3", oldItem([]), run), []);
  });
  test("an item never checked by an acceptance test, and no run: nothing to say", () => assert.deepEqual(acceptanceFailures("AC1", oldItem([]), null), []));
});

describe("a unit item's tests, and a query", () => {
  const runs = new Map([
    ["test/a.test.mjs", { entry: { status: "passed", tests: [{ titlePath: ["limits", "asks for approval"], status: "passed", messages: [] }] } }],
    ["test/b.test.mjs", { entry: { status: "failed", tests: [{ titlePath: ["breaks"], status: "failed", messages: ["AssertionError: expected 1 to equal 2\n    at x"] }] } }],
    ["test/c.test.mjs", { error: "it wrote no JSON report" }],
  ]);
  const t = (file, name) => ({ type: "test", file, name });
  test("a test that passed: nothing failed (named with ' > ' between its titles)", () => assert.deepEqual(testFailures([t("test/a.test.mjs", "limits > asks for approval")], runs), []));
  test("a test that failed, one that's gone, a file that couldn't run: each a failure", () => {
    assert.match(testFailures([t("test/b.test.mjs", "breaks")], runs)[0], /"breaks" \(test\/b\.test\.mjs\) failed: AssertionError: expected 1 to equal 2/);
    assert.match(testFailures([t("test/a.test.mjs", "renamed")], runs)[0], /isn't in test\/a\.test\.mjs any more/);
    assert.match(testFailures([t("test/c.test.mjs", "x")], runs)[0], /couldn't be run: it wrote no JSON report/);
  });
  const q = { type: "query", command: "q", output: "Damaged item", expect: { equals: "Damaged item" } };
  test("a query whose output meets its expect passes; one that doesn't, exits non-zero or times out fails", () => {
    assert.equal(queryFailure(q, { output: "Damaged item", code: 0, timedOut: false, stderr: "" }), null);
    assert.match(queryFailure(q, { output: "Wrong size", code: 0, timedOut: false, stderr: "" }), /printed "Wrong size", which doesn't meet its expect \(equals "Damaged item"\)/);
    assert.match(queryFailure(q, { output: "Damaged item", code: 2, timedOut: false, stderr: "no database\n" }), /failed \(exit 2\): no database/);
    assert.match(queryFailure(q, { output: "", code: null, timedOut: true, stderr: "" }), /took longer than 60 seconds/);
    const contains = { ...q, expect: { contains: ["Damaged", "item"] } };
    assert.equal(queryFailure(contains, { output: "1 | Damaged item", code: 0, timedOut: false, stderr: "" }), null);
    assert.match(queryFailure(contains, { output: "1 | Damaged", code: 0, timedOut: false, stderr: "" }), /contains "Damaged", "item"/);
  });
});

describe("the verdict on an item", () => {
  const draft = (status = "PASS", kind = "web") => ({ id: "AC1", text: "t", kind, status });
  test("everything re-run passed: PASS at HEAD", () => assert.equal(judge(draft(), oldItem([cites("x")]), []).verdict, "pass"));
  test("anything failed: FAIL, whatever else the item has", () => {
    assert.deepEqual(judge(draft(), oldItem([cites("x")]), ["a", "b"]), { verdict: "fail", why: "a; b" });
    assert.equal(judge(draft(), oldItem([cites("x"), { type: "manual", text: "m", takenAt: A }]), ["a"]).verdict, "fail");
    assert.equal(judge(draft("FAIL"), oldItem([cites("x")], { status: "FAIL" }), ["a"]).verdict, "fail");
  });
  test("checked by hand, or with nothing to re-run: the verifier, saying which", () => {
    const manual = judge(draft(), oldItem([cites("x"), { type: "manual", text: "m", takenAt: A }]), []);
    assert.equal(manual.verdict, "verifier");
    assert.match(manual.why, /checked by hand/);
    const nothing = judge(draft(), oldItem([{ type: "screenshot", path: "s.png", caption: "c", takenAt: A }]), []);
    assert.equal(nothing.verdict, "verifier");
    assert.match(nothing.why, /nothing that can be re-run/);
  });
  test("the verifier marked it FAIL and what re-runs passes now: still the verifier's call, never a PASS", () => {
    const v = judge(draft("FAIL"), oldItem([cites("x")], { status: "FAIL" }), []);
    assert.equal(v.verdict, "verifier");
    assert.match(v.why, /only the verifier can say it passes/);
  });
  test("an owner item is left to the build", () => {
    assert.equal(judge(draft("OWNER CHECK", "owner"), oldItem([]), ["ignored"]).verdict, "owner");
  });
  test("a failure's note says what failed and how it was before", () => {
    assert.equal(failNote("the step failed", B, { status: "PASS", checkedAt: A }), "Re-checked at bbbbbbb: the step failed. It passed when last checked, at aaaaaaa.");
    assert.equal(failNote("x", B, { status: "FAIL", checkedAt: A }), "Re-checked at bbbbbbb: x. It failed when last checked too, at aaaaaaa.");
  });
});

describe("the draft built from, and what's kept for the verifier", () => {
  const q = { type: "query", command: "q", output: "old", expect: { equals: "old" } };
  const draft = {
    ticket: "SAMPLE-12",
    checklist: [
      { id: "AC1", text: "one", kind: "web", status: "PASS", note: "seen", evidence: [] },
      { id: "AC4", text: "four", kind: "db", status: "PASS", evidence: [q] },
    ],
  };
  test("a failed item becomes FAIL with the note; re-run queries carry their new output; the draft itself is untouched", () => {
    const before = structuredClone(draft);
    const d = draftForBuild(
      draft,
      new Map([["AC1", { verdict: "fail", why: "the step failed" }], ["AC4", { verdict: "pass" }]]),
      new Map([[q, "new"]]),
      B,
      new Map([["AC1", { status: "PASS", checkedAt: A }]]),
      { pr: 7 },
    );
    assert.equal(d.checklist[0].status, "FAIL");
    assert.match(d.checklist[0].note, /^Re-checked at bbbbbbb: the step failed\. It passed when last checked, at aaaaaaa\.$/);
    assert.equal(d.checklist[1].status, "PASS");
    assert.equal(d.checklist[1].evidence[0].output, "new");
    assert.equal(d.pr, 7);
    assert.deepEqual(draft, before);
  });
  test("no screenshot or file is copied in again: `from` is dropped, the path stays", () => {
    const shot = { type: "screenshot", path: "screenshots/ac1.png", caption: "c", from: "C:/wt/acceptance/.results/x/test-finished-1.png" };
    const file = { type: "file", path: "files/export.csv", caption: "c", from: "/tmp/export.csv" };
    const d = draftForBuild({ checklist: [{ id: "AC1", text: "one", kind: "web", status: "PASS", evidence: [shot, file] }] }, new Map(), new Map(), B, new Map());
    assert.deepEqual(d.checklist[0].evidence, [
      { type: "screenshot", path: "screenshots/ac1.png", caption: "c" },
      { type: "file", path: "files/export.csv", caption: "c" },
    ]);
  });

  // An item kept for the verifier, as the evidence had it and as the build
  // made it from the new run.
  const acc = (title, step, video, startMs) => ({ ...cites(title), step, video, results: video.replace("videos/", "results/").replace(".webm", ".json"), startMs });
  const keepCase = ({ verdict = "verifier", status = "PASS", shared = false } = {}) => {
    const old = { id: "AC5", text: "five", kind: "web", status, checkedAt: A, note: "by hand", evidence: [acc("x", "AC 5: x", "videos/x.webm", 1), { type: "manual", text: "m", takenAt: A }] };
    const built = { ...old, checkedAt: B, note: "new note", evidence: [acc("x", "AC 5: x", "videos/x.webm", 2), { type: "manual", text: "m", takenAt: A }] };
    const pass = { id: "AC1", text: "one", kind: "web", status: "PASS", checkedAt: B, evidence: [acc(shared ? "x" : "y", "AC 1: y", shared ? "videos/x.webm" : "videos/y.webm", 3)] };
    const copies = ["videos/x.webm", "results/x.json", "videos/y.webm", "results/y.json"].map((to) => ({ from: `/r/${to}`, to }));
    return { old, pass, ...keepForVerifier({ checklist: [pass, built] }, copies, new Map([["AC1", { verdict: "pass" }], ["AC5", { verdict }]]), new Map([["AC5", old]])) };
  };
  test("an item for the verifier stays exactly as it was, entries included, and the files they point at aren't replaced", () => {
    const { old, pass, data, copies } = keepCase();
    assert.deepEqual(data.checklist[0], pass);
    assert.deepEqual(data.checklist[1], old);
    assert.deepEqual(copies.map((c) => c.to), ["videos/y.webm", "results/y.json"]);
  });
  test("a FAIL the verifier marked stays as it was too, old entries included", () => {
    const { old, data } = keepCase({ status: "FAIL" });
    assert.deepEqual(data.checklist[1], old);
  });
  test("when another item needs the new run's copy of the same video, the kept entry becomes the new run's, so it matches the file", () => {
    const { data, copies } = keepCase({ shared: true });
    assert.equal(data.checklist[1].evidence[0].startMs, 2);
    assert.deepEqual(data.checklist[1].evidence[1], { type: "manual", text: "m", takenAt: A });
    assert.deepEqual([data.checklist[1].checkedAt, data.checklist[1].note], [A, "by hand"]);
    assert.ok(copies.some((c) => c.to === "videos/x.webm"));
  });
  test("items that aren't the verifier's are left as built", () => {
    const { data } = keepCase({ verdict: "pass" });
    assert.equal(data.checklist[1].checkedAt, B);
  });
  test("a draft whose checklist isn't the evidence's is drift: added, removed, reworded, another kind, newly FAIL", () => {
    const ev = { checklist: [{ id: "AC1", text: "one", kind: "web", status: "PASS" }, { id: "AC2", text: "two", kind: "api", status: "FAIL" }] };
    assert.deepEqual(checklistDrift({ checklist: [{ id: "AC1", text: "one", kind: "web", status: "PASS" }, { id: "AC2", text: "two", kind: "api", status: "PASS" }] }, ev), []);
    assert.deepEqual(checklistDrift({ checklist: [{ id: "AC2", text: "two", kind: "api", status: "FAIL" }] }, ev), ["AC1 is in evidence.json but not in the draft"]);
    assert.match(checklistDrift({ checklist: [...ev.checklist, { id: "AC3", text: "x", kind: "unit", status: "PASS" }] }, ev)[0], /AC3 is in the draft but not/);
    assert.match(checklistDrift({ checklist: [{ ...ev.checklist[0], text: "uno" }, ev.checklist[1]] }, ev)[0], /AC1's words differ/);
    assert.match(checklistDrift({ checklist: [{ ...ev.checklist[0], kind: "api" }, ev.checklist[1]] }, ev)[0], /AC1's kind differs/);
    assert.match(checklistDrift({ checklist: [{ ...ev.checklist[0], status: "FAIL" }, ev.checklist[1]] }, ev)[0], /AC1 is FAIL in the draft but PASS/);
  });
  test("so is any evidence entry the draft gives that evidence.json doesn't have the same: a query's command or expect, a test, a screenshot", () => {
    const q = { type: "query", command: "q", output: "Damaged item", expect: { equals: "Damaged item" } };
    const t = { type: "test", file: "test/a.test.mjs", name: "n" };
    const shot = { type: "screenshot", path: "s/a.png", caption: "c" };
    const ev = { checklist: [{ id: "AC4", text: "four", kind: "db", status: "PASS", evidence: [{ ...q, output: "Wrong size" }, t, { ...shot, takenAt: A }] }] };
    const draft = (evidence) => ({ checklist: [{ id: "AC4", text: "four", kind: "db", status: "PASS", evidence }] });
    // What the build or a re-run adds or drops doesn't count: takenAt, from, a query's output.
    assert.deepEqual(checklistDrift(draft([q, t, { ...shot, from: "/x/a.png" }]), ev), []);
    for (const changed of [
      [{ ...q, command: "echo x > marker; echo Damaged item" }, t, shot],
      [{ ...q, expect: { contains: ["Damaged"] } }, t, shot],
      [q, { ...t, name: "other" }, shot],
      [q, t, { ...shot, path: "s/b.png" }],
      [q, t],
      [q, t, shot, { type: "manual", text: "new" }],
    ])
      assert.match(checklistDrift(draft(changed), ev)[0] ?? "", /AC4's evidence entries .* differ between the draft and evidence\.json/, JSON.stringify(changed));
  });
});

describe("the draft's own checks, before anything runs", () => {
  let dir;
  before(() => {
    dir = tempDir("orch-kit-reverify-draft-");
    fs.mkdirSync(path.join(dir, "screenshots"));
    fs.writeFileSync(path.join(dir, "screenshots", "a.png"), "png");
  });
  after(() => dir && fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const draft = (items) => ({ ticket: "T-1", title: "t", base: "main", summary: { what: "w", why: "y", scope: "", outOfScope: "", tradeoffs: "" }, checklist: items });
  const web = (evidence, status = "PASS") => ({ id: "AC1", text: "one", kind: "web", status, evidence });
  test("a good draft has none", () => assert.deepEqual(draftProblems(draft([web([{ type: "screenshot", path: "screenshots/a.png", caption: "c" }])]), dir), []));
  test("the build's draft checks (a key the format doesn't have), a status for another kind, a screenshot not in the folder", () => {
    assert.match(draftProblems({ ...draft([web([])]), extra: 1 }, dir).join("\n"), /extra: isn't a key of the draft format/);
    assert.match(draftProblems(draft([web([], "OWNER CHECK")]), dir).join("\n"), /a web item's status is PASS or FAIL/);
    assert.match(draftProblems(draft([{ id: "AC9", text: "o", kind: "owner", status: "PASS" }]), dir).join("\n"), /an? owner item's status is OWNER CHECK or OWNER CONFIRMED/);
    assert.match(draftProblems(draft([web([{ type: "screenshot", path: "screenshots/b.png", caption: "c", from: "/somewhere/b.png" }])]), dir).join("\n"), /isn't there .*takes no new screenshots/);
    assert.match(draftProblems(draft([web([{ type: "file", path: "../x.csv", caption: "c" }])]), dir).join("\n"), /isn't a path inside the evidence folder/);
  });
});

describe("the app, and stopping what runs too long", () => {
  const url = "http://127.0.0.1:3100";
  const at = (s) => new Date(s * 1000 + 999);
  const one = (started, name = "node.exe", pid = 9) => ({ listeners: [{ pid, name, started }] });
  test("the one process listening on the app's port started in a later second than HEAD last moved: fine", () => {
    assert.equal(appProblem({ url, found: one(new Date(1001 * 1000)), moved: 1000 }), null);
    for (const local of ["http://localhost:3100/", "http://[::1]:3100", "https://127.0.0.1/"]) assert.equal(appProblem({ url: local, found: one(at(2000)), moved: 1000 }), null, local);
  });
  test("it started in the same second or earlier: refused, naming the process and its pid", () => {
    assert.equal(
      appProblem({ url, found: one(at(1000), "com.docker.backend.exe", 77), moved: 1000 }),
      "the app at http://127.0.0.1:3100 (com.docker.backend.exe, pid 77) was started before HEAD's log was last written (a commit, or git housekeeping such as gc); restart it from the worktree, then re-verify",
    );
    assert.match(appProblem({ url, found: one(at(900)), moved: 1000 }), /was started before HEAD's log was last written/);
  });
  test("nothing listening, more than one process, a start time or HEAD move that can't be read, a lookup that failed: refused", () => {
    assert.match(appProblem({ url, found: { listeners: [] }, moved: 1000 }), /^nothing is listening on port 3100 \(http:\/\/127\.0\.0\.1:3100\)/);
    assert.match(
      appProblem({ url, found: { listeners: [{ pid: 9, name: "node.exe", started: at(2000) }, { pid: 10, name: "npm.exe", started: at(2000) }] }, moved: 1000 }),
      /^more than one process is listening on port 3100 \(node\.exe, pid 9; npm\.exe, pid 10\)/,
    );
    assert.match(appProblem({ url, found: one(null), moved: 1000 }), /^can't read when the process listening on port 3100 \(node\.exe, pid 9\) started/);
    assert.match(appProblem({ url, found: one(at(2000)), moved: null }), /can't tell when HEAD last moved/);
    assert.match(appProblem({ url, found: { error: "no lsof" }, moved: 1000 }), /^can't tell which process is listening on port 3100 \(no lsof\)/);
  });
  test("an app that isn't on this machine: refused, whatever is listening here", () => {
    assert.match(appProblem({ url: "http://app.test:3100", found: one(at(2000)), moved: 1000 }), /^--app-url must be the ticket's app on this machine .*not app\.test/);
    assert.match(appProblem({ url: "http://10.0.0.5:3100", found: one(at(2000)), moved: 1000 }), /not 10\.0\.0\.5/);
  });
  test("the process listening on a port is found, with its name and start time; a free port has none", async () => {
    const server = net.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const { port } = server.address();
      const found = listenersOn(port);
      assert.equal(found.error, undefined, found.error);
      assert.equal(found.listeners.length, 1, JSON.stringify(found));
      const [l] = found.listeners;
      assert.equal(l.pid, process.pid);
      assert.match(l.name, /node/i);
      assert.ok(l.started && Math.abs(l.started.getTime() - processStart(process.pid).getTime()) < 2000, String(l.started));
      server.close();
      await new Promise((r) => server.once("close", r));
      assert.deepEqual(listenersOn(port).listeners, []);
    } finally {
      server.close();
    }
  });
  test("two processes on one port (one on 127.0.0.1, one on [::1]) are both found", async (t) => {
    const server = net.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address();
    const other = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${port}, "::1", () => console.log("up")).on("error", (e) => { console.log(e.code); process.exit(0); })`], { windowsHide: true });
    try {
      const said = await new Promise((r) => other.stdout.once("data", (c) => r(String(c).trim())));
      if (said !== "up") return t.skip(`can't listen on [::1]:${port} here (${said})`);
      const found = listenersOn(port);
      assert.deepEqual(found.listeners.map((l) => l.pid).sort(), [process.pid, other.pid].sort(), JSON.stringify(found));
      assert.match(appProblem({ url: `http://127.0.0.1:${port}`, found, moved: 0 }), /^more than one process is listening on port/);
    } finally {
      other.kill();
      server.close();
    }
  });
  test("a process tree is walked deepest first, and a reused parent pid doesn't pull another process's children in", () => {
    const procs = [
      { pid: 10, ppid: 1, created: 100 },
      { pid: 11, ppid: 10, created: 110 },
      { pid: 12, ppid: 11, created: 120 },
      { pid: 13, ppid: 10, created: 130 },
      // 20's parent was a process 11 that ended before today's 11 was created.
      { pid: 20, ppid: 11, created: 105 },
      { pid: 30, ppid: 2, created: 140 },
    ];
    assert.deepEqual(descendants(10, procs), [12, 13, 11, 10]);
  });
  test("a process's start time is read; a process that has ended has none", () => {
    const mine = processStart(process.pid);
    assert.ok(mine && mine.getTime() <= Date.now() && mine.getTime() > Date.now() - 60 * 60 * 1000, String(mine));
    const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
    assert.equal(processStart(gone), null);
  });
  test("HEAD's last move is read from the worktree's reflog, not from the commit's date (a pull can bring an old commit)", () => {
    const dir = tempDir("orch-kit-reverify-reflog-");
    try {
      fixtureRepo(dir);
      fs.writeFileSync(path.join(dir, "later.txt"), "x");
      git(dir, "add", "-A");
      const old = "2020-01-01T00:00:00Z";
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "made long ago"], {
        cwd: dir,
        env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old },
      });
      assert.equal(r.status, 0, String(r.stderr));
      // It arrives by a fast-forward, as from a pull: HEAD moves now.
      const pulled = git(dir, "rev-parse", "HEAD");
      git(dir, "reset", "-q", "--hard", "HEAD~1");
      git(dir, "merge", "-q", "--ff-only", pulled);
      assert.equal(git(dir, "log", "-1", "--format=%cI"), "2020-01-01T00:00:00Z");
      const t = headMovedAt(dir);
      assert.ok(Math.abs(t - Date.now() / 1000) < 120, String(t));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  test("a query that runs too long is stopped with everything it started", { skip: findShell() ? false : "needs a POSIX sh" }, async () => {
    const dir = tempDir("orch-kit-reverify-tree-");
    try {
      const pidFile = path.join(dir, "child.pid").replace(/\\/g, "/");
      fs.writeFileSync(path.join(dir, "slow.mjs"), SLOW);
      const r = await runQuery(findShell(), `node slow.mjs '${pidFile}'; echo done`, dir, 2);
      assert.equal(r.timedOut, true);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.ok(pid > 0);
      await sleep(500);
      assert.equal(alive(pid), false, `the shell's child ${pid} is still running`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  test("a run that isn't a shell (a test runner, Playwright) is stopped with the processes it started", async () => {
    const dir = tempDir("orch-kit-reverify-node-tree-");
    try {
      const pidFile = path.join(dir, "child.pid");
      fs.writeFileSync(path.join(dir, "slow.mjs"), SLOW);
      const parent = `require("node:child_process").spawn(process.execPath, ["slow.mjs", ${JSON.stringify(pidFile)}], { stdio: "inherit" }); setTimeout(() => {}, 60000);`;
      const r = await runTree(process.execPath, ["-e", parent], { cwd: dir, timeoutMs: 2000 });
      assert.equal(r.timedOut, true);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      await sleep(500);
      assert.equal(alive(pid), false, `the run's child ${pid} is still running`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  test("a run that has already exited isn't killed by its pid (it may be another process's by now)", async () => {
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true });
    try {
      await new Promise((r) => other.once("spawn", r));
      killTree({ pid: other.pid, exited: true, msys: null });
      await sleep(300);
      assert.equal(alive(other.pid), true, "an exited run's pid was killed");
    } finally {
      other.kill();
    }
  });
  // The shell's own children, in the shapes that slip past a kill by the
  // shell's pid: after a command, in the background with the shell gone, in
  // a subshell in a pipeline. Each sleeps for a length no other process
  // uses, to be found by it afterwards.
  for (const [n, command] of [
    ["31.1", "sleep 31.1; echo x"],
    ["31.2", "sleep 31.2 & exit 0"],
    ["31.3", "(sleep 31.3; echo y) | cat"],
  ])
    test(`a query \`${command}\` that runs too long leaves no sleep running`, { skip: findShell() ? false : "needs a POSIX sh" }, async () => {
      const started = Date.now();
      const r = await runQuery(findShell(), command, os.tmpdir(), 1);
      assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`);
      // `sleep 31.2 & exit 0` ends at once; only the sleep holds its output.
      assert.ok(r.timedOut || r.code === 0, JSON.stringify(r));
      await sleep(500);
      assert.deepEqual(sleepsFor(n), [], `a sleep ${n} is still running`);
    });
});

describe("arguments", () => {
  const base = ["--worktree", "w", "--evidence-dir", "e", "--app-url", "http://127.0.0.1:3100"];
  test("there's no --app-pid (the process listening on the app's port is found); the query timeout is seconds, 60 unless given", () => {
    assert.match(parseArgs([...base, "--runner", "node-test", "--app-pid", "4242"]).error, /Unknown argument "--app-pid"/);
    assert.equal(parseArgs([...base, "--runner", "node-test"]).opts.queryTimeout, 60);
    assert.equal(parseArgs([...base, "--runner", "node-test", "--query-timeout", "2"]).opts.queryTimeout, 2);
    for (const bad of ["0", "1.5", "x", "3601"]) assert.match(parseArgs([...base, "--runner", "node-test", "--query-timeout", bad]).error, /--query-timeout must be/);
  });
  test("the required ones, one runner, a command without quotes", () => {
    assert.ok(parseArgs([...base, "--runner", "node-test"]).opts);
    assert.ok(parseArgs([...base, "--command", "npx vitest run {file} --reporter=json --outputFile={report}"]).opts);
    assert.match(parseArgs(base).error, /one of --runner/);
    assert.match(parseArgs([...base, "--runner", "node-test", "--command", "x {file} {report}"]).error, /one of --runner/);
    assert.match(parseArgs([...base, "--runner", "vitest"]).error, /must be node-test/);
    assert.match(parseArgs([...base, "--command", "x {file}"]).error, /\{report\}/);
    assert.match(parseArgs([...base, "--command", "x '{file}' {report}"]).error, /don't quote/);
    assert.match(parseArgs(["--worktree", "w", "--evidence-dir", "e", "--runner", "node-test"]).error, /--app-url is required/);
    assert.match(parseArgs([...base.slice(0, 4), "--app-url", "localhost:3100", "--runner", "node-test"]).error, /http\(s\) URL/);
    assert.match(parseArgs([...base, "--runner", "node-test", "--pr", "x"]).error, /PR number/);
    assert.equal(parseArgs([...base, "--runner", "node-test", "--pr", "12"]).opts.pr, 12);
    assert.match(parseArgs([...base, "--runner", "node-test", "--page-url", "http://x"]).error, /https URL/);
    assert.match(parseArgs([...base, "--runner", "node-test", "--bogus", "1"]).error, /Unknown argument/);
  });
  test("--app-url may be given once for each app; the first is the one the acceptance cases run against", () => {
    const { opts } = parseArgs([...base, "--app-url", "http://127.0.0.1:4000", "--runner", "node-test"]);
    assert.deepEqual(opts.appUrls, ["http://127.0.0.1:3100", "http://127.0.0.1:4000"]);
    assert.equal(opts.appUrl, "http://127.0.0.1:3100");
    assert.match(parseArgs([...base, "--app-url", "nope", "--runner", "node-test"]).error, /--app-url must be an http\(s\) URL or none, not "nope"/);
    assert.match(parseArgs([...base, "--runner", "node-test", "--pr", "1", "--pr", "2"]).error, /--pr is given twice/);
  });
  test("--service-url may be given once for each shared service, but never on an --app-url's port", () => {
    const { opts } = parseArgs([...base, "--service-url", "http://127.0.0.1:54321", "--service-url", "ws://localhost:9099", "--runner", "node-test"]);
    assert.deepEqual(opts.serviceUrls, ["http://127.0.0.1:54321", "ws://localhost:9099"]);
    assert.match(parseArgs([...base, "--service-url", "http://localhost:3100/auth", "--runner", "node-test"]).error, /--app-url http:\/\/127\.0\.0\.1:3100 and --service-url http:\/\/localhost:3100\/auth name the same port/);
    assert.match(parseArgs([...base, "--service-url", "nope", "--runner", "node-test"]).error, /--service-url must be an http\(s\) or ws\(s\) URL, not "nope"/);
  });
  test("--app-url none, on its own, is for a ticket with no app checks", () => {
    const none = [...base.slice(0, 4), "--app-url", "none", "--runner", "node-test"];
    assert.deepEqual(parseArgs(none).opts.appUrls, ["none"]);
    assert.deepEqual(parseArgs([...none, "--service-url", "http://127.0.0.1:54321"]).opts.serviceUrls, ["http://127.0.0.1:54321"]);
    for (const args of [[...none, "--app-url", "http://127.0.0.1:3100"], [...base, "--app-url", "none", "--runner", "node-test"], [...none, "--app-url", "none"]])
      assert.match(parseArgs(args).error, /--app-url none can't be given with another --app-url/);
  });
  test("the tag pattern picks the ticket's tag and not a longer one", () => {
    const re = new RegExp(tagPattern("ABC-1"), "i");
    assert.match("refunds @ABC-1", re);
    assert.match("refunds @abc-1 @flaky", re);
    assert.doesNotMatch("refunds @ABC-12", re);
    assert.doesNotMatch("refunds @ABC-1-b", re);
  });
});

// --- the command, for real ---------------------------------------------------

const pw = findPlaywright();
const shell = findShell();
// tsx, which a repo may load through NODE_OPTIONS for its unit tests, from the same place.
const hasTsx = !pw.skip && fs.existsSync(path.join(pw.nodeModules, "tsx", "package.json"));
const skip = pw.skip ?? (shell ? false : "needs a POSIX sh (Git for Windows' on Windows) for the database query");

const TICKET = "SAMPLE-12";
const WEB_SPEC = `import { test, expect, ac } from "../_kit/ac";

test("the refunds page", { tag: "@${TICKET}" }, async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 1: the list is headed Refunds issued", async () => {
    await expect(page.getByRole("heading", { name: "Refunds issued" })).toBeVisible({ timeout: 2000 });
    // A named function inside the one the page runs.
    const headings = await page.evaluate(() => {
      const words = (h: Element) => h.textContent;
      return [...document.querySelectorAll("h2")].map(words);
    });
    expect(headings).toContain("Refunds issued");
  });
});

test("the API refuses over 1000", { tag: "@${TICKET}" }, async ({ page, request }) => {
  await page.goto("/");
  await ac(page, "AC 2: an amount over 1000 is refused", async () => {
    const res = await request.post("/api/refunds", { data: { amount: "1000.01" } });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe("Refunds over 1000.00 need a manager's approval");
  });
});
`;
// A case that reaches a shared local service when SERVICE_URL is set.
const SERVICE_SPEC = `import { test } from "../_kit/ac";

test("the shared service, when there is one", { tag: "@${TICKET}" }, async ({ request }) => {
  if (process.env.SERVICE_URL) await request.get(process.env.SERVICE_URL);
});
`;
// An existing case on main, which the ticket changes (a flagged change).
const LIST_SPEC = (heading) => `import { test, expect } from "../_kit/ac";

test("the page loads", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "${heading}" })).toBeVisible();
});
`;
const UNIT_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAmount } from "../src/refunds.mjs";

test("asks for a manager's approval over 1000", () => {
  assert.equal(parseAmount("1000.01").error, "Refunds over 1000.00 need a manager's approval");
});
`;
// A stand-in for the read-only database command the verification guide gives.
const DB_QUERY = `import fs from "node:fs";
const rows = JSON.parse(fs.readFileSync(new URL("./refunds.json", import.meta.url), "utf8"));
if (process.argv[2] === "last-reason") console.log(rows.at(-1).reason);
`;
const QUERY = "node db/query.mjs last-reason";

const DRAFT = {
  ticket: TICKET,
  title: "Refunds over 1000 need a manager's approval",
  base: "main",
  summary: { what: "Big refunds ask for a manager's approval.", why: "Support asked for it.", scope: "", outOfScope: "", tradeoffs: "" },
  checklist: [
    {
      id: "AC1",
      text: "The list of refunds is headed Refunds issued",
      kind: "web",
      status: "PASS",
      evidence: [{ type: "screenshot", path: "screenshots/ac1.png", caption: "The heading" }],
    },
    {
      id: "AC2",
      text: "POST /api/refunds with 1000.01 answers 400 asking for approval",
      kind: "api",
      status: "PASS",
      evidence: [{ type: "request", method: "POST", url: "http://127.0.0.1/api/refunds", status: 400, response: "{\"error\":\"...approval\"}" }],
    },
    { id: "AC3", text: "Amounts over 1000 ask for approval", kind: "unit", status: "PASS", evidence: [{ type: "test", file: "test/limit.test.mjs", name: "asks for a manager's approval over 1000" }] },
    { id: "AC4", text: "The last refund's reason is stored", kind: "db", status: "PASS", evidence: [{ type: "query", command: QUERY, output: "Damaged item", expect: { equals: "Damaged item" } }] },
    {
      id: "AC5",
      text: "An empty amount shows the message under the form on a phone",
      kind: "web",
      status: "PASS",
      evidence: [{ type: "manual", text: "Pressed Refund with no amount at 390 px wide; the message showed under the form." }],
    },
    { id: "AC6", text: "Support agree the wording", kind: "owner", status: "OWNER CHECK" },
  ],
};

function startApp(dir, started) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: "0" } });
    started.push(child);
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the app in ${dir} didn't start: ${out}`));
    }, 15000);
    child.stdout.on("data", (c) => {
      out += c;
      const m = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[1], port: Number(m[2]), child });
      }
    });
    child.on("exit", () => reject(new Error(`the app in ${dir} exited: ${out}`)));
  });
}
async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await gone;
  }
}
const listening = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

describe("the command, run with Playwright on the sample app", { skip }, () => {
  const tmp = tempDir("orch-kit-reverify-");
  const repo = path.join(tmp, "repo");
  const wt = path.join(tmp, "wt");
  const evidence = path.join(tmp, "evidence");
  const files = path.join(tmp, "files");
  const file = path.join(evidence, "evidence.json");
  const env = { ACCEPTANCE_BANNER_MS: "0" };
  const started = [];
  const apps = [];
  const sha = {};
  const runs = {};
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const item = (data, id) => data.checklist.find((i) => i.id === id);
  let app;

  // The app, (re)started from the worktree in a later second than the last
  // commit (the reflog that tells when HEAD moved is to the second).
  const restartApp = async () => {
    if (app) await stopChild(app.child);
    await sleep(1100);
    app = await startApp(wt, started);
    apps.push(app);
  };
  const commit = (message, edits) => {
    for (const [rel, text] of Object.entries(edits)) {
      fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
      fs.writeFileSync(path.join(wt, rel), text);
    }
    commitAll(wt, message);
    return git(wt, "rev-parse", "HEAD");
  };
  const reverify = (more = [], { url = app.url, dir = evidence, extraEnv = {} } = {}) =>
    runScript("reverify.mjs", ["--worktree", wt, "--evidence-dir", dir, "--app-url", url, "--runner", "node-test", ...more], wt, { ...env, ...extraEnv });
  // A copy of the evidence folder, for a run that mustn't touch the real one.
  const copyEvidence = (name) => {
    const dir = path.join(tmp, name);
    fs.cpSync(evidence, dir, { recursive: true });
    return dir;
  };
  // Rewrites a JSON file in place.
  const edit = (f, fn) => {
    const data = JSON.parse(fs.readFileSync(f, "utf8"));
    fn(data);
    fs.writeFileSync(f, JSON.stringify(data, null, 2));
  };
  const appText = () => fs.readFileSync(path.join(wt, "src", "app.mjs"), "utf8");

  before(async () => {
    // Playwright, copied (not linked) where Node finds it from the repos.
    for (const pkg of ["@playwright", "playwright", "playwright-core"]) fs.cpSync(path.join(pw.nodeModules, pkg), path.join(tmp, "node_modules", pkg), { recursive: true });
    // tsx too, with what it needs.
    for (const pkg of hasTsx ? ["tsx", "esbuild", "@esbuild", "get-tsconfig", "resolve-pkg-maps"].filter((p) => fs.existsSync(path.join(pw.nodeModules, p))) : [])
      fs.cpSync(path.join(pw.nodeModules, pkg), path.join(tmp, "node_modules", pkg), { recursive: true });

    fs.mkdirSync(repo);
    fixtureRepo(repo, { commit: false });
    // Not "type": "module", as many repos aren't: only there does tsx compile
    // the specs in Playwright's place.
    edit(path.join(repo, "package.json"), (p) => delete p.type);
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(repo, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(repo, "acceptance", "refunds"));
    fs.writeFileSync(path.join(repo, "acceptance", "refunds", "list.spec.ts"), LIST_SPEC("Issued refunds"));
    commitAll(repo, "sample app and its acceptance library");

    // The ticket, as built and verified: commit A.
    git(repo, "worktree", "add", "-q", "-b", "sample-12-approval", wt);
    const refunds = fs.readFileSync(path.join(wt, "src", "refunds.mjs"), "utf8").replace("need a manager", "need a manager's approval");
    sha.A = commit("the ticket and its checks", {
      "src/refunds.mjs": refunds,
      "src/app.mjs": appText().replace("<h2>Issued refunds</h2>", "<h2>Refunds issued</h2>"),
      "test/limit.test.mjs": UNIT_TEST,
      "db/query.mjs": DB_QUERY,
      "db/refunds.json": JSON.stringify([{ id: 1, reason: "Damaged item" }]),
      "acceptance/refunds/reason.spec.ts": WEB_SPEC,
      "acceptance/refunds/list.spec.ts": LIST_SPEC("Refunds issued"),
      "acceptance/refunds/service.spec.ts": SERVICE_SPEC,
    });
    await restartApp();

    // The verifier's run at A, the scripts' sections, and the build.
    const { NODE_TEST_CONTEXT, ...rest } = process.env;
    const cli = path.join(tmp, "node_modules", "@playwright", "test", "cli.js"); // the copy, which the specs load
    const pwRun = spawnSync(process.execPath, [cli, "test", "--config", "acceptance/playwright.config.ts", "--grep", `@${TICKET}`], {
      cwd: wt,
      encoding: "utf8",
      env: { ...rest, ...env, ACCEPTANCE_BASE_URL: app.url },
    });
    assert.equal(pwRun.status, 0, pwRun.stdout + pwRun.stderr);
    fs.mkdirSync(files);
    fs.mkdirSync(evidence);
    // The draft's screenshots are copied in from the run's own, with `from`,
    // as the draft format suggests.
    const outputs = path.join(wt, "acceptance", ".results", "test-output");
    const shots = fs
      .readdirSync(outputs)
      .map((d) => path.join(outputs, d, "test-finished-1.png"))
      .filter((f) => fs.existsSync(f));
    const shotAPI = shots.find((f) => /api/i.test(path.basename(path.dirname(f))));
    const shotPage = shots.find((f) => f !== shotAPI);
    assert.ok(shotAPI && shotPage, `screenshots: ${shots.join(", ")}`);
    const draft = structuredClone(DRAFT);
    draft.checklist[0].evidence[0].from = shotPage;
    draft.checklist[4].evidence.push({ type: "screenshot", path: "screenshots/ac5.png", caption: "The page at phone width", from: shotAPI });
    fs.writeFileSync(path.join(evidence, "draft.json"), JSON.stringify(draft, null, 2));
    for (const [name, args] of [
      ["prove-tests.mjs", ["--worktree", wt, "--base", "main", "--runner", "node-test", "--out", path.join(files, "tfb.json")]],
      ["changed-cases.mjs", ["--worktree", wt, "--base", "main", "--out", path.join(files, "cc.json")]],
      ["log-decision.mjs", [path.join(files, "decisions.tsv"), "decide", "Limit at 1000.00", "Support's number", "none", "brief", "accepted"]],
    ]) {
      const r = runScript(name, args, wt);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    }
    // The library ran at A against this app (so after it started).
    const library = { commit: sha.A, baseCommit: null, ranAt: new Date().toISOString(), total: 3, passed: 3, failed: 0, ticketFailed: 0, brokeIt: [], alreadyBroken: [], unreliable: [], setAside: 0 };
    fs.writeFileSync(path.join(files, "library.json"), JSON.stringify(library));
    const build = runScript(
      "evidence.mjs",
      [
        "build",
        "--draft",
        path.join(evidence, "draft.json"),
        "--worktree",
        wt,
        "--evidence-dir",
        evidence,
        "--app-url",
        app.url,
        "--acceptance",
        path.join(wt, "acceptance", ".results"),
        "--tests-fail-before",
        path.join(files, "tfb.json"),
        "--changed-cases",
        path.join(files, "cc.json"),
        "--library",
        path.join(files, "library.json"),
        "--decisions",
        path.join(files, "decisions.tsv"),
      ],
      wt,
    );
    assert.equal(build.status, 0, build.stdout + build.stderr);
    // Since then: the owner confirmed AC6, the verifier gave the flagged
    // change its reason, and the PR was opened.
    const a = read();
    Object.assign(item(a, "AC6"), { status: "OWNER CONFIRMED", owner: { note: "Support are happy with it", confirmedAt: sha.A, confirmedOn: "2026-11-30T15:00:00Z" } });
    a.changedCases.flagged[0].reason = "AC 1 renames the heading.";
    a.pr = 7;
    assert.deepEqual(validateEvidence(a), []);
    fs.writeFileSync(file, JSON.stringify(a, null, 2));
    runs.A = a;
    const readShots = () => ["ac1.png", "ac5.png"].map((n) => fs.readFileSync(path.join(evidence, "screenshots", n)));
    runs.shotsA = readShots();

    // B: a harmless commit.
    sha.B = commit("docs: a note", { "README.md": "# sample app\n\nA note.\n" });
    await restartApp();
    runs.B = reverify();
    runs.dataB = read();
    runs.shotsB = readShots();
    const accB = item(runs.dataB, "AC1").evidence.find((e) => e.type === "acceptance");
    runs.resultsB = accB && JSON.parse(fs.readFileSync(path.join(evidence, ...accB.results.split("/")), "utf8"));
    runs.readyB = runScript("evidence.mjs", ["ready", file, "--head", sha.B], wt);

    // B again, as a repo whose unit tests need tsx runs it.
    if (hasTsx) {
      const dir = copyEvidence("evidence-tsx");
      runs.tsx = reverify([], { dir, extraEnv: { NODE_OPTIONS: "--import=tsx" } });
      runs.tsxData = JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8"));
    }

    // C: breaks the web check for AC1.
    sha.C = commit("rename the heading again", { "src/app.mjs": appText().replace("<h2>Refunds issued</h2>", "<h2>Refunds made</h2>") });
    // First with the app still running B's code, and an unrelated process
    // started since the commit (it isn't the one listening): refused before
    // anything runs.
    const report = path.join(wt, "acceptance", ".results", "report.json");
    await sleep(1100);
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { windowsHide: true });
    started.push(unrelated);
    runs.beforeStale = snapshot(evidence);
    runs.reportBeforeStale = fs.readFileSync(report);
    runs.staleApp = reverify();
    runs.stalePid = app.child.pid;
    runs.afterStale = snapshot(evidence);
    runs.reportAfterStale = fs.readFileSync(report);
    await stopChild(unrelated);
    runs.notLocal = reverify([], { url: app.url.replace("127.0.0.1", "app.test") });
    await restartApp();
    runs.C = reverify();
    runs.dataC = read();

    // D: AC1 fixed; the stored reason is no longer what AC4 expects. A newer
    // library run comes with it.
    sha.D = commit("put the heading back, and change the data", {
      "src/app.mjs": appText().replace("<h2>Refunds made</h2>", "<h2>Refunds issued</h2>"),
      "db/refunds.json": JSON.stringify([{ id: 1, reason: "Damaged item" }, { id: 2, reason: "Wrong size" }]),
    });
    await restartApp();
    await sleep(1100); // a run that starts in a later second than the app (ps gives whole seconds on macOS and Linux)
    fs.writeFileSync(path.join(files, "library-d.json"), JSON.stringify({ ...library, commit: sha.D, ranAt: new Date().toISOString() }));
    runs.D = reverify(["--library", path.join(files, "library-d.json")]);
    runs.dataD = read();

    // Refusals: each must leave the evidence folder as it was.
    const results = path.join(wt, "acceptance", ".results", "report.json");
    runs.before = snapshot(evidence);
    runs.reportBefore = fs.readFileSync(results);
    runs.deadApp = reverify([], { url: "http://127.0.0.1:9" });
    runs.reportAfterDead = fs.readFileSync(results);
    runs.afterDead = snapshot(evidence);
    fs.writeFileSync(path.join(wt, "stray.txt"), "not committed");
    runs.dirty = reverify();
    fs.rmSync(path.join(wt, "stray.txt"));
    runs.afterDirty = snapshot(evidence);
    runs.reportAfterDirty = fs.readFileSync(results);
    // Evidence for a ticket none of the library's cases are tagged with:
    // Playwright runs nothing.
    const untagged = path.join(tmp, "evidence-untagged");
    fs.cpSync(evidence, untagged, { recursive: true });
    for (const f of ["evidence.json", "draft.json"]) {
      const p = path.join(untagged, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf8").replaceAll(TICKET, "SAMPLE-99"));
    }
    runs.untaggedBefore = snapshot(untagged);
    runs.untagged = reverify([], { dir: untagged });
    runs.untaggedAfter = snapshot(untagged);
    const noDraft = path.join(tmp, "evidence-no-draft");
    fs.cpSync(evidence, noDraft, { recursive: true });
    fs.rmSync(path.join(noDraft, "draft.json"));
    runs.noDraftBefore = snapshot(noDraft);
    runs.noDraft = reverify([], { dir: noDraft });
    runs.noDraftAfter = snapshot(noDraft);
    const broken = path.join(tmp, "evidence-broken");
    fs.cpSync(evidence, broken, { recursive: true });
    const bad = read();
    delete bad.commit;
    fs.writeFileSync(path.join(broken, "evidence.json"), JSON.stringify(bad));
    runs.invalid = reverify([], { dir: broken });
    // A draft the build would refuse (a key the format doesn't have): refused
    // before anything runs, not after.
    const typo = copyEvidence("evidence-draft-typo");
    edit(path.join(typo, "draft.json"), (d) => {
      d.relaseNotes = "a typo";
    });
    runs.reportBeforeTypo = fs.readFileSync(results);
    runs.typo = reverify([], { dir: typo });
    runs.reportAfterTypo = fs.readFileSync(results);
    const stranger = git(wt, "commit-tree", "HEAD^{tree}", "-m", "another ticket's history");
    fs.writeFileSync(path.join(files, "library-x.json"), JSON.stringify({ ...library, commit: stranger }));
    runs.otherLibrary = reverify(["--library", path.join(files, "library-x.json")]);
    runs.afterOther = snapshot(evidence);

    // A query changed in the draft only (evidence.json still has the old
    // one): refused before anything runs, so the new command never runs.
    const edited = copyEvidence("evidence-edited-query");
    runs.marker = path.join(tmp, "MARKER.txt");
    edit(path.join(edited, "draft.json"), (d) => {
      d.checklist[3].evidence[0].command = `echo ran > '${runs.marker.replace(/\\/g, "/")}'; echo Damaged item`;
    });
    runs.editedBefore = snapshot(edited);
    runs.editedQuery = reverify([], { dir: edited });
    runs.editedAfter = snapshot(edited);

    // A query that runs far too long (in evidence.json and the draft alike):
    // stopped after --query-timeout, with what it started, and FAIL.
    const slowDir = copyEvidence("evidence-slow-query");
    fs.writeFileSync(path.join(tmp, "slow.mjs"), SLOW);
    runs.slowPidFile = path.join(tmp, "slow.pid");
    const slowCommand = `node '${path.join(tmp, "slow.mjs").replace(/\\/g, "/")}' '${runs.slowPidFile.replace(/\\/g, "/")}'; echo Damaged item`;
    for (const f of ["draft.json", "evidence.json"])
      edit(path.join(slowDir, f), (d) => {
        d.checklist[3].evidence[0].command = slowCommand;
      });
    const slowStart = Date.now();
    runs.slow = reverify(["--query-timeout", "2"], { dir: slowDir });
    runs.slowMs = Date.now() - slowStart;
    await sleep(500);
    runs.slowData = JSON.parse(fs.readFileSync(path.join(slowDir, "evidence.json"), "utf8"));

    // E: the unit test fails at HEAD, so prove-tests can't run: the
    // tests-fail-before section from D is kept, and ready says it's old.
    sha.E = commit("change the limit test", { "test/limit.test.mjs": UNIT_TEST.replace("need a manager's approval\");", "need two managers\");") });
    await restartApp();
    runs.E = reverify();
    runs.dataE = read();

    // A second --app-url whose app (this test process) started before every
    // commit: refused before anything runs.
    const second = net.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => second.once("listening", r));
    try {
      runs.secondPort = second.address().port;
      runs.beforeSecond = snapshot(evidence);
      runs.secondStale = reverify(["--app-url", `http://127.0.0.1:${runs.secondPort}`]);
      runs.afterSecond = snapshot(evidence);
    } finally {
      second.close();
    }

    // The ticket's cases reach a shared local service (this test process,
    // started before every commit): refused without --service-url, rebuilt
    // with it.
    const service = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1");
    await new Promise((r) => service.once("listening", r));
    try {
      const serviceUrl = `http://127.0.0.1:${service.address().port}/`;
      runs.servicePort = service.address().port;
      runs.beforeService = snapshot(evidence);
      runs.serviceNotGiven = reverify([], { extraEnv: { SERVICE_URL: serviceUrl } });
      runs.afterServiceNotGiven = snapshot(evidence);
      runs.serviceGiven = reverify(["--service-url", serviceUrl], { extraEnv: { SERVICE_URL: serviceUrl } });
    } finally {
      service.close();
    }

    // The owner's override on a library failure that couldn't be compared,
    // in a copy of the evidence. The draft is its only source: a re-verify
    // keeps it while the draft has it (and lists it); the owner takes it back
    // by its removal from the draft; and a newer run that compared the case
    // refuses the draft's override, writing nothing.
    const ov = copyEvidence("evidence-override");
    const ovEvidence = path.join(ov, "evidence.json");
    const ovDraft = path.join(ov, "draft.json");
    runs.ovCase = { file: "acceptance/payments/list.spec.ts", test: "lists payments", branch: { passed: 0, runs: 3 }, base: null, fixTicket: null };
    edit(ovEvidence, (d) => {
      runs.ovWord = { note: "The payments list is another team's.", givenAt: d.library.commit, givenOn: "2026-11-30T14:05:09Z" };
      d.library = { ...d.library, baseCommit: null, total: d.library.total + 1, failed: d.library.failed + 1, brokeIt: [runs.ovCase] };
    });
    const ovEntry = { file: runs.ovCase.file, test: runs.ovCase.test, ...runs.ovWord };
    edit(ovDraft, (d) => (d.overrides = [ovEntry]));
    runs.ovKept = reverify([], { dir: ov });
    runs.ovKeptData = JSON.parse(fs.readFileSync(ovEvidence, "utf8"));
    edit(ovDraft, (d) => delete d.overrides);
    runs.ovTakenBack = reverify([], { dir: ov });
    runs.ovTakenBackData = JSON.parse(fs.readFileSync(ovEvidence, "utf8"));
    edit(ovDraft, (d) => (d.overrides = [ovEntry]));
    sha.ov = git(wt, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(files, "library-compared.json"),
      JSON.stringify({ ...library, commit: sha.ov, baseCommit: sha.A, ranAt: new Date().toISOString(), total: 4, failed: 1, brokeIt: [{ ...runs.ovCase, base: { passed: 3, runs: 3 } }] }),
    );
    runs.ovBeforeCompared = snapshot(ov);
    runs.ovCompared = reverify(["--library", path.join(files, "library-compared.json")], { dir: ov });
    runs.ovAfterCompared = snapshot(ov);
  });
  after(async () => {
    try {
      await Promise.all(started.map(stopChild));
      // The slow query's process, should it have outlived its timeout.
      const slowPid = runs.slowPidFile && fs.existsSync(runs.slowPidFile) ? Number(fs.readFileSync(runs.slowPidFile, "utf8")) : 0;
      if (slowPid && alive(slowPid)) process.kill(slowPid);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    for (const a of apps) assert.equal(await listening(a.port), false, `port ${a.port} is still in use`);
    assert.ok(fs.existsSync(path.join(pw.nodeModules, "@playwright", "test", "package.json")), "the shared Playwright install was damaged");
  });

  test("the owner's override: kept by a re-verify while the draft has it, listed in the summary, so the case doesn't hold the PR back", () => {
    assert.equal(runs.ovKept.status, 0, runs.ovKept.stdout + runs.ovKept.stderr);
    assert.deepEqual(runs.ovKeptData.library.brokeIt, [{ ...runs.ovCase, override: runs.ovWord }]);
    assert.ok(!prReadiness(runs.ovKeptData, runs.ovKeptData.commit).some((m) => m.includes("lists payments")));
    assert.match(
      runs.ovKept.stdout,
      /The owner's overrides on saved checks that couldn't be compared \(1\):\n {2}- "lists payments" \(acceptance\/payments\/list\.spec\.ts\): not this ticket, given at \w{7} for the run at \w{7}: "The payments list is another team's\."\n/,
    );
  });
  test("the owner's override: taken back by removing it from the draft; the re-verify says so, and the case holds the PR back again", () => {
    assert.equal(runs.ovTakenBack.status, 0, runs.ovTakenBack.stdout + runs.ovTakenBack.stderr);
    assert.deepEqual(runs.ovTakenBackData.library.brokeIt, [runs.ovCase]);
    assert.match(runs.ovTakenBack.stderr, /Note: the owner's override for "lists payments" \(acceptance\/payments\/list\.spec\.ts\), given at \w{7}, in the evidence\.json already there, isn't applied now: the draft's overrides don't have it/);
    assert.match(runs.ovTakenBack.stdout, /The owner's overrides on saved checks that couldn't be compared \(0\)\n/);
    assert.match(runs.ovTakenBack.stdout, /- "lists payments" \(acceptance\/payments\/list\.spec\.ts\) fails on this branch and couldn't be compared with main/);
  });
  test("the owner's override: a newer run that compared the case refuses it, writing nothing", () => {
    assert.equal(runs.ovCompared.status, 1, runs.ovCompared.stdout + runs.ovCompared.stderr);
    assert.match(runs.ovCompared.stderr, /the draft's override for "lists payments" .* so this ticket broke it\. The owner can't override that/);
    assert.deepEqual(runs.ovAfterCompared, runs.ovBeforeCompared);
  });
  test("B (a harmless commit): it rebuilt a valid evidence file at B", () => {
    assert.equal(runs.B.status, 0, runs.B.stdout + runs.B.stderr);
    assert.deepEqual(validateEvidence(runs.dataB), []);
    assert.equal(runs.dataB.commit, sha.B);
  });
  test("B: every item that can be re-run moved to B", () => {
    for (const id of ["AC1", "AC2", "AC3", "AC4"]) {
      const i = item(runs.dataB, id);
      assert.deepEqual([id, i.status, i.checkedAt], [id, "PASS", sha.B]);
    }
    assert.match(runs.B.stdout, /Checked again at \w{7} and passed \(4\): AC1, AC2, AC3, AC4/);
  });
  test("B: the item checked by hand keeps A and its entries, and is listed as needing the verifier", () => {
    assert.deepEqual(item(runs.dataB, "AC5"), item(runs.A, "AC5"));
    assert.match(runs.B.stdout, new RegExp(`Needs the verifier \\(1\\):\\n {2}- AC5 \\(.*\\): it was checked by hand .*; still as checked at ${sha.A.slice(0, 7)}\\n`));
  });
  test("B: ready lists exactly that item, from the command and in the summary", () => {
    assert.equal(runs.readyB.status, 1);
    const lines = runs.readyB.stdout.split("\n").filter((l) => l.startsWith("  - "));
    assert.equal(lines.length, 1, runs.readyB.stdout);
    assert.match(lines[0], /AC5 .* was last checked at commit/);
    assert.deepEqual(prReadiness(runs.dataB, sha.B).length, 1);
    assert.match(runs.B.stdout, /Not ready for a PR at \w{7}:\n {2}- AC5/);
  });
  test("B: the reason, the owner's confirmation, the PR, the decisions and the entries' takenAt carried over", () => {
    const d = runs.dataB;
    assert.equal(d.changedCases.flagged[0].reason, "AC 1 renames the heading.");
    assert.equal(d.changedCases.commit, sha.B);
    assert.deepEqual(item(d, "AC6"), item(runs.A, "AC6"));
    assert.match(runs.B.stdout, /Needs the owner \(1\):\n {2}- AC6 .*confirmed at \w{7}; ask again only if a change since touched it/);
    assert.equal(d.pr, 7);
    assert.deepEqual(d.decisions, runs.A.decisions);
    assert.equal(d.decisions.length, 1);
    assert.equal(item(d, "AC1").evidence.find((e) => e.type === "screenshot").takenAt, sha.A);
    assert.equal(item(d, "AC2").evidence.find((e) => e.type === "request").takenAt, sha.A);
  });
  test("B: the tests-fail-before check ran again at B; the library was kept, and stderr says how old it is", () => {
    assert.equal(runs.dataB.testsFailBefore.commit, sha.B);
    assert.deepEqual(runs.dataB.testsFailBefore.tests.map((t) => [t.name, t.bucket]), [["asks for a manager's approval over 1000", "failed-on-base"]]);
    assert.deepEqual(runs.dataB.library, runs.A.library);
    assert.match(runs.B.stderr, /Library: kept from the evidence; it ran at \w{7}, 1 commit before HEAD\./);
  });
  test("B: the acceptance entries are the new run's, pinned to B by the helper", () => {
    const acc = item(runs.dataB, "AC1").evidence.find((e) => e.type === "acceptance");
    assert.equal(acc.status, "passed");
    assert.deepEqual([runs.resultsB.commit, runs.resultsB.dirty], [sha.B, false]);
  });

  test("B, with NODE_OPTIONS=--import=tsx: a case that runs a named function in the page still passes, and so do the unit tests", { skip: hasTsx ? false : "needs tsx beside @playwright/test" }, () => {
    assert.equal(runs.tsx.status, 0, runs.tsx.stdout + runs.tsx.stderr);
    const status = (id) => [item(runs.tsxData, id).status, item(runs.tsxData, id).note];
    assert.deepEqual([status("AC1"), status("AC3")], [["PASS", undefined], ["PASS", undefined]]);
  });

  test("C (breaks the web check): AC1 is FAIL at C, saying what failed and that it passed at B", () => {
    assert.equal(runs.C.status, 0, runs.C.stdout + runs.C.stderr);
    const ac1 = item(runs.dataC, "AC1");
    assert.deepEqual([ac1.status, ac1.checkedAt], ["FAIL", sha.C]);
    assert.match(ac1.note, new RegExp(`^Re-checked at ${sha.C.slice(0, 7)}: the step "AC 1: the list is headed Refunds issued" .* failed: .*It passed when last checked, at ${sha.B.slice(0, 7)}\\.$`));
    assert.match(runs.C.stdout, /Failed at \w{7} \(1\):\n {2}- AC1/);
  });
  test("C: the rest moved to C; the hand-checked item still at A", () => {
    for (const id of ["AC2", "AC3", "AC4"]) assert.deepEqual([id, item(runs.dataC, id).status, item(runs.dataC, id).checkedAt], [id, "PASS", sha.C]);
    assert.equal(item(runs.dataC, "AC5").checkedAt, sha.A);
  });
  test("C: ready says AC1 fails", () => {
    const missing = prReadiness(runs.dataC, sha.C);
    assert.ok(missing.some((m) => /^AC1 .* fails$/.test(m)), missing.join("\n"));
    assert.match(runs.C.stdout, /- AC1 \(.*\) fails/);
  });

  test("D: a query whose output no longer meets its expect is FAIL, with the new output; the fixed check passes again", () => {
    assert.equal(runs.D.status, 0, runs.D.stdout + runs.D.stderr);
    const ac4 = item(runs.dataD, "AC4");
    assert.deepEqual([ac4.status, ac4.checkedAt], ["FAIL", sha.D]);
    assert.equal(ac4.evidence[0].output, "Wrong size");
    assert.match(ac4.note, /the query `node db\/query\.mjs last-reason` printed "Wrong size", which doesn't meet its expect \(equals "Damaged item"\)\. It passed when last checked/);
    assert.deepEqual([item(runs.dataD, "AC1").status, item(runs.dataD, "AC1").checkedAt], ["PASS", sha.D]);
  });
  test("D: a newer library given with --library replaces the kept one", () => {
    assert.equal(runs.dataD.library.commit, sha.D);
    assert.match(runs.D.stderr, /Library: from .*library-d\.json; it ran at \w{7}, which is HEAD\./);
  });

  test("nothing at --app-url: refused, nothing run, nothing written", () => {
    assert.equal(runs.deadApp.status, 1, runs.deadApp.stderr);
    assert.match(runs.deadApp.stderr, /Not re-verified, nothing written: nothing is listening on port 9 \(http:\/\/127\.0\.0\.1:9\)/);
    assert.equal(runs.deadApp.stdout, "");
    assert.deepEqual(runs.afterDead, runs.before);
    assert.ok(runs.reportAfterDead.equals(runs.reportBefore), "the acceptance cases ran");
  });
  test("a dirty worktree: refused, nothing written", () => {
    assert.equal(runs.dirty.status, 1, runs.dirty.stderr);
    assert.match(runs.dirty.stderr, /has uncommitted changes[\s\S]*stray\.txt/);
    assert.doesNotMatch(runs.dirty.stderr, /Running the ticket's acceptance cases/);
    assert.deepEqual(runs.afterDirty, runs.before);
    assert.ok(runs.reportAfterDirty.equals(runs.reportBefore), "the acceptance cases ran");
  });
  test("none of the ticket's acceptance cases ran at all: refused, not written as FAILs", () => {
    assert.equal(runs.untagged.status, 1, runs.untagged.stdout + runs.untagged.stderr);
    assert.match(runs.untagged.stderr, /none of the ticket's acceptance cases ran/);
    assert.deepEqual(runs.untaggedAfter, runs.untaggedBefore);
  });
  test("no draft: refused, nothing written", () => {
    assert.equal(runs.noDraft.status, 1, runs.noDraft.stderr);
    assert.match(runs.noDraft.stderr, /can't read the verifier's draft .*draft\.json/);
    assert.deepEqual(runs.noDraftAfter, runs.noDraftBefore);
  });
  test("a draft the build would refuse: refused before anything runs, listing the problem", () => {
    assert.equal(runs.typo.status, 1, runs.typo.stderr);
    assert.match(runs.typo.stderr, /can't be built from \(1 problem\):\n {2}- draft relaseNotes: isn't a key of the draft format/);
    assert.doesNotMatch(runs.typo.stderr, /Running the ticket's acceptance cases/);
    assert.ok(runs.reportAfterTypo.equals(runs.reportBeforeTypo), "the acceptance cases ran");
  });
  test("an invalid evidence file: refused", () => {
    assert.equal(runs.invalid.status, 1, runs.invalid.stderr);
    assert.match(runs.invalid.stderr, /isn't a valid evidence file/);
  });
  test("a library from outside this branch's history: refused by the build's own rule, nothing written", () => {
    assert.equal(runs.otherLibrary.status, 1, runs.otherLibrary.stderr);
    // Only the build says to build without that run first.
    assert.match(runs.otherLibrary.stderr, /isn't in this branch's history \(another ticket's library\?\): the whole library has to run again \(orchestrator-kit-reverify --whole-library\)$/m);
    assert.deepEqual(runs.afterOther, runs.before);
  });
  test("B: the screenshots copied in with `from` weren't copied again: same bytes, still taken at A", () => {
    assert.ok(runs.shotsB[0].equals(runs.shotsA[0]), "ac1.png changed");
    assert.ok(runs.shotsB[1].equals(runs.shotsA[1]), "ac5.png changed");
    for (const id of ["AC1", "AC5"]) assert.equal(item(runs.dataB, id).evidence.find((e) => e.type === "screenshot").takenAt, sha.A, id);
  });
  test("C, with the app still running the code from before C (and another process started since): refused before anything runs, naming the app's process", () => {
    assert.equal(runs.staleApp.status, 1, runs.staleApp.stdout + runs.staleApp.stderr);
    assert.match(
      runs.staleApp.stderr,
      new RegExp(`Not re-verified, nothing written: the app at http://127\\.0\\.0\\.1:\\d+ \\(node(\\.exe)?, pid ${runs.stalePid}\\) was started before HEAD's log was last written \\(a commit, or git housekeeping such as gc\\); restart it from the worktree, then re-verify`),
    );
    assert.deepEqual(runs.afterStale, runs.beforeStale);
    assert.ok(runs.reportAfterStale.equals(runs.reportBeforeStale), "the acceptance cases ran");
  });
  test("a second --app-url whose app started before the latest commit: refused before anything runs, naming it", () => {
    assert.equal(runs.secondStale.status, 1, runs.secondStale.stdout + runs.secondStale.stderr);
    assert.match(
      runs.secondStale.stderr,
      new RegExp(`Not re-verified, nothing written: the app at http://127\\.0\\.0\\.1:${runs.secondPort} \\(node(\\.exe)?, pid ${process.pid}\\) was started before HEAD's log was last written`),
    );
    assert.deepEqual(runs.afterSecond, runs.beforeSecond);
  });
  test("an app URL that isn't this machine's: refused", () => {
    assert.equal(runs.notLocal.status, 1, runs.notLocal.stderr);
    assert.match(runs.notLocal.stderr, /--app-url must be the ticket's app on this machine \(localhost, 127\.0\.0\.1 or \[::1\]\), not app\.test/);
  });
  test("C: the screenshot the failing test no longer takes doesn't stop it (the file already there stands)", () => {
    assert.equal(runs.C.status, 0, runs.C.stderr);
    assert.equal(item(runs.dataC, "AC1").evidence.find((e) => e.type === "screenshot").takenAt, sha.A);
  });
  test("a query changed in the draft only: refused as drift, and the new command never ran", () => {
    assert.equal(runs.editedQuery.status, 1, runs.editedQuery.stderr);
    assert.match(runs.editedQuery.stderr, /AC4's evidence entries .* differ between the draft and evidence\.json/);
    assert.equal(fs.existsSync(runs.marker), false, "the draft's command ran");
    assert.deepEqual(runs.editedAfter, runs.editedBefore);
  });
  test("a query that runs too long: stopped at --query-timeout with what it started, and its item FAIL", () => {
    assert.equal(runs.slow.status, 0, runs.slow.stdout + runs.slow.stderr);
    const ac4 = item(runs.slowData, "AC4");
    assert.equal(ac4.status, "FAIL");
    assert.match(ac4.note, /took longer than 2 seconds, so it was stopped/);
    const pid = Number(fs.readFileSync(runs.slowPidFile, "utf8"));
    assert.ok(pid > 0);
    assert.equal(alive(pid), false, `the query's node process ${pid} is still running`);
  });
  test("E (the unit test fails at HEAD): its item is FAIL, the tests-fail-before section from D is kept, and ready says it's old", () => {
    assert.equal(runs.E.status, 0, runs.E.stdout + runs.E.stderr);
    const ac3 = item(runs.dataE, "AC3");
    assert.deepEqual([ac3.status, ac3.checkedAt], ["FAIL", sha.E]);
    assert.match(ac3.note, /the test "asks for a manager's approval over 1000" \(test\/limit\.test\.mjs\) failed/);
    assert.equal(runs.dataE.testsFailBefore.commit, sha.D);
    assert.match(runs.E.stderr, new RegExp(`The tests-fail-before check didn't run at ${sha.E.slice(0, 7)}, so the evidence keeps the one from ${sha.D.slice(0, 7)}`));
    assert.ok(prReadiness(runs.dataE, sha.E).some((m) => m.startsWith(`the new tests were run without the change as they were at commit ${sha.D.slice(0, 7)}`)));
  });
  test("the ticket's cases reached a shared service not given with --service-url: refused, nothing written", () => {
    assert.equal(runs.serviceNotGiven.status, 1, runs.serviceNotGiven.stdout + runs.serviceNotGiven.stderr);
    assert.match(runs.serviceNotGiven.stderr, new RegExp(`port ${runs.servicePort} isn't any --app-url's or --service-url's`));
    assert.deepEqual(runs.afterServiceNotGiven, runs.beforeService);
  });
  test("...and given with --service-url, it rebuilds", () => assert.equal(runs.serviceGiven.status, 0, runs.serviceGiven.stdout + runs.serviceGiven.stderr));
  test("the worktree is left clean", () => assert.equal(git(wt, "status", "--porcelain"), ""));
});
