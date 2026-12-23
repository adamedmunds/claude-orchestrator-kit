#!/usr/bin/env node
// The factory view's server, started by `orchestrator-kit-factory on` and
// left running on its own. It shows the repos in factory-lib.mjs's list:
//
//   GET /                          the page (factory/index.html)
//   GET /page.js, /style.css, ...  its files
//   GET /api/state                 every repo's tickets (factory-state.mjs)
//   GET /api/hello                 says it is this server
//   GET /proof/<repo>/<run>/<file> a ticket's proof page and its media
//
// It can't be reached from outside this computer: it listens on 127.0.0.1,
// and refuses a request whose Host isn't localhost (a website that points
// its own name at 127.0.0.1). Nothing it serves changes anything: any method
// but GET and HEAD is refused.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../hooks/config.mjs";
import { inside, realPath } from "../hooks/worktrees.mjs";
import { githubPrUrl } from "./evidence-text.mjs";
import { APP, build, hello, homeId, listRepos, pause, PORTS, readServer, serverFile } from "./factory-lib.mjs";
import { repoState } from "./factory-state.mjs";
import { safeWrite } from "./kit-lib.mjs";

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "factory");
const FILES = { "/": "index.html", "/page.js": "page.js", "/style.css": "style.css", "/fonts.css": "fonts.css" };
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
};
// The page loads its own files only. A proof page has its styles and script
// inside it, and can load nothing but the images and videos beside it.
const PAGE_RULES = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PROOF_RULES = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const id = crypto.randomBytes(8).toString("hex");
const prUrls = new Map();
const prUrl = (root, number) => {
  const key = `${root}\n${number}`;
  if (!prUrls.has(key)) prUrls.set(key, githubPrUrl(root, number));
  return prUrls.get(key);
};

// The state, worked out at most once a second however many tabs are open.
let state = { at: 0, text: "", tag: "" };
function currentState() {
  if (Date.now() - state.at < 1000) return state;
  const repos = listRepos().map((r) => {
    try {
      return repoState(r.root, { id: r.id, name: r.name, prUrl });
    } catch (e) {
      return { id: r.id, name: r.name, tickets: [], next: [], merged: [], problems: [`${r.name} can't be read (${e.message})`] };
    }
  });
  const text = JSON.stringify({ repos });
  state = { at: Date.now(), text, tag: `"${crypto.createHash("sha256").update(text).digest("hex").slice(0, 20)}"` };
  return state;
}

// The file a proof address names, or null: a plain file really inside that
// ticket's evidence folder, of a kind a proof page uses.
function proofFile(parts) {
  const [repo, run, ...rest] = parts;
  const root = listRepos().find((r) => r.id === repo)?.root;
  if (!root || !run || !rest.length || [run, ...rest].some((p) => !p || p.startsWith(".") || /[\\/:\0]/.test(p))) return null;
  const evidence = realPath(path.join(root, loadConfig(root)?.notesDir ?? "", "runs", run, "evidence"));
  const file = realPath(path.join(evidence, ...rest));
  if (!inside(realPath(root), evidence) || !inside(evidence, file)) return null;
  return Object.hasOwn(TYPES, path.extname(file).toLowerCase()) && fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
}

