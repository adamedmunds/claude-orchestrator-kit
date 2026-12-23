// Shared by the factory view's command (factory.mjs) and its server
// (factory-server.mjs): where the list of repos is kept, and how to tell
// whether the page is running.
//
// Everything is in <Claude config folder>/orchestrator-kit/factory/, which
// exists only once `/factory on` has been used:
//   repos/<id>.json   one file per repo on the page: { root, name }
//   server.json       the running server: { id, port }
// The server watches both. It stops when no repo is left, or when server.json
// isn't its own any more, so nothing ever has to stop it by process id.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isObject, userConfigDir } from "./kit-lib.mjs";

export const APP = "orchestrator-kit-factory";
export const PORT = 4680;
// Ports tried in turn when that one is taken, then any free one.
export const PORTS = Array.from({ length: 10 }, (_, i) => PORT + i);

export const factoryDir = () => path.join(userConfigDir(), "orchestrator-kit", "factory");
export const reposDir = () => path.join(factoryDir(), "repos");
export const serverFile = () => path.join(factoryDir(), "server.json");
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 10);
// A repo's id: the same for the same folder, however it is spelled.
export const repoId = (root) => hash(process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root));
// Which list a server works from, so two Claude config folders never share one.
export const homeId = () => repoId(factoryDir());

const readJson = (file) => {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
};

// The repos on the page, in the order they were added: [{ id, root, name }].
export function listRepos() {
  let files = [];
  try {
    files = fs.readdirSync(reposDir()).filter((f) => /^[0-9a-f]+\.json$/.test(f));
  } catch {
    // Never switched on.
  }
  const repos = files
    .map((f) => ({ id: f.slice(0, -5), ...readJson(path.join(reposDir(), f)) }))
    .filter((r) => typeof r.root === "string" && typeof r.name === "string")
    .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));
  // Two folders with one name: say which is which.
  for (const r of repos) if (repos.some((o) => o !== r && path.basename(o.root) === path.basename(r.root))) r.name = `${path.basename(path.dirname(r.root))}/${path.basename(r.root)}`;
  return repos;
}

export const readServer = () => {
  const s = readJson(serverFile());
  return s && Number.isInteger(s.port) && typeof s.id === "string" ? s : null;
};

// What answers at `port` as a factory server: its { app, id, home, build },
// or null when nothing does, or something else.
export function hello(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/hello", timeout: 2000, headers: { host: `localhost:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
        if (body.length > 10_000) req.destroy();
      });
      res.on("end", () => {
        try {
          const data = JSON.parse(body);
          resolve(data?.app === APP ? data : null);
        } catch {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null));
  });
}

// The running server for this list of repos, or null.
export async function running() {
  const s = readServer();
  const said = s && (await hello(s.port));
  return said && said.id === s.id && said.home === homeId() ? { ...s, build: said.build } : null;
}

// Which code a server runs: an update of the plugin is a new folder, so the
// next `/factory` replaces a server started from the old one.
export const build = () => repoId(path.dirname(fileURLToPath(import.meta.url)));

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
