// node --test tests/
// The sample-app fixture's server, started as a user would (node server.mjs
// with PORT), answering its health route, page and JSON API. No browser:
// the acceptance library's own run needs Playwright, which this repo doesn't
// install.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fixture } from "./setup-helpers.mjs";

describe("sample-app server", () => {
  let server;
  let base;
  before(async () => {
    server = spawn(process.execPath, [path.join(fixture, "server.mjs")], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    base = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`no "listening" line within 10s: ${out}`)), 10000);
      server.stdout.on("data", (c) => {
        out += c;
        const m = /listening on (http:\/\/\S+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      server.on("exit", (code) => reject(new Error(`server exited ${code}: ${out}`)));
    });
  });
  after(() => server?.kill());

  const post = (body) =>
    fetch(`${base}/api/refunds`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  test("the health route says ok", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });
  test("the page has the labelled Amount field, the Refund button and a status line", async () => {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/html/);
    const html = await res.text();
    assert.match(html, /<label for="amount">Amount<\/label>/);
    assert.match(html, /<input id="amount"/);
    assert.match(html, /<button type="submit">Refund<\/button>/);
    assert.match(html, /role="status"/);
    assert.match(html, /"Refund issued: "/);
  });
  test("POST /api/refunds issues a refund, which the list then holds", async () => {
    const res = await post({ amount: "12.5" });
    assert.equal(res.status, 201);
    const refund = await res.json();
    assert.deepEqual(refund, { id: refund.id, amount: "12.50", status: "issued" });
    const list = await (await fetch(`${base}/api/refunds`)).json();
    assert.ok(list.refunds.some((r) => r.id === refund.id && r.amount === "12.50"));
  });
  test("a bad amount is refused with the message the page shows", async () => {
    const res = await post({ amount: "0" });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "Enter an amount greater than 0" });
    assert.equal((await post({ amount: "lots" })).status, 400);
  });
  test("a body that isn't JSON is a 400, an unknown route a 404", async () => {
    const res = await fetch(`${base}/api/refunds`, { method: "POST", body: "{ nope" });
    assert.equal(res.status, 400);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});