function send(req, res, status, headers, body = "") {
  res.writeHead(status, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

// A file, or the part of it asked for: a video is played and sought by its
// parts, and gets at most PART at once (the browser asks for the next). It is
// read and closed before anything is sent. A file kept open while a browser
// takes its time can't be replaced on Windows, and the ticket's next evidence
// build replaces its videos.
const PART = 4 * 1024 * 1024;
function sendFile(req, res, file, headers) {
  const fd = fs.openSync(file, "r");
  try {
    sendFrom(fd, req, res, { "content-type": TYPES[path.extname(file).toLowerCase()], ...headers });
  } finally {
    fs.closeSync(fd);
  }
}
function sendFrom(fd, req, res, headers) {
  const size = fs.fstatSync(fd).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let [from, to] = [0, size - 1];
  if (m && (m[1] || m[2])) {
    from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    if (m[1] && m[2]) to = Math.min(to, Number(m[2]));
    if (from > to) return send(req, res, 416, { "content-range": `bytes */${size}` });
    to = Math.min(to, from + PART - 1);
    headers = { ...headers, "content-range": `bytes ${from}-${to}/${size}` };
  }
  const body = Buffer.alloc(size ? to - from + 1 : 0);
  if (req.method !== "HEAD") for (let at = 0, n; at < body.length && (n = fs.readSync(fd, body, at, body.length - at, from + at)); ) at += n;
  send(req, res, headers["content-range"] ? 206 : 200, { "accept-ranges": "bytes", ...headers }, body);
}

function answer(req, res, port) {
  const plain = { "content-type": "text/plain; charset=utf-8" };
  if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return send(req, res, 403, plain, "This page is only for this computer.\n");
  if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, { ...plain, allow: "GET, HEAD" }, "This page only shows things.\n");
  const where = req.url.split("?")[0];
  if (Object.hasOwn(FILES, where)) return sendFile(req, res, path.join(PAGE, FILES[where]), { "content-security-policy": PAGE_RULES });
  if (where === "/api/hello") return send(req, res, 200, { "content-type": TYPES[".json"] }, JSON.stringify({ app: APP, id, home: homeId(), build: build() }));
  if (where === "/api/state") {
    const { text, tag } = currentState();
    if (req.headers["if-none-match"] === tag) return send(req, res, 304, { etag: tag });
    return send(req, res, 200, { "content-type": TYPES[".json"], etag: tag }, text);
  }
  if (where.startsWith("/proof/")) {
    const file = proofFile(where.slice(7).split("/").map(decodeURIComponent));
    if (file) return sendFile(req, res, file, { "content-security-policy": PROOF_RULES });
  }
  return send(req, res, 404, plain, "There's nothing here.\n");
}

// Whether something already answers on `port`. Listening alone doesn't tell:
// on Windows, 127.0.0.1 can be had while another program has the same port on
// every address, and a browser's "localhost" may then reach that one.
const taken = async (port) =>
  (
    await Promise.all(
      ["127.0.0.1", "::1"].map(
        (host) =>
          new Promise((resolve) => {
            const s = net.connect({ host, port, timeout: 1000 });
            const done = (v) => {
              s.destroy();
              resolve(v);
            };
            s.on("connect", () => done(true)).on("error", () => done(false)).on("timeout", () => done(false));
          }),
      ),
    )
  ).includes(true);

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        answer(req, res, server.address().port);
      } catch {
        // A bad address (%zz), or a file that went away between two looks.
        if (res.headersSent) res.destroy();
        else send(req, res, 400, { "content-type": "text/plain; charset=utf-8" }, "That can't be shown.\n");
      }
    });
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(server));
  });
}

// Stops here when the server on `port` is this list's own: two `/factory on`
// at once start two servers, and the first to listen stays. One that is on
// its way out (the list no longer names it) is waited for.
async function giveWay(port) {
  for (let i = 0; i < 20; i++) {
    const said = await hello(port);
    if (said?.home !== homeId()) return;
    if (readServer()?.id === said.id) process.exit(0);
    await pause(250);
  }
}

let server = null;
for (const port of [...PORTS, 0]) {
  if (port && (await taken(port))) {
    await giveWay(port);
    if (await taken(port)) continue;
  }
  try {
    server = await listen(port);
    break;
  } catch (e) {
    if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
    await giveWay(port);
  }
}
if (!server) throw new Error("no port to listen on");
safeWrite(serverFile(), `${JSON.stringify({ id, port: server.address().port })}\n`);

const stop = () => {
  if (readServer()?.id === id) fs.rmSync(serverFile(), { force: true });
  process.exit(0);
};
// A write in progress can hide either file for a moment: ask twice.
let misses = 0;
setInterval(() => {
  misses = !listRepos().length || readServer()?.id !== id ? misses + 1 : 0;
  if (misses > 1) stop();
}, 500);
