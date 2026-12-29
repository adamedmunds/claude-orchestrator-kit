// node --test tests/
// The acceptance library's helper (templates/acceptance/_kit/ac.ts), run for
// real with Playwright against a tiny page: a passing step, a failing step
// and a step whose expect.soft fails, each checked in acceptance-results.json.
//
// This repo doesn't install Playwright. The test uses @playwright/test when
// it resolves from the repo, or from the folder named by
// ORCH_KIT_PLAYWRIGHT_DIR (one with node_modules/@playwright/test and its
// Chromium installed, e.g. a scratch folder after `npm i -D @playwright/test`
// and `npx playwright install chromium`); otherwise it's skipped, saying so.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { listenersOn } from "../plugins/orchestrator-kit/scripts/app-check.mjs";
import { commitAll, findPlaywright, git, plugin, tempDir } from "./setup-helpers.mjs";

const pw = findPlaywright();

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Helper check</title></head>
<body style="margin:0;font:16px system-ui">
<h1>Helper check</h1>
<p id="status" role="status"></p>
<button style="position:fixed;bottom:4px;left:4px" onclick="document.getElementById('status').textContent='Bottom clicked'">Bottom</button>
</body></html>`;

const SPEC = `import { test, expect, ac } from "../_kit/ac";

test("passing", { tag: "@KIT-1" }, async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 1: a button under the banner still clicks", async () => {
    await expect(page.locator("orchestrator-kit-ac-banner")).toHaveCount(1);
    await expect(page.getByText("AC 1: a button under")).toHaveCount(0);
    await expect(page.locator("div")).toHaveCount(0);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    expect(height).toBeLessThanOrEqual(720);
    await page.getByRole("button", { name: "Bottom" }).click({ timeout: 3000 });
    await expect(page.getByRole("status")).toHaveText("Bottom clicked");
  });
  await expect(page.locator("orchestrator-kit-ac-banner")).toHaveCount(0);
});

test("failing", async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 2: fails", async () => {
    await expect(page.getByRole("status")).toHaveText("never shown", { timeout: 300 });
  });
});

test("soft", async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 3: soft check", async () => {
    expect.soft(1).toBe(2);
  });
  await ac(page, "AC 4: after the soft failure", async () => {
    await expect(page.getByRole("heading", { name: "Helper check" })).toBeVisible();
  });
});

test("request only", async ({ request }) => {
  expect((await request.get("/")).ok()).toBe(true);
});

test("other origin", async ({ page }) => {
  await page.goto(process.env.OTHER_URL);
});

test("request redirected", async ({ request }) => {
  await request.get("/to-other");
});

test("nothing asked", async () => {});

test("listeners", async () => {
  fs.writeFileSync(process.env.LISTENERS_OUT, JSON.stringify(listenersOn(Number(process.env.LISTENERS_PORT))));
});

test("websocket", async ({ page }) => {
  await page.goto("/");
  const got = await page.evaluate(
    (url) =>
      new Promise((resolve) => {
        const ws = new WebSocket(url);
        ws.onmessage = (e) => resolve(e.data);
      }),
    process.env.WS_URL,
  );
  expect(got).toBe("hello");
});

test("cache a", { tag: "@CACHE" }, async ({ page }) => {
  await page.goto(process.env.CACHE_URL);
});

test("cache b", { tag: "@CACHE" }, async ({ page }) => {
  for (let i = 0; i < 300 && !fs.existsSync(process.env.CACHE_FLAG); i++) await new Promise((r) => setTimeout(r, 100));
  await page.goto(process.env.CACHE_URL);
});

test("two listeners", { tag: "@WILD" }, async ({ page, request }) => {
  const at = (host) => "http://" + host + ":" + process.env.WILD_PORT + "/";
  await page.goto(at("127.0.0.1"));
  await page.goto(at("[::1]"));
  await request.get(at("127.0.0.1"));
  await request.get(at("localhost"));
});

