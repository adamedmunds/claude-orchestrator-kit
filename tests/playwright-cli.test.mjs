// node --test tests/
// What the prompts count on when several tickets look around by hand at once:
// playwright-cli keeps the browsers of two session names apart. Runs the real
// command, and is skipped without it.
//
// Other folders can share the same session names, so these are random, and each
// is closed by its name: close-all and kill-all would stop a ticket's browser.
import assert from "node:assert/strict";
import { exec } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { tempDir } from "./setup-helpers.mjs";

// Runs a playwright-cli command line: { code, out, all }. Through a shell,
// which Windows needs for npm's commands.
const cli = (line, cwd) =>
  new Promise((resolve) => {
    exec(`playwright-cli ${line}`, { cwd, windowsHide: true, timeout: 60000 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, out: stdout.trim(), all: `${stdout}${stderr}` }));
  });
const missing = (await cli("--version")).code !== 0;

describe("playwright-cli, with a session name per ticket", { skip: missing && "playwright-cli isn't on PATH (npm install -g @playwright/cli@latest)" }, () => {
  const tmp = tempDir("orch-kit-cli-");
  const person = (name) => ({ session: `kit-test-${name.toLowerCase()}-${crypto.randomBytes(6).toString("hex")}`, dir: path.join(tmp, name) });
  const [ada, bob] = [person("Ada"), person("Bob")];
  // Greets whoever the browser's cookie says is signed in.
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    if (pathname === "/sign-in") return res.writeHead(302, { "set-cookie": `who=${searchParams.get("as")}`, location: "/" }).end();
    const who = /who=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
    res.writeHead(200, { "content-type": "text/html" }).end(`<p>${who ? `Hello, ${who}` : "Please sign in"}</p>`);
  });
  const run = async ({ session, dir }, line) => {
    const r = await cli(`-s=${session} ${line}`, dir);
    assert.equal(r.code, 0, `${line}: ${r.all}`);
    return r.out;
  };
  const sees = async (who) => JSON.parse(await run(who, '--raw eval "document.body.innerText"'));

  before(async () => {
    for (const { dir } of [ada, bob]) fs.mkdirSync(dir);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
  });
  after(async () => {
    for (const { session, dir } of [ada, bob]) await cli(`-s=${session} close`, dir);
    server.close();
    server.closeAllConnections();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  test("two sessions open at once, signed in as different people, each see only their own page, and closing one leaves the other", { timeout: 300000 }, async () => {
    const url = `http://127.0.0.1:${server.address().port}`;
    await Promise.all([run(ada, `open "${url}/sign-in?as=Ada"`), run(bob, `open "${url}/sign-in?as=Bob"`)]);
    assert.deepEqual([await sees(ada), await sees(bob)], ["Hello, Ada", "Hello, Bob"]);
    // Asked of the server again, with both cookies set.
    await Promise.all([run(ada, "reload"), run(bob, "reload")]);
    assert.deepEqual([await sees(ada), await sees(bob)], ["Hello, Ada", "Hello, Bob"]);
    await run(ada, "close");
    assert.notEqual((await cli(`-s=${ada.session} --raw eval "1"`, ada.dir)).code, 0, "still open");
    assert.equal(await sees(bob), "Hello, Bob");
  });
});
