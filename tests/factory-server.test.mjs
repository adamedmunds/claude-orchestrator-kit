// node --test tests/
// `/factory` (scripts/factory.mjs) and the server it starts
// (factory-server.mjs): off until asked for, one server for every repo that
// is on, reachable only from this computer, and nothing it serves changes
// anything. Each group has a Claude config folder of its own, so a factory
// page this machine really has on is never touched.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { busyDay, kitRepoAt, record } from "./factory-helpers.mjs";
import { git, plugin, script, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-factory-server-");
const homes = [];
let n = 0;
// { config, factory(cwd, ...args) } with a config folder of its own.
function home() {
  const config = path.join(tmp, `config-${++n}`);
  fs.mkdirSync(config);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(os.tmpdir()) };
  const at = (file) => path.join(config, "orchestrator-kit", "factory", file);
  const h = {
    config,
    env,
    factory: (cwd, ...args) => spawnSync(process.execPath, [script("factory.mjs"), ...args, "--no-open"], { cwd, encoding: "utf8", env, timeout: 60_000 }),
    server: () => JSON.parse(fs.readFileSync(at("server.json"), "utf8")),
    at,
  };
  homes.push(h);
  return h;
}
const repoAt = (name) => kitRepoAt(path.join(tmp, name));
const said = (r) => {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
function ask(port, url, { method = "GET", headers = {}, host = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: url, method, headers: { host: `localhost:${port}`, ...headers }, timeout: 5000 }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}
const state = async (port) => JSON.parse((await ask(port, "/api/state")).body);
const answers = (port, host = "127.0.0.1") =>
  new Promise((resolve) => {
    const s = net.connect({ port, host, timeout: 2000 });
    const done = (v) => (s.destroy(), resolve(v));
    s.on("connect", () => done(true)).on("error", () => done(false)).on("timeout", () => done(false));
  });
const until = async (what, fn) => {
  for (let i = 0; i < 60; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`waited 12 s for: ${what}`);
};

after(async () => {
  // A server stops when its list is empty.
  const ports = [];
  for (const h of homes) {
    try {
      ports.push(h.server().port);
    } catch {
      // This group has none running.
    }
    fs.rmSync(h.at("repos"), { recursive: true, force: true });
  }
  for (const p of ports) await until(`the server on ${p} to stop`, async () => !(await answers(p)));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe("on and off", () => {
  test("never switched on: nothing is written, nothing starts, and /factory says it is off", () => {
    const h = home();
    const repo = repoAt("never");
    const r = spawnSync(process.execPath, [script("status.mjs"), "ABC-1", "--title", "X", "--step", "build"], { cwd: repo.main, encoding: "utf8", env: h.env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(said(h.factory(repo.main)), /The factory page is off\. Type \/factory on/);
    assert.match(said(h.factory(repo.main, "off")), /never isn't on the factory page/);
    assert.deepEqual(fs.readdirSync(h.config), []);
  });
  test("two repos on one page; off in one leaves the other; off in the last stops the server", async () => {
    const h = home();
    const [a, b] = [repoAt("alpha"), repoAt("beta")];
    record(b, "abc-2", [[5, { title: "In beta", step: "build" }]]);
    assert.match(said(h.factory(a.main, "on")), /^alpha is on the factory page: http:\/\/localhost:\d+$/m);
    const { id, port } = h.server();
    said(h.factory(b.main, "on"));
    assert.match(said(h.factory(b.main, "on")), /^beta is already on the factory page/m);
    assert.deepEqual(h.server(), { id, port }, "still the first server");
    assert.deepEqual((await state(port)).repos.map((r) => [r.name, r.tickets.length]), [["alpha", 0], ["beta", 1]]);
    assert.match(said(h.factory(a.main)), new RegExp(`The factory page is at http://localhost:${port}`));

    assert.match(said(h.factory(a.main, "off")), /alpha is off the factory page, which still shows beta/);
    await until("alpha to leave", async () => (await state(port)).repos.map((r) => r.name).join() === "beta");
    fs.rmSync(b.main, { recursive: true, force: true, maxRetries: 5 });
    await until("beta to be missed", async () => /isn't there any more/.test((await state(port)).repos[0].problems[0]));
    // A repo that was deleted is taken off by its folder.
    assert.match(said(h.factory(a.main, "off", b.main)), /beta is off the factory page, and the page has stopped/);
    assert.equal(await answers(port), false);
    assert.equal(fs.existsSync(h.at("server.json")), false);
  });
  test("switched on in several repos at the same moment: one server", async () => {
    const h = home();
    const repos = ["one", "two", "three"].map(repoAt);
    const out = await Promise.all(
      repos.map(
        (r) =>
          new Promise((resolve) => {
            const p = spawn(process.execPath, [script("factory.mjs"), "on", "--no-open"], { cwd: r.main, env: h.env });
            let text = "";
            for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (text += d));
            p.on("close", (code) => resolve({ code, text }));
          }),
      ),
    );
    for (const o of out) assert.equal(o.code, 0, o.text);
    const { port } = h.server();
    for (const o of out) assert.match(o.text, new RegExp(`http://localhost:${port}`));
    assert.equal((await state(port)).repos.length, 3);
  });
  test("a taken port is said, and the next free one used", async () => {
    // 4680, unless this machine already has something there.
    const other = net.createServer((s) => s.destroy());
    await new Promise((resolve) => other.once("error", resolve).listen({ port: 4680, host: "127.0.0.1", exclusive: true }, resolve));
    try {
      const h = home();
      assert.match(said(h.factory(repoAt("taken").main, "on")), /^Port 4680 is in use by another program, so the page is on (\d+)\.$/m);
      assert.notEqual(h.server().port, 4680);
    } finally {
      await new Promise((resolve) => (other.listening ? other.close(resolve) : resolve()));
    }
  });
  test("a server of an older copy of the plugin is replaced", async () => {
    const h = home();
    const repo = repoAt("updated");
    const old = path.join(tmp, "older-plugin");
    fs.cpSync(plugin, old, { recursive: true });
    const r = spawnSync(process.execPath, [path.join(old, "scripts", "factory.mjs"), "on", "--no-open"], { cwd: repo.main, encoding: "utf8", env: h.env });
    assert.equal(r.status, 0, r.stderr);
    const before = h.server();
    said(h.factory(repo.main));
    const now = h.server();
    assert.notEqual(now.id, before.id);
    assert.equal((await state(now.port)).repos.length, 1);
    if (now.port !== before.port) assert.equal(await answers(before.port), false, "the old one has stopped");
  });
  test("not a kit repo, or a wrong word: said, and nothing starts", () => {
    const h = home();
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    assert.match(h.factory(plain, "on").stderr, /Not inside a git repo/);
    git(plain, "init", "-q");
    assert.match(h.factory(plain, "on").stderr, /isn't set up for the orchestrator kit/);
    assert.match(h.factory(plain, "start").stderr, /^Usage: orchestrator-kit-factory/);
    assert.deepEqual(fs.readdirSync(h.config), []);
  });
});

describe("what it serves", () => {
  const h = home();
  const { shop, maps, game } = busyDay(path.join(tmp, "day"));
  for (const r of [shop, maps, game]) said(h.factory(r.main, "on"));
  const { port } = h.server();
  const run = path.join(shop.runs, "shop-37-gift-cards-in-the-phone-app");
  const proof = async () => (await state(port)).repos[0].tickets.find((t) => t.key === "SHOP-37").proof;

  test("only this computer can reach it, by a localhost address", async () => {
    const outside = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal)?.address;
    if (outside) assert.equal(await answers(port, outside), false, `it answers on ${outside}`);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) assert.equal((await ask(port, "/", { headers: { host } })).status, 200, host);
    for (const host of ["example.com", `example.com:${port}`, `localhost.example.com:${port}`, "localhost", `localhost:${port + 1}`])
      for (const url of ["/", "/api/state", "/api/hello"]) assert.equal((await ask(port, url, { headers: { host } })).status, 403, `${host}${url}`);
  });
  test("no method changes anything", async () => {
    const before = (await ask(port, "/api/state")).body.toString();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
      for (const url of ["/", "/api/state", "/proof/x/y/index.html"]) assert.equal((await ask(port, url, { method })).status, 405, `${method} ${url}`);
    assert.equal((await ask(port, "/api/state")).body.toString(), before);
    assert.equal((await ask(port, "/", { method: "HEAD" })).body.length, 0);
  });
  test("the page may load its own files only", async () => {
    const page = await ask(port, "/");
    assert.match(page.headers["content-security-policy"], /default-src 'none'; script-src 'self';.*connect-src 'self'/);
    for (const [, file] of page.body.toString().matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)) assert.equal((await ask(port, `/${file}`)).status, 200, file);
    const files = ["index.html", "page.js", "style.css"].map((f) => fs.readFileSync(path.join(plugin, "factory", f), "utf8")).join("\n");
    assert.deepEqual([...files.matchAll(/https?:\/\/(?!localhost)[^\s"'`)]*/g)].map((m) => m[0]), [], "an address of another site");
    assert.doesNotMatch(fs.readFileSync(path.join(plugin, "factory", "fonts.css"), "utf8"), /url\((?!data:)/);
  });
  test("the state is asked for again and again: unchanged is a short answer, and a change shows within a second or so", async () => {
    const first = await ask(port, "/api/state");
    assert.equal((await ask(port, "/api/state", { headers: { "if-none-match": first.headers.etag } })).status, 304);
    record(shop, "shop-33", [[0, { by: "reviewer" }]]);
    await new Promise((r) => setTimeout(r, 1100));
    const next = await ask(port, "/api/state", { headers: { "if-none-match": first.headers.etag } });
    assert.equal(next.status, 200);
    assert.equal(JSON.parse(next.body).repos[0].tickets.find((t) => t.key === "SHOP-33").by, "reviewer");
  });
  test("a proof page and its media, a video in parts", async () => {
    fs.writeFileSync(path.join(run, "evidence", "clip.webm"), "0123456789");
    const url = await proof();
    const page = await ask(port, url);
    assert.equal(page.status, 200);
    assert.match(page.body.toString(), /<h1>Proof<\/h1>/);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    const clip = url.replace("index.html", "clip.webm");
    const part = async (range) => {
      const r = await ask(port, clip, { headers: { range } });
      return [r.status, r.headers["content-range"], r.body.toString()];
    };
    assert.equal((await ask(port, clip)).body.toString(), "0123456789");
    assert.deepEqual(await part("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
    assert.deepEqual(await part("bytes=7-"), [206, "bytes 7-9/10", "789"]);
    assert.deepEqual(await part("bytes=-3"), [206, "bytes 7-9/10", "789"]);
    assert.deepEqual((await part("bytes=10-")).slice(0, 2), [416, "bytes */10"]);
  });
  test("a video that is being watched can still be replaced: no file is kept open", async () => {
    const file = path.join(run, "evidence", "long.webm");
    const video = Buffer.alloc(9 * 1024 * 1024 + 5, "0123456789");
    fs.writeFileSync(file, video);
    const url = (await proof()).replace("index.html", "long.webm");
    // Browsers that asked and then stopped reading, or went away.
    const watching = await Promise.all(
      [{}, { range: "bytes=0-" }, { range: "bytes=5000000-" }, {}].map(
        (headers, i) =>
          new Promise((resolve, reject) => {
            const req = http.get({ host: "127.0.0.1", port, path: url, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
              res.pause();
              res.on("error", () => {});
              if (i === 3) req.destroy();
              resolve(req);
            });
            req.on("error", (e) => i !== 3 && reject(e));
          }),
      ),
    );
    try {
      fs.writeFileSync(`${file}.new`, "new");
      fs.renameSync(`${file}.new`, file); // as writeBuild does, with no second try
      assert.equal((await ask(port, url)).body.toString(), "new");
    } finally {
      for (const req of watching) req.destroy();
    }
    // Parts are at most 4 MB, and make the whole video.
    fs.writeFileSync(file, video);
    const parts = [];
    for (let at = 0; at < video.length; ) {
      const r = await ask(port, url, { headers: { range: `bytes=${at}-` } });
      assert.deepEqual([r.status, r.headers["content-range"]], [206, `bytes ${at}-${at + r.body.length - 1}/${video.length}`]);
      assert.ok(r.body.length > 0 && r.body.length <= 4 * 1024 * 1024);
      parts.push(r.body);
      at += r.body.length;
    }
    assert.ok(Buffer.concat(parts).equals(video));
  });
  test("nothing outside a ticket's evidence folder, and no other kind of file", async (t) => {
    const secret = path.join(tmp, "secret.txt");
    fs.writeFileSync(secret, "SECRET");
    fs.writeFileSync(path.join(run, "evidence", ".env"), "SECRET");
    fs.writeFileSync(path.join(run, "evidence", "run.log"), "SECRET");
    fs.writeFileSync(path.join(run, "secret.txt"), "SECRET");
    const base = (await proof()).replace("index.html", "");
    const tries = ["../secret.txt", "..%2fsecret.txt", "%2e%2e/secret.txt", "..%5csecret.txt", ".env", "run.log", "", "nothing.html", "a%00.txt", "%zz", "C:%5cWindows%5cwin.ini", `${encodeURIComponent(secret)}`];
    let links = true;
    try {
      fs.symlinkSync(secret, path.join(run, "evidence", "link.txt"));
    } catch {
      links = false;
      t.diagnostic("this machine can't make file links");
    }
    // A folder link works on every machine (a junction on Windows).
    fs.symlinkSync(tmp, path.join(run, "evidence", "out"), "junction");
    tries.push("out/secret.txt", ...(links ? ["link.txt"] : []));
    for (const name of tries) {
      const r = await ask(port, base + name);
      assert.ok([400, 404].includes(r.status), `${name}: ${r.status}`);
      assert.doesNotMatch(r.body.toString(), /SECRET/, name);
    }
    for (const url of ["/scripts/factory.mjs", "/../scripts/factory.mjs", "/OFL.txt", "/api", "/proof/nope/x/index.html", "/constructor"]) assert.equal((await ask(port, url)).status, 404, url);
  });
  test("a repo that breaks later doesn't take the others with it", async () => {
    fs.writeFileSync(path.join(game.main, ".claude", "orchestrator-kit.json"), "{");
    await new Promise((r) => setTimeout(r, 1100));
    const { repos } = await state(port);
    assert.deepEqual(repos.map((r) => [r.name, r.tickets.length > 0, r.problems.length]), [["shopfront", true, 0], ["mapmaker", true, 0], ["arcade", false, 1]]);
  });
});
