// node --test tests/
// The limit on running acceptance cases (templates/acceptance/_kit/ac.ts,
// "The queue"), shared by every run on the computer.
//
// Most tests here run the helper's own queue in plain Node processes, each
// standing for a Playwright worker, with a stand-in for @playwright/test: no
// browser. The last ones run Playwright itself, and are skipped without it
// (see acceptance-helper.test.mjs). Each test has its own queue folder.
//
// ORCH_KIT_QUEUE_ROUNDS=50 repeats the stress test that many times.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { findPlaywright, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-queue-");
const children = new Set();
after(async () => {
  for (const c of children) c.kill();
  await Promise.all([...children].map((c) => c.closed));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});
// A case that never gets its place fails its test instead of holding up the
// suite. Generous: the computer may be busy.
const LIMIT = { timeout: 240000 * Number(process.env.ORCH_KIT_QUEUE_ROUNDS ?? 1) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { NODE_TEST_CONTEXT, ...cleanEnv } = process.env;

let n = 0;
// A computer with a queue of its own: { config, folder }.
function newComputer(limit) {
  const config = path.join(tmp, `config-${++n}`);
  const folder = path.join(config, "orchestrator-kit", "acceptance");
  fs.mkdirSync(folder, { recursive: true });
  const computer = { config, folder };
  if (limit) setLimit(computer, limit);
  return computer;
}
const setLimit = ({ config }, to) => assert.equal(runScript("test-limit.mjs", [String(to)], tmp, { CLAUDE_CONFIG_DIR: config }).status, 0);

// The most cases running at one moment, from [start, end] pairs.
function mostAtOnce(ran) {
  let now = 0;
  let most = 0;
  const edges = ran.flatMap(([start, end]) => [[BigInt(start), 1], [BigInt(end), -1]]);
  for (const [, d] of edges.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))) most = Math.max(most, (now += d));
  return most;
}

const strips = spawnSync(process.execPath, ["-e", "process.exit(process.features.typescript ? 0 : 1)"]).status === 0;