// Each notes when its own part ended: what follows, up to its results file,
// is the helper's work.
for (const n of [1, 2, 3, 4])
  test("five servers " + n, { tag: "@FIVE" }, async ({ request }, info) => {
    for (const url of process.env.FIVE_URLS.split(" ")) await request.get(url);
    fs.mkdirSync(info.outputDir, { recursive: true });
    fs.writeFileSync(info.outputPath("body-ended"), "");
  });

test("restart a", { tag: "@RESTART" }, async ({ page }) => {
  for (const url of process.env.RESTART_URLS.split(" ")) await page.goto(url);
});

test("restart b", { tag: "@RESTART" }, async ({ page }) => {
  for (let i = 0; i < 250 && !fs.existsSync(process.env.RESTART_FLAG); i++) await new Promise((r) => setTimeout(r, 100));
  for (const url of process.env.RESTART_URLS.split(" ")) await page.goto(url);
});

// The app's listeners close after netstat has run and before the command that
// names the processes does: the first command that isn't netstat waits for it.
test("reopen a", { tag: "@REOPEN" }, async ({ page }) => {
  test.setTimeout(90000);
  for (const url of process.env.REOPEN_URLS.split(" ")) await page.goto(url);
  const at = (name) => process.env.REOPEN_DIR + "/" + name;
  const real = cp.spawnSync;
  cp.spawnSync = (command, ...rest) => {
    if (command !== "netstat" && !fs.existsSync(at("close"))) {
      fs.writeFileSync(at("close"), "");
      for (let i = 0; i < 600 && !fs.existsSync(at("closed")); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return real(command, ...rest);
  };
  syncBuiltinESMExports();
});

test("reopen b", { tag: "@REOPEN" }, async ({ page }) => {
  test.setTimeout(90000);
  for (let i = 0; i < 600 && !fs.existsSync(process.env.REOPEN_DIR + "/reopened"); i++) await new Promise((r) => setTimeout(r, 100));
  for (const url of process.env.REOPEN_URLS.split(" ")) await page.goto(url);
});
`.replace('import { test, expect, ac } from "../_kit/ac";', 'import cp from "node:child_process";\nimport * as fs from "node:fs";\nimport { syncBuiltinESMExports } from "node:module";\nimport { test, expect, ac, listenersOn } from "../_kit/ac";');

describe("acceptance helper, run with Playwright", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-acc-");
  let server, other, wildExact, wildChild, cacheChild, cacheExact;
  const wild = {};
  const cache = {};
  const slow = {};
  const five = {};
  const restart = {};
  const noNetstat = {};
  const reopen = {};
  const sockets = [];
  // The results file of the test titled `title` under `dir`, or null.
  const resultIn = (dir, title) => {
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }) : []) {
      if (!String(f).endsWith("acceptance-results.json")) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        if (r.title === title) return r;
      } catch {}
    }
    return null;
  };
  // A child process listening on `host` (:: unless given: every address) on
  // `port` (0: a free one): { child, said, port }. Every one is stopped in
  // after().
  const children = [];
  const listenEverywhere = async (port, host = "::") => {
    const child = spawn(
      process.execPath,
      ["-e", `const s = require("node:http").createServer((q, r) => r.end("child")).listen(${port}, "${host}", () => console.log("up " + s.address().port)).on("error", (e) => { console.log(e.code); process.exit(0); })`],
      { windowsHide: true },
    );
    children.push(child);
    const said = await new Promise((r) => child.stdout.once("data", (c) => r(String(c).trim())));
    return { child, said: said.split(" ")[0], port: Number(said.split(" ")[1]) };
  };
  const cache2 = {};
  const results = {};
  let run, head, dirtyRun;
  const listenersFile = path.join(tmp, "listeners.json");
  before(async () => {
    // An app on another port, which a test reaches by an absolute URL or a
    // redirect.
    other = http.createServer((req, res) => res.end("another app"));
    // ...which also answers a WebSocket with one message, "hello".
    other.on("upgrade", (req, sock) => {
      const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from("hello")]));
      sock.on("error", () => {});
      sockets.push(sock);
    });
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    server = http.createServer((req, res) => {
      if (req.url === "/to-other") {
        res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}/` });
        return res.end();
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const proj = path.join(tmp, "proj");
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "helper-check", private: true }));
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(proj, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(proj, "acceptance", "kit"));
    fs.writeFileSync(path.join(proj, "acceptance", "kit", "helper.spec.ts"), SPEC);
    fs.writeFileSync(path.join(proj, ".gitignore"), "node_modules\n");
    git(proj, "init", "-q", "-b", "main");
    commitAll(proj, "the helper check");
    head = git(proj, "rev-parse", "HEAD");
    fs.symlinkSync(pw.nodeModules, path.join(proj, "node_modules"), "junction");
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const playwright = (args, more = {}) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts", ...args], {
          cwd: proj,
          env: {
            ...env,
            ACCEPTANCE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
            ACCEPTANCE_BANNER_MS: "100",
            CLAUDE_CONFIG_DIR: path.join(tmp, "config"), // a queue of its own
            CI: "1",
            OTHER_URL: `http://127.0.0.1:${other.address().port}/`,
            LISTENERS_PORT: String(server.address().port),
            LISTENERS_OUT: listenersFile,
            WS_URL: `ws://127.0.0.1:${other.address().port}/`,
            ...more,
          },
        });
        let out = "";
        child.stdout.on("data", (c) => (out += c));
        child.stderr.on("data", (c) => (out += c));
        child.on("close", (code) => resolve({ code, out }));
      });
    run = await playwright(["--grep-invert", "@WILD|@CACHE|@FIVE|@RESTART|@REOPEN"]);

    // A port with two listeners: this process on 127.0.0.1, a child on ::
    // (every address).
    wildExact = http.createServer((req, res) => res.end("exact"));
    await new Promise((r) => wildExact.listen(0, "127.0.0.1", r));
    const wp = wildExact.address().port;
    wildChild = spawn(
      process.execPath,
      ["-e", `require("node:http").createServer((q, r) => r.end("wild")).listen(${wp}, "::", () => console.log("up")).on("error", (e) => { console.log(e.code); process.exit(0); })`],
      { windowsHide: true },
    );
    wild.said = await new Promise((r) => wildChild.stdout.once("data", (c) => r(String(c).trim())));
    if (wild.said === "up") {
      const wildOut = path.join(tmp, "wild-output");
      wild.run = await playwright(["--grep", "@WILD", "--output", wildOut], { WILD_PORT: String(wp) });
      const f = fs.readdirSync(wildOut, { recursive: true }).find((x) => String(x).endsWith("acceptance-results.json"));
      wild.result = f ? JSON.parse(fs.readFileSync(path.join(wildOut, f), "utf8")) : null;
      wild.port = wp;
    }

    // One worker, two tests on a port where a child listens on :: (every
    // address). After the first test, this process binds 127.0.0.1 on the
    // same port, and takes the second test's connections: the second must
    // record this process, not the first lookup's child.
    const c = await listenEverywhere(0);
    cacheChild = c.child;
    cache.said = c.said;
    if (c.said === "up") {
      const cacheOut = path.join(tmp, "cache-output");
      const flag = path.join(tmp, "cache-flag");
      const running = playwright(["--grep", "@CACHE", "--workers", "1", "--output", cacheOut], { CACHE_URL: `http://127.0.0.1:${c.port}/`, CACHE_FLAG: flag });
      for (let i = 0; i < 600 && !resultIn(cacheOut, "cache a"); i++) await new Promise((r) => setTimeout(r, 100));
      cacheExact = http.createServer((req, res) => res.end("exact"));
      cache.bound = await new Promise((r) => {
        cacheExact.once("error", (e) => r(e.code));
        cacheExact.listen(c.port, "127.0.0.1", () => r("up"));
      });
      fs.writeFileSync(flag, "go");
      cache.run = await running;
      cache.a = resultIn(cacheOut, "cache a");
      cache.b = resultIn(cacheOut, "cache b");
    }

    // Again, with the first lookup finding both an exact listener (this
    // process, on 127.0.0.1) and a child on ::. After the first test the
    // exact one stops and another child binds 127.0.0.1: the second test
    // must record that child, though the address is one the exact listener
    // found first had.
    const c2 = await listenEverywhere(0);
    cache2.said = c2.said;
    if (c2.said === "up") {
      const exact = http.createServer((req, res) => res.end("first"));
      cache2.bound = await new Promise((r) => {
        exact.once("error", (e) => r(e.code));
        exact.listen(c2.port, "127.0.0.1", () => r("up"));
      });
      if (cache2.bound === "up") {
        const out2 = path.join(tmp, "cache2-output");
        const flag2 = path.join(tmp, "cache2-flag");
        const running = playwright(["--grep", "@CACHE", "--workers", "1", "--output", out2], { CACHE_URL: `http://127.0.0.1:${c2.port}/`, CACHE_FLAG: flag2 });
        for (let i = 0; i < 600 && !resultIn(out2, "cache a"); i++) await new Promise((r) => setTimeout(r, 100));
        exact.closeAllConnections();
        await new Promise((r) => exact.close(r));
        const next = await listenEverywhere(c2.port, "127.0.0.1");
        cache2.next = next;
        fs.writeFileSync(flag2, "go");
        cache2.run = await running;
        cache2.a = resultIn(out2, "cache a");
        cache2.b = resultIn(out2, "cache b");
      } else exact.close();
    }

    // One worker, four tests that each use the same five servers, all
    // listening on :: (every address).
    five.servers = [];
    for (let i = 0; i < 5; i++) five.servers.push(await listenEverywhere(0));
    if (five.servers.every((s) => s.said === "up")) {
      const out = path.join(tmp, "five-output");
      five.run = await playwright(["--grep", "@FIVE", "--workers", "1", "--output", out], { FIVE_URLS: five.servers.map((s) => `http://127.0.0.1:${s.port}/`).join(" ") });
      five.results = [1, 2, 3, 4].map((n) => resultIn(out, `five servers ${n}`));
      // How long each test's results file came after the end of its body.
      const dirs = fs.readdirSync(out).filter((d) => fs.existsSync(path.join(out, d, "body-ended"))).sort();
      five.after = dirs.map((d) => fs.statSync(path.join(out, d, "acceptance-results.json")).mtimeMs - fs.statSync(path.join(out, d, "body-ended")).mtimeMs);
    }

    // One worker, two tests that use two apps, one listening on :: and one on
    // 127.0.0.1. Between the tests each app is stopped and another copy
    // starts on its port.
    const restartRun = async (into, name, more = {}) => {
      const hosts = ["::", "127.0.0.1"];
      into.old = [];
      for (const host of hosts) into.old.push(await listenEverywhere(0, host));
      if (into.old.some((s) => s.said !== "up")) return;
      const out = path.join(tmp, `${name}-output`);
      const flag = path.join(tmp, `${name}-flag`);
      const running = playwright(["--grep", "@RESTART", "--workers", "1", "--output", out], { RESTART_URLS: into.old.map((s) => `http://127.0.0.1:${s.port}/`).join(" "), RESTART_FLAG: flag, ...more });
      for (let i = 0; i < 600 && !resultIn(out, "restart a"); i++) await new Promise((r) => setTimeout(r, 100));
      into.fresh = [];
      for (const [i, { child, port }] of into.old.entries()) {
        const gone = new Promise((r) => child.once("exit", r));
        child.kill();
        await gone;
        into.fresh.push(await listenEverywhere(port, hosts[i]));
      }
      fs.writeFileSync(flag, "go");
      into.run = await running;
      into.a = resultIn(out, "restart a");
      into.b = resultIn(out, "restart b");
    };
    await restartRun(restart, "restart");
    // Again, with a netstat first on PATH that can't be used: another program
    // under its name, which fails.
    if (process.platform === "win32") {
      const bin = path.join(tmp, "bin");
      fs.mkdirSync(bin);
      fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "hostname.exe"), path.join(bin, "netstat.exe"));
      const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
      const broken = { [key]: `${bin}${path.delimiter}${env[key]}` };
      noNetstat.status = spawnSync("netstat", ["-ano"], { env: { ...env, ...broken }, windowsHide: true }).status;
      await restartRun(noNetstat, "no-netstat", broken);
    }

    // One worker, two tests that use an app with two ports on 127.0.0.1; on the
    // first of them a child listens on :: too. The app closes both listeners
    // while the first test's lookup runs, and opens them again once that
    // test's results file is there.
    reopen.beside = await listenEverywhere(0);
    if (reopen.beside.said === "up") {
      const dir = path.join(tmp, "reopen");
      fs.mkdirSync(dir);
      reopen.app = spawn(
        process.execPath,
        [
          "-e",
          `const fs = require("node:fs"), http = require("node:http");
          const ports = [${reopen.beside.port}, 0];
          const open = () => Promise.all(ports.map((port, i) => new Promise((done, failed) => {
            const s = http.createServer((q, r) => r.end("app")).once("error", failed).listen(port, "127.0.0.1", () => { ports[i] = s.address().port; done(s); });
          })));
          const until = async (name) => { while (!fs.existsSync(name)) await new Promise((r) => setTimeout(r, 20)); };
          (async () => {
            const servers = await open();
            console.log("up " + ports.join(" "));
            await until("close");
            await Promise.all(servers.map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); })));
            fs.writeFileSync("closed", "");
            await until("reopen");
            await open();
            fs.writeFileSync("reopened", "");
          })().catch((e) => { console.log(e.code); process.exit(0); });`,
        ],
        { cwd: dir, windowsHide: true },
      );
      children.push(reopen.app);
      const [said, ...ports] = String(await new Promise((r) => reopen.app.stdout.once("data", r))).trim().split(" ");
      reopen.said = said;
      if (said === "up") {
        const out = path.join(tmp, "reopen-output");
        const running = playwright(["--grep", "@REOPEN", "--workers", "1", "--output", out], { REOPEN_URLS: ports.map((p) => `http://127.0.0.1:${p}/`).join(" "), REOPEN_DIR: dir, ACCEPTANCE_LOOKUP_MS: "25000" });
        for (let i = 0; i < 900 && !resultIn(out, "reopen a"); i++) await new Promise((r) => setTimeout(r, 100));
        fs.writeFileSync(path.join(dir, "reopen"), "");
        reopen.run = await running;
        reopen.reopened = fs.existsSync(path.join(dir, "reopened"));
        reopen.a = resultIn(out, "reopen a");
        reopen.b = resultIn(out, "reopen b");
      }
    }

    // A lookup that takes longer than ACCEPTANCE_LOOKUP_MS (1 ms) records an
    // error, and the test still passes.
    const slowOut = path.join(tmp, "slow-output");
    slow.run = await playwright(["--grep", "request only", "--output", slowOut], { ACCEPTANCE_LOOKUP_MS: "1" });
    slow.result = resultIn(slowOut, "request only");

    // Again, with an uncommitted change, into a folder of its own.
    fs.appendFileSync(path.join(proj, "package.json"), "\n");
    const dirtyOut = path.join(tmp, "dirty-output");
    await playwright(["--grep", "passing", "--output", dirtyOut]);
    const f = fs.readdirSync(dirtyOut, { recursive: true }).find((x) => String(x).endsWith("acceptance-results.json"));
    dirtyRun = f ? JSON.parse(fs.readFileSync(path.join(dirtyOut, f), "utf8")) : null;
    const outDir = path.join(proj, "acceptance", ".results", "test-output");
    for (const d of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
      const f = path.join(outDir, d, "acceptance-results.json");
      if (fs.existsSync(f)) {
        const r = JSON.parse(fs.readFileSync(f, "utf8"));
        results[r.title] = { ...r, dir: path.join(outDir, d) };
      }
    }
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    server?.close();
    other?.close();
    wildExact?.close();
    cacheExact?.close();
    for (const child of [wildChild, cacheChild, ...children]) if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill();
      await gone;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });

  test("each results file records the commit it ran at, and that nothing was uncommitted (the run's own output aside)", () => {
    for (const r of Object.values(results)) {
      assert.equal(r.commit, head, r.title);
      assert.equal(r.dirty, false, r.title);
    }
  });
  test("a run with an uncommitted change says so", () => {
    assert.ok(dirtyRun, "no results from the second run");
    assert.equal(dirtyRun.commit, head);
    assert.equal(dirtyRun.dirty, true);
  });
  test("the run ends failed (two tests fail on purpose) and writes a results file per test", () => {
    assert.equal(run.code, 1, run.out);
    assert.deepEqual(Object.keys(results).sort(), ["failing", "listeners", "nothing asked", "other origin", "passing", "request only", "request redirected", "soft", "websocket"], run.out);
  });
  // The process listening on `port` (this test process), as app-check.mjs names it.
  const me = (port) => {
    const found = listenersOn(port);
    assert.equal(found.listeners?.length, 1, JSON.stringify(found));
    const [l] = found.listeners;
    assert.equal(l.pid, process.pid);
    return { pid: l.pid, name: l.name, started: l.started.toISOString() };
  };
  test("each results file records the app it checked: the base URL, and each server that answered, with the process listening there", () => {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const server1 = { address: "127.0.0.1", host: "127.0.0.1", port, seen: "page", local: true, process: me(port) };
    for (const title of ["passing", "failing", "soft"]) assert.deepEqual(results[title].app, { baseURL: base, servers: [server1] }, title);
  });
  test("a response from another origin (another port) is recorded too, with its own process", () => {
    const port = other.address().port;
    assert.equal(results["other origin"].status, "passed", run.out);
    assert.deepEqual(results["other origin"].app.servers, [{ address: "127.0.0.1", host: "127.0.0.1", port, seen: "page", local: true, process: me(port) }]);
  });
  test("a request made with the request fixture records the host and port it named", () => {
    const port = server.address().port;
    assert.equal(results["request only"].status, "passed", run.out);
    assert.deepEqual(results["request only"].app.servers, [{ address: null, host: "127.0.0.1", port, seen: "request", local: true, process: me(port) }]);
  });
  test("a request redirected to another port records both: where it went and where it ended", () => {
    const port = server.address().port;
    const otherPort = other.address().port;
    assert.equal(results["request redirected"].status, "passed", run.out);
    assert.deepEqual(results["request redirected"].app.servers, [
      { address: null, host: "127.0.0.1", port, seen: "request", local: true, process: me(port) },
      { address: null, host: "127.0.0.1", port: otherPort, seen: "request", local: true, process: me(otherPort) },
    ]);
  });
  test("a WebSocket to another port is recorded, with the process listening there", () => {
    const otherPort = other.address().port;
    assert.equal(results.websocket.status, "passed", run.out);
    const ws = results.websocket.app.servers.filter((s) => s.seen === "websocket");
    assert.deepEqual(ws, [{ address: null, host: "127.0.0.1", port: otherPort, seen: "websocket", local: true, process: me(otherPort) }]);
  });
  test("one worker: a process that binds the port on 127.0.0.1 after the first test's lookup (which found a listener on ::) is recorded for the second test", (t) => {
    if (cache.said !== "up" || cache.bound !== "up") return t.skip(`can't listen on :: and then 127.0.0.1 on one port here (${cache.said}, ${cache.bound})`);
    assert.ok(cache.a && cache.b, cache.run?.out);
    assert.equal(cache.a.app.servers[0].process?.pid, cacheChild.pid, JSON.stringify(cache.a.app));
    assert.equal(cache.b.app.servers[0].process?.pid, process.pid, JSON.stringify(cache.b.app));
  });
  test("one worker: the exact listener the first lookup found replaced by another process (a listener on :: beside it): the second test records the new one", (t) => {
    if (cache2.said !== "up" || cache2.bound !== "up") return t.skip(`can't listen on :: and 127.0.0.1 on one port here (${cache2.said}, ${cache2.bound})`);
    assert.ok(cache2.a && cache2.b && cache2.next?.said === "up", `${cache2.run?.out} ${cache2.next?.said}`);
    assert.equal(cache2.a.app.servers[0].process?.pid, process.pid, JSON.stringify(cache2.a.app));
    assert.equal(cache2.b.app.servers[0].process?.pid, cache2.next.child.pid, JSON.stringify(cache2.b.app));
  });
  test("a lookup that takes too long records an error (which the build refuses) instead of failing the test", () => {
    assert.ok(slow.result, slow.run.out);
    assert.equal(slow.result.status, "passed", slow.run.out);
    assert.match(slow.result.app.servers[0].error, /took over 0\.001 seconds|timed out|ETIMEDOUT|neither lsof nor ss/, JSON.stringify(slow.result.app));
    assert.equal(slow.result.app.servers[0].process, undefined);
  });
  test("a test that asked nothing records the server one connection to the base URL reaches", () => {
    const port = server.address().port;
    assert.deepEqual(results["nothing asked"].app.servers, [{ address: "127.0.0.1", host: "127.0.0.1", port, seen: "connection", local: true, process: me(port) }]);
  });
  test("one port reached under several addresses, where one process listens on 127.0.0.1 and another on ::: each is recorded, a page's with the process its address reaches, a request's (address not known) with both", (t) => {
    if (wild.said !== "up") return t.skip(`can't listen on :: beside 127.0.0.1 here (${wild.said})`);
    assert.ok(wild.result, wild.run?.out);
    assert.equal(wild.result.status, "passed", wild.run.out);
    const both = [process.pid, wildChild.pid].sort();
    assert.deepEqual(
      wild.result.app.servers.map((s) => [s.seen, s.address ?? s.host, s.port, s.process?.pid ?? s.processes?.map((p) => p.pid).sort()]),
      [
        ["page", "127.0.0.1", wild.port, process.pid],
        ["page", "[::1]", wild.port, wildChild.pid],
        ["request", "127.0.0.1", wild.port, both],
        ["request", "localhost", wild.port, both],
      ],
    );
  });
  test("one worker, tests using the same five servers listening on ::: after the first, a test spends less than a second on lookups, and records the same processes", (t) => {
    if (!five.run) return t.skip(`can't listen on :: here (${five.servers.map((s) => s.said)})`);
    for (const r of five.results) {
      assert.equal(r?.status, "passed", five.run.out);
      assert.deepEqual(r.app.servers.map((s) => s.process?.pid), five.servers.map((s) => s.child.pid), JSON.stringify(r.app));
    }
    // The quickest of the later three: a busy PC can hold up any one of them.
    const later = five.after.slice(1);
    assert.ok(Math.min(...later) < 1000, `ms after each test's body: ${five.after}`);
  });
  // Each test's two servers, the app on :: then the one on 127.0.0.1, are
  // the copies running at the time.
  const namesTheRunningCopies = ({ old, fresh, run, a, b }) => {
    assert.ok(a && b, run?.out);
    assert.deepEqual(fresh.map((s) => s.said), ["up", "up"]);
    assert.deepEqual(a.app.servers.map((s) => s.process?.pid), old.map((s) => s.child.pid), JSON.stringify(a.app));
    assert.deepEqual(b.app.servers.map((s) => s.process?.pid), fresh.map((s) => s.child.pid), JSON.stringify(b.app));
  };
  const cantListen = ({ old }) => !old.every((s) => s.said === "up") && `can't listen on :: and 127.0.0.1 here (${old.map((s) => s.said)})`;
  test("one worker: an app stopped and another copy started on its port, on :: or on 127.0.0.1: the next test records the new process", (t) => {
    if (cantListen(restart)) return t.skip(cantListen(restart));
    namesTheRunningCopies(restart);
  });
  test("...and the same when netstat can't be used", { skip: process.platform !== "win32" && "netstat is only used on Windows" }, (t) => {
    if (cantListen(noNetstat)) return t.skip(cantListen(noNetstat));
    assert.notEqual(noNetstat.status, 0);
    namesTheRunningCopies(noNetstat);
  });
  test("one worker: an app that closes its listeners while the first test's lookup runs, and opens them again after it: the next test records the app", (t) => {
    if (reopen.said !== "up") return t.skip(`can't listen on :: and then 127.0.0.1 on one port here (${reopen.beside.said}, ${reopen.said})`);
    assert.ok(reopen.a && reopen.b && reopen.reopened, reopen.run?.out);
    // The first lookup ran while they were closed.
    const [beside, alone] = reopen.a.app.servers;
    assert.equal(beside.process?.pid, reopen.beside.child.pid, JSON.stringify(reopen.a.app));
    assert.match(alone.error, /^nothing was listening/, JSON.stringify(reopen.a.app));
    assert.deepEqual(reopen.b.app.servers.map((s) => s.process?.pid), [reopen.app.pid, reopen.app.pid], JSON.stringify(reopen.b.app));
  });
  test("the helper's own listener lookup gives what app-check.mjs's gives", () => {
    const port = server.address().port;
    const fromHelper = JSON.parse(fs.readFileSync(listenersFile, "utf8"));
    const fromKit = listenersOn(port);
    assert.deepEqual(fromHelper, { listeners: fromKit.listeners.map((l) => ({ ...l, started: l.started?.toISOString() ?? null })) });
    assert.deepEqual(fromHelper.listeners[0].addresses, ["127.0.0.1"]);
  });

  test("a passing step: passed, timed against the video, which exists; the banner kept out of the page's way", () => {
    const r = results.passing;
    assert.equal(r.status, "passed", run.out);
    assert.deepEqual(r.tags, ["@KIT-1"]);
    assert.equal(r.file, "kit/helper.spec.ts");
    assert.equal(r.steps.length, 1);
    const [s] = r.steps;
    assert.equal(s.label, "AC 1: a button under the banner still clicks");
    assert.equal(s.status, "passed");
    assert.ok(Number.isInteger(s.startMs) && s.startMs >= 0 && s.endMs > s.startMs, JSON.stringify(s));
    assert.equal(r.video, "video.webm");
    assert.ok(fs.statSync(path.join(r.dir, r.video)).size > 0);
    assert.ok(!Number.isNaN(Date.parse(r.videoStartedAt)));
  });

  test("a failing step: failed, with the error", () => {
    const r = results.failing;
    assert.equal(r.status, "failed");
    assert.equal(r.steps[0].status, "failed");
    assert.match(r.steps[0].error, /toHaveText/);
    assert.match(r.error, /toHaveText/);
  });

  test("an expect.soft failing inside a step fails that step, not the next", () => {
    const r = results.soft;
    assert.equal(r.status, "failed");
    assert.deepEqual(
      r.steps.map((s) => [s.label, s.status]),
      [
        ["AC 3: soft check", "failed"],
        ["AC 4: after the soft failure", "passed"],
      ],
    );
    assert.match(r.steps[0].error, /toBe/);
  });
});
