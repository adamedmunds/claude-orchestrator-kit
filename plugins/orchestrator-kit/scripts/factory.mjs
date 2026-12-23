#!/usr/bin/env node
// The factory view: a local page showing what the orchestrator is working on
// in every repo that is switched on. Off until someone switches it on.
//
//   orchestrator-kit-factory on             adds this repo and opens the page
//   orchestrator-kit-factory off [folder]   takes this repo (or that one) off
//   orchestrator-kit-factory                opens the page, or says it is off
//
// --no-open says where the page is without opening a browser. See
// factory-lib.mjs for what is kept where, and factory-server.mjs for the page.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, factoryDir, hello, listRepos, pause, PORT, repoId, reposDir, running, serverFile } from "./factory-lib.mjs";
import { safeWrite } from "./kit-lib.mjs";
import { kitRepo, readAll, StatusError } from "./status-lib.mjs";

const USAGE = "Usage: orchestrator-kit-factory [on | off [<repo folder>]] [--no-open]";
const say = (m) => console.log(m);
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  say(USAGE);
  process.exit(0);
}
const show = !args.includes("--no-open");
const [verb, folder, ...extra] = args.filter((a) => a !== "--no-open");
const url = (s) => `http://localhost:${s.port}`;

try {
  if (extra.length || (folder && verb !== "off") || ![undefined, "on", "off"].includes(verb)) throw new StatusError(USAGE);
  if (verb === "on") await on();
  else if (verb === "off") await off();
  else await open();
} catch (e) {
  if (!(e instanceof StatusError)) throw e;
  console.error(e.message);
  process.exit(1);
}

async function on() {
  const { main, runs } = kitRepo(process.cwd());
  const file = path.join(reposDir(), `${repoId(main)}.json`);
  const already = fs.existsSync(file);
  if (!already) safeWrite(file, `${JSON.stringify({ root: main, name: path.basename(main), addedAt: Date.now() }, null, 2)}\n`);
  const server = await start();
  say(`${path.basename(main)} is ${already ? "already " : ""}on the factory page: ${url(server)}`);
  if (server.port !== PORT) say(`Port ${PORT} is in use by another program, so the page is on ${server.port}.`);
  if (!readAll(runs).tickets.length) say("It has no tickets to show yet. The orchestrator adds each one when it starts it.");
  if (show) openBrowser(url(server));
}

async function off() {
  const main = folder ? path.resolve(folder) : kitRepo(process.cwd()).main;
  const file = path.join(reposDir(), `${repoId(main)}.json`);
  if (!fs.existsSync(file)) return say(`${path.basename(main)} isn't on the factory page.`);
  fs.rmSync(file);
  const left = listRepos();
  if (left.length) return say(`${path.basename(main)} is off the factory page, which still shows ${left.map((r) => r.name).join(", ")}.`);
  for (let i = 0; i < 40 && (await running()); i++) await pause(250);
  say(`${path.basename(main)} is off the factory page, and the page has ${(await running()) ? "been told to stop" : "stopped"}.`);
}

async function open() {
  if (!listRepos().length) return say("The factory page is off. Type /factory on in a repo to switch it on.");
  const server = await start();
  say(`The factory page is at ${url(server)}`);
  if (show) openBrowser(url(server));
}

// The running server, started if there isn't one, or if the one there runs an
// older copy of the plugin.
async function start() {
  const now = await running();
  if (now?.build === build()) return now;
  if (now) {
    fs.rmSync(serverFile(), { force: true }); // it stops when this isn't its own
    for (let i = 0; i < 40 && (await hello(now.port)); i++) await pause(250);
  }
  fs.mkdirSync(factoryDir(), { recursive: true });
  const log = path.join(factoryDir(), "server.log");
  const out = fs.openSync(log, "w");
  // It outlives this session, so it gets none of the session's own variables,
  // and doesn't sit in the repo's folder.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "CLAUDE_CONFIG_DIR" || !/^(CLAUDE|ANTHROPIC)/i.test(k)));
  const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "factory-server.mjs")], {
    cwd: factoryDir(),
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env,
  });
  child.on("error", () => {});
  child.unref();
  fs.closeSync(out);
  for (let i = 0; i < 60; i++) {
    const s = await running();
    if (s) return s;
    await pause(250);
  }
  throw new StatusError(`The factory page didn't start. What it said is in ${log}:\n${fs.readFileSync(log, "utf8").trim().slice(-2000) || "(nothing)"}`);
}

function openBrowser(address) {
  const [cmd, ...a] = { win32: ["rundll32", "url.dll,FileProtocolHandler", address], darwin: ["open", address] }[process.platform] ?? ["xdg-open", address];
  const child = spawn(cmd, a, { detached: true, stdio: "ignore" });
  child.on("error", () => say("Open that address in a browser."));
  child.unref();
}