describe("the queue, in plain Node processes", { skip: !strips && "this Node can't run TypeScript" }, () => {
  const proj = path.join(tmp, "plain");
  const stub = path.join(proj, "node_modules", "@playwright", "test");
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(proj, "package.json"), '{ "type": "module" }');
  fs.writeFileSync(path.join(stub, "package.json"), '{ "name": "@playwright/test", "type": "module", "exports": "./index.js" }');
  fs.writeFileSync(path.join(stub, "index.js"), "export const test = { extend: () => ({}) }; export const expect = {};");
  fs.copyFileSync(path.join(plugin, "templates", "acceptance", "_kit", "ac.ts"), path.join(proj, "ac.ts"));
  // Runs WORKER_CASES cases one after the other, and says when each started
  // and ended, on the clock all of a computer's processes share. A case ends
  // after up to WORKER_MS, or when the file WORKER_UNTIL is there. WORKER_HOLD
  // (delete or create) stops it the first time it is about to do that to a
  // file of the queue, until the file WORKER_GO is there.
  fs.writeFileSync(
    path.join(proj, "worker.mjs"),
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { WORKER_CASES = "1", WORKER_MS, WORKER_UNTIL, WORKER_HOLD, WORKER_GO } = process.env;
const name = { delete: "unlinkSync", create: "writeFileSync" }[WORKER_HOLD];
if (name) {
  const real = fs[name];
  fs[name] = (...args) => {
    fs[name] = real;
    syncBuiltinESMExports();
    fs.writeSync(1, "held\\n");
    while (!fs.existsSync(WORKER_GO)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    return real(...args);
  };
  syncBuiltinESMExports();
}
const { takePlace } = await import("./ac.ts");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < Number(WORKER_CASES); i++) {
  const giveBack = await takePlace();
  const start = process.hrtime.bigint();
  fs.writeSync(1, "running\\n");
  if (WORKER_UNTIL) while (!fs.existsSync(WORKER_UNTIL)) await sleep(20);
  else await sleep(Math.random() * Number(WORKER_MS));
  const end = process.hrtime.bigint();
  await giveBack();
  fs.writeSync(1, "ran " + start + " " + end + "\\n");
}
`,
  );
  // Starts one: { child, said(word): resolves once it says it, ran: [start, end][], closed }.
  function worker({ config }, env) {
    const child = spawn(process.execPath, ["--no-warnings", "worker.mjs"], { cwd: proj, env: { ...cleanEnv, CLAUDE_CONFIG_DIR: config, ...env }, windowsHide: true });
    children.add(child);
    let out = "";
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    child.stdout.on("data", (c) => (out += c));
    child.closed = new Promise((r) => child.once("close", () => (children.delete(child), r())));
    const w = {
      child,
      has: (word) => out.split("\n").includes(word),
      said: async (word) => {
        while (!w.has(word)) {
          if (!children.has(child)) assert.fail(`the worker ended without saying "${word}": ${out}${err}`);
          await sleep(20);
        }
      },
      ran: () => [...out.matchAll(/^ran (\d+) (\d+)$/gm)].map((m) => [m[1], m[2]]),
      ended: async () => {
        await child.closed;
        assert.equal(child.exitCode, 0, `the worker was stopped or failed: ${err}`);
        return w.ran();
      },
    };
    return w;
  }
  const flag = () => path.join(tmp, `flag-${++n}`);
  const raise = (f) => fs.writeFileSync(f, "");
  // The id of a process that has ended.
  const gonePid = () => spawnSync(process.execPath, ["-e", ""]).pid;
  // What a killed case leaves behind.
  const leftBehind = ({ folder }, number, pid) => {
    const file = path.join(folder, `${number}-${pid}-abc123`);
    fs.writeFileSync(file, "");
    return file;
  };

  // Cases this short don't always overlap, so a round may stay under the limit.
  // "two runs together share the limit", below, checks that it is reached.
  test("many short cases in several processes, after a killed run: never more at once than the limit, and no files left behind", LIMIT, async (t) => {
    const rounds = Number(process.env.ORCH_KIT_QUEUE_ROUNDS ?? 1);
    let highest = 0;
    let reached = 0;
    for (let round = 0; round < rounds; round++) {
      const limit = [2, 1, 3][round % 3];
      const pc = newComputer(limit);
      const gone = gonePid();
      for (let i = 1; i <= 6; i++) leftBehind(pc, i, gone);
      const workers = Array.from({ length: 6 }, () => worker(pc, { WORKER_CASES: "8", WORKER_MS: "30" }));
      const ran = (await Promise.all(workers.map((w) => w.ended()))).flat();
      assert.equal(ran.length, 48);
      const most = mostAtOnce(ran);
      assert.ok(most <= limit, `round ${round + 1}: ${most} ran at once, the limit is ${limit}`);
      highest = Math.max(highest, most - limit);
      if (most === limit) reached++;
      assert.deepEqual(fs.readdirSync(pc.folder), ["limit"], "files left behind");
    }
    t.diagnostic(`${rounds} rounds of 48 cases; the limit was reached in ${reached}; the most over it: ${highest}`);
  });

  // The order that broke the first design, where files had plain numbers as
  // names: one case is slow to delete the file of a killed run, and by then
  // the number is a live case's. The other is slow to make its own file, with
  // a lower number than the live case's: it must see that and start again.
  test("a case that is slow to clear up after a killed run doesn't take away a live case's place", LIMIT, async () => {
    const pc = newComputer(1);
    leftBehind(pc, 1, gonePid());
    const [go, end] = [flag(), flag()];
    const slowToDelete = worker(pc, { WORKER_HOLD: "delete", WORKER_GO: go, WORKER_MS: "50" });
    await slowToDelete.said("held");
    const slowToCreate = worker(pc, { WORKER_HOLD: "create", WORKER_GO: go, WORKER_MS: "50" });
    await slowToCreate.said("held");
    // Held by this test's own process while the live case takes its number.
    const filler = leftBehind(pc, 5, process.pid);
    const live = worker(pc, { WORKER_UNTIL: end });
    while (!fs.readdirSync(pc.folder).some((f) => f.startsWith("6-"))) await sleep(20);
    fs.rmSync(filler);
    await live.said("running");
    raise(go);
    await sleep(2000);
    assert.ok(!slowToDelete.has("running") && !slowToCreate.has("running"), "a second case runs, the limit is 1");
    raise(end);
    const ran = (await Promise.all([slowToDelete, slowToCreate, live].map((w) => w.ended()))).flat();
    assert.equal(ran.length, 3);
    assert.equal(mostAtOnce(ran), 1);
  });

  test("when one worker is killed, the next case gets its place, and nobody else's", LIMIT, async () => {
    const pc = newComputer(2);
    const end = flag();
    const [killed, live] = [worker(pc, { WORKER_UNTIL: end }), worker(pc, { WORKER_UNTIL: end })];
    await Promise.all([killed.said("running"), live.said("running")]);
    const next = worker(pc, { WORKER_UNTIL: end });
    const last = worker(pc, { WORKER_MS: "50" });
    await sleep(1500);
    assert.ok(!next.has("running") && !last.has("running"));
    killed.child.kill("SIGKILL");
    while (!next.has("running") && !last.has("running")) await sleep(20);
    raise(end);
    const ran = (await Promise.all([live, next, last].map((w) => w.ended()))).flat();
    assert.equal(ran.length, 3);
    assert.ok(mostAtOnce(ran) <= 2);
  });

  test("the limit can change while cases wait: a higher one lets them in at once", LIMIT, async () => {
    const pc = newComputer(1);
    const end = flag();
    const first = worker(pc, { WORKER_UNTIL: end });
    await first.said("running");
    const second = worker(pc, { WORKER_UNTIL: end });
    await sleep(1000);
    assert.ok(!second.has("running"));
    setLimit(pc, 2);
    await second.said("running");
    raise(end);
    assert.equal(mostAtOnce((await Promise.all([first.ended(), second.ended()])).flat()), 2);
  });

  // Files of a killed run whose process ids now belong to other processes:
  // this test's own process and its parent. Both started long after the
  // files' times. The check comes after 30 seconds, and after 60 for the
  // one with more such files ahead of it than the limit. The third computer
  // has a live case instead, which must keep its place through the check.
  test("process ids used again by other processes don't keep places, and a live case keeps its own", LIMIT, async () => {
    const [one, two, busy] = [newComputer(1), newComputer(1), newComputer(1)];
    const longAgo = Date.now() / 1000 - 3600 * 24 * 365;
    const old = [leftBehind(one, 1, process.pid), leftBehind(two, 1, process.pid), leftBehind(two, 2, process.ppid)];
    for (const f of old) fs.utimesSync(f, longAgo, longAgo);
    const end = flag();
    const live = worker(busy, { WORKER_UNTIL: end });
    await live.said("running");
    const began = Date.now();
    const next = [one, two].map((pc) => worker(pc, { WORKER_MS: "1" }));
    const waits = worker(busy, { WORKER_MS: "1" });
    await Promise.all(next.map((w) => w.ended()));
    assert.ok(Date.now() - began >= 30000, "asked sooner than it should");
    assert.ok(!waits.has("running"), "the live case lost its place");
    raise(end);
    assert.equal(mostAtOnce([...(await live.ended()), ...(await waits.ended())]), 1);
  });
});

const pw = findPlaywright();
describe("the queue, run with Playwright", { skip: pw.skip ?? false }, () => {
  const proj = path.join(tmp, "proj");
  fs.mkdirSync(path.join(proj, "acceptance", "kit"), { recursive: true });
  fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "queue-check", private: true }));
  fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(proj, "acceptance"), { recursive: true });
  if (!pw.skip) fs.symlinkSync(pw.nodeModules, path.join(proj, "node_modules"), "junction");
  // Each notes its worker's process, start and end in RAN_FILE.
  fs.writeFileSync(
    path.join(proj, "acceptance", "kit", "queue.spec.ts"),
    `import * as fs from "node:fs";
import { test, expect } from "../_kit/ac";
const note = (text: string) => fs.appendFileSync(process.env.RAN_FILE!, text + "\\n");
test.describe.configure({ mode: "parallel" });
for (let i = 1; i <= 6; i++)
  test("short " + i, { tag: "@SHORT" }, async () => {
    const start = process.hrtime.bigint();
    await new Promise((r) => setTimeout(r, 700));
    note("ran " + start + " " + process.hrtime.bigint());
  });
for (let i = 1; i <= 2; i++)
  test("long " + i, { tag: "@LONG" }, async () => {
    test.setTimeout(600000);
    note("began " + process.pid);
    await new Promise((r) => setTimeout(r, 600000));
  });
test("with a page", { tag: "@PAGE" }, async ({ page }) => {
  await page.setContent("<h1>Hello</h1>");
  await expect(page.getByRole("heading")).toHaveText("Hello");
});
`,
  );
  // One run: { child, out(), done: { code, out }, ran(): [start, end][], began(): pids, results(title) }.
  function playwright({ config }, args) {
    const id = ++n;
    const file = path.join(tmp, `ran-${id}`);
    const output = path.join(tmp, `output-${id}`);
    fs.writeFileSync(file, "");
    const child = spawn(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts", "--reporter", "list", "--output", output, ...args], {
      cwd: proj,
      env: { ...cleanEnv, CLAUDE_CONFIG_DIR: config, ACCEPTANCE_BASE_URL: "http://127.0.0.1:9", ACCEPTANCE_BANNER_MS: "0", CI: "1", RAN_FILE: file },
      windowsHide: true,
    });
    children.add(child);
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.closed = new Promise((r) => child.once("close", () => (children.delete(child), r())));
    const lines = (re) => [...fs.readFileSync(file, "utf8").matchAll(re)];
    return {
      child,
      out: () => out,
      done: new Promise((r) => child.once("close", (code) => r({ code, out }))),
      ran: () => lines(/^ran (\d+) (\d+)$/gm).map((m) => [m[1], m[2]]),
      began: () => lines(/^began (\d+)$/gm).map((m) => Number(m[1])),
      result: () => {
        const f = fs.readdirSync(output, { recursive: true }).find((x) => String(x).endsWith("acceptance-results.json"));
        return JSON.parse(fs.readFileSync(path.join(output, f), "utf8"));
      },
    };
  }

  test("two runs together share the limit: both have a case running at the same moment, up to the limit and never over it", LIMIT, async () => {
    const pc = newComputer(3);
    const runs = [1, 2].map(() => playwright(pc, ["--grep", "@SHORT", "--workers", "3"]));
    for (const r of await Promise.all(runs.map((x) => x.done))) assert.equal(r.code, 0, r.out);
    const [a, b] = runs.map((r) => r.ran());
    assert.deepEqual([a.length, b.length], [6, 6]);
    assert.equal(mostAtOnce([...a, ...b]), 3);
    const together = a.some(([s, e]) => b.some(([s2, e2]) => BigInt(s) < BigInt(e2) && BigInt(s2) < BigInt(e)));
    assert.ok(together, "one run waited for the other to finish");
  });

  test("a case that waits longer than its timeout passes, and its start and its video come after the wait", LIMIT, async () => {
    const pc = newComputer(1);
    // This test's own process holds the only place.
    const place = path.join(pc.folder, `1-${process.pid}-abc123`);
    fs.writeFileSync(place, "");
    const run = playwright(pc, ["--grep", "@PAGE", "--timeout", "5000"]);
    while (fs.readdirSync(pc.folder).length < 3) {
      if (!children.has(run.child)) assert.fail((await run.done).out);
      await sleep(50);
    }
    await sleep(8000);
    const freed = Date.now();
    fs.rmSync(place);
    const r = await run.done;
    assert.equal(r.code, 0, r.out);
    const result = run.result();
    assert.equal(result.status, "passed");
    assert.ok(Date.parse(result.startedAt) >= freed, `${result.startedAt} is before ${new Date(freed).toISOString()}`);
    assert.ok(Date.parse(result.videoStartedAt) >= freed);
  });

  test("a run whose cases have waited 30 seconds says so once, with the limit and what changes it", LIMIT, async () => {
    const pc = newComputer(1);
    // This test's own process holds the only place.
    const place = path.join(pc.folder, `1-${process.pid}-abc123`);
    fs.writeFileSync(place, "");
    const run = playwright(pc, ["--grep", "@SHORT", "--workers", "2"]);
    const began = Date.now();
    while (!run.out().includes("Waiting for other acceptance cases")) {
      if (!children.has(run.child)) assert.fail((await run.done).out);
      await sleep(50);
    }
    assert.ok(Date.now() - began >= 30000, "said sooner than it should");
    await sleep(3000); // the other worker's case has waited 30 seconds too
    fs.rmSync(place);
    const r = await run.done;
    assert.equal(r.code, 0, r.out);
    const said = r.out.split(/\r?\n/).filter((l) => l.includes("Waiting for other acceptance cases"));
    assert.deepEqual(said, ["Waiting for other acceptance cases: 1 running on this computer, and the limit is 1. orchestrator-kit-test-limit changes it."]);
  });

  test("a run killed halfway gives its places to the next run", LIMIT, async () => {
    const pc = newComputer(2);
    const killed = playwright(pc, ["--grep", "@LONG", "--workers", "2"]);
    while (killed.began().length < 2) {
      if (!children.has(killed.child)) assert.fail((await killed.done).out);
      await sleep(50);
    }
    killed.child.kill("SIGKILL");
    for (const pid of killed.began())
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    const next = playwright(pc, ["--grep", "@SHORT", "--workers", "3"]);
    const r = await next.done;
    assert.equal(r.code, 0, r.out);
    assert.equal(mostAtOnce(next.ran()), 2);
    assert.deepEqual(fs.readdirSync(pc.folder), ["limit"]);
  });

  test("when the queue folder can't be used, the cases run anyway, and the run says so once", LIMIT, async () => {
    const config = path.join(tmp, "not-a-folder");
    fs.writeFileSync(config, "");
    const run = playwright({ config }, ["--grep", "@SHORT", "--workers", "2"]);
    const r = await run.done;
    assert.equal(r.code, 0, r.out);
    assert.equal(run.ran().length, 6);
    assert.equal(r.out.split("The limit on running acceptance cases isn't kept in this run").length - 1, 1, r.out);
  });
});
