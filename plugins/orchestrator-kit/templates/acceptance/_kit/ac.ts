// The acceptance library's helper (added by the orchestrator kit; the kit
// may update it). Specs import everything from here:
//
//   import { test, expect, ac } from "../_kit/ac";
//
//   test("refund a payment", { tag: "@ABC-123" }, async ({ page }) => {
//     await page.goto("/");
//     await ac(page, "AC 1: the form asks for an amount", async () => {
//       await expect(page.getByLabel("Amount")).toBeVisible();
//     });
//   });
//
// ac(page, label, fn) runs fn as a test.step named `label` (one step per
// checklist item, named in plain words), and while it runs:
//   - shows `label` in a banner along the bottom of the page, so the
//     recording says which item is being checked. The banner ignores the
//     mouse (pointer-events: none), sits outside the page's layout (position:
//     fixed), and lives in a closed shadow root on its own element
//     (<orchestrator-kit-ac-banner>), so the page's own locators and text
//     never see it. It comes back after a navigation, goes when the
//     step passes, and turns red (and stays) when it fails;
//   - records the step's start and end, in ms from the start of the page's
//     video, and whether it passed. A step fails when fn throws or when an
//     expect.soft inside it fails (the test goes on, the step is marked
//     failed with that error).
// After each test, `acceptance-results.json` is written next to its video in
// the test's output folder (acceptance/.results/test-output/<test>/):
//   { title, titlePath, file, tags, status, error?, retry, startedAt,
//     videoStartedAt, video,          // video: relative to this file; null if there's no video file
//     commit, dirty,                  // the repo's HEAD, and whether it had uncommitted changes
//     app: { baseURL, servers: [{ address, host, port, seen, local, process | processes | error }] },
//     steps: [{ label, startMs, endMs, status: "passed" | "failed" | "interrupted", error? }] }
// `commit` and `dirty` pin the result to the code it checked: the kit's
// evidence build only takes results run at the commit it covers, with
// nothing uncommitted (acceptance/.results/ aside). Both are null outside a
// git repo. They're read once per worker.
// `app` says which apps the test checked: the base URL it ran against, and
// every server that answered it, from any origin:
//   - seen "page": a response to any page of the test's browser context, with
//     the address and port the browser connected to (response.serverAddr());
//   - seen "request": a request made with the `request` fixture (its URL, and
//     the URL it ended at after redirects), with the host and port it named
//     (Playwright doesn't say which address it connected to: address null);
//   - seen "websocket": a WebSocket any page of the context opened, the same
//     way (its URL's host and port; address null);
//   - seen "connection": only when the test had neither, one connection to
//     the base URL's host and port, made when the test ends.
// A server on this machine (`local`: a loopback address or one of this
// machine's, or a host name that resolves to one) is tied to the process
// listening on its port, the way the kit's scripts/app-check.mjs looks it
// up: `process` { pid, name, started }. A case's ports are looked up when it
// ends. On Windows that takes seconds, so a worker keeps each port's answer
// for as long as netstat, which is quick, shows the same processes listening
// there on the same addresses. Each command is stopped after LOOKUP_MS, so a
// hung lookup is an `error`, not a failed test.
// When several processes listen on the port, the one listening on the exact
// address wins over one listening on a wildcard (::, 0.0.0.0, *); when that
// still leaves more than one (or the address isn't known), all of them are
// recorded as `processes`, and the evidence build refuses the result.
// `error` says why no process could be named. The evidence build checks each
// process is the one listening on an --app-url's port now, so a result from
// an old app (on another port, on another address, or before a restart)
// can't pass as the fresh app's. Requests made with page.request or
// context.request aren't seen.
// Times are from when the page was opened, which is when its video starts
// (to within a few tens of ms).
//
// A limit on running cases, shared by every run on this computer: before its
// browser context opens, each case takes a place, and gives it back once its
// results file is written (see "The queue" below). At most half the
// computer's threads hold one at once, or the number set with the kit's
// orchestrator-kit-test-limit. Waiting doesn't use up the test's timeout, and
// `startedAt` and the video start after it. A run whose cases have waited 30
// seconds says so once. Playwright's own `workers` still limits each run.
//
// ACCEPTANCE_BANNER_MS (default 600) holds each banner on screen that long
// before the step's actions, so even a quick step is readable on video.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as dns from "node:dns";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { test as base, expect, type APIRequestContext, type Page, type TestInfo } from "@playwright/test";

export { expect };

type Step = { label: string; startMs: number; endMs: number | null; status: string; error?: string };
type Seen = { address: string | null; host: string; port: number; seen: "page" | "request" | "websocket" | "connection" };
type Proc = { pid: number; name: string; started: string | null };
type Server = Seen & { local: boolean; process?: Proc; processes?: Proc[]; error?: string };
type Record = { steps: Step[]; firstPage: Page | null; startedAt: number; seen: Promise<Seen | null>[] };
type PageState = { videoStart: number; label: string | null };

const HOLD_MS = Math.max(0, Number(process.env.ACCEPTANCE_BANNER_MS ?? 600) || 0);
// The banner host's own element name, so no div, id or class selector of the
// page's can match it.
const HOST_TAG = "orchestrator-kit-ac-banner";
const RESULTS = "acceptance-results.json";

const records = new WeakMap<TestInfo, Record>();
const pages = new WeakMap<Page, PageState>();

export const test = base.extend<{ acPlace: void; acResults: Record }>({
  // Always on: the case's place in the queue. Everything else here depends
  // on it, so it is taken first and given back last. The wait has no timeout
  // of its own. A limit must not stop tests: a case that can't use the queue
  // runs anyway.
  acPlace: [
    async ({}, use, testInfo) => {
      let giveBack = async () => {};
      try {
        giveBack = await takePlace((limit) =>
          warnOnce(testInfo, ".waited", `Waiting for other acceptance cases: ${limit} running on this computer, and the limit is ${limit}. orchestrator-kit-test-limit changes it.`),
        );
      } catch (e) {
        warnOnce(testInfo, ".no-limit", `The limit on running acceptance cases isn't kept in this run: can't use ${QUEUE_DIR} (${firstLine(e)}).`);
      }
      await use();
      await giveBack();
    },
    { auto: true, timeout: 0 },
  ],
  // Always on: collects the steps and writes the results file when the test
  // ends (torn down last, after the page and its video are closed).
  acResults: [
    async ({ acPlace: _ }, use, testInfo) => {
      const record: Record = { steps: [], firstPage: null, startedAt: Date.now(), seen: [] };
      records.set(testInfo, record);
      await use(record);
      writeResults(testInfo, record, await appRecord(testInfo, record));
    },
    { auto: true },
  ],
  // Every response to every page of the test's browser context: the server
  // it came from is asked for at once, while the page is open.
  context: async ({ context, acResults }, use, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    context.on("page", (page) =>
      page.on("websocket", (ws) => {
        const s = urlSeen(ws.url(), baseURL, "websocket");
        if (s) acResults.seen.push(Promise.resolve(s));
      }),
    );
    context.on("response", (response) => {
      acResults.seen.push(
        response
          .serverAddr()
          .then((a): Seen | null => (a ? { address: a.ipAddress, host: hostOf(response.url()), port: a.port, seen: "page" } : null))
          .catch(() => null),
      );
    });
    await use(context);
  },
  // The page's video starts when the page is opened, just before this runs.
  page: async ({ page, acResults }, use) => {
    watch(page);
    acResults.firstPage ??= page;
    await use(page);
  },
  // The request fixture, noting the URL of each request and where it ended.
  request: async ({ request, acResults }, use, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const note = (url: string | undefined) => {
      const s = urlSeen(url, baseURL);
      if (s) acResults.seen.push(Promise.resolve(s));
    };
    const methods = ["fetch", "get", "post", "put", "patch", "delete", "head"];
    const noted = new Proxy(request, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (!methods.includes(String(prop))) return value.bind(target);
        return async (url: string | { url(): string }, ...rest: unknown[]) => {
          note(typeof url === "string" ? url : url.url());
          const response = await value.call(target, url, ...rest);
          note(response.url());
          return response;
        };
      },
    }) as APIRequestContext;
    await use(noted);
  },
});

// ---------------------------------------------------------------- The queue
// Each case that waits or runs has a file in QUEUE_DIR, named
// <number>-<process id>-<random>. Files are ordered by number, then by the
// rest of the name. There is no lock:
//   1. make a file numbered one above the highest there;
//   2. list the folder again: with any file ordered after mine, delete mine
//      and start again;
//   3. run when fewer files than the limit are ordered before mine, and until
//      then keep looking;
//   4. delete my file when the case ends.
// So of any two cases, either the earlier sees the later in step 2 and starts
// again, or the later counts the earlier each time it looks.
//
// A name must never be used twice. Whoever sees a file whose process is gone
// deletes it, perhaps a while after it looked: with plain numbers as names,
// that could delete the file of a live case that had got the same number.
//
// Known limits. A process id that was used again is told by its start time
// against its file's time, so setting this computer's clock back by more than
// CLOCK_MARGIN_MS can free a live case's place early. Sharing the folder with
// a container or WSL isn't supported: each side takes the other's processes
// for gone.
const QUEUE_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "orchestrator-kit", "acceptance");
const LOOK_MS = 200;
const OWNER_CHECK_MS = 30_000;
const SAY_WAITING_MS = 30_000;
const CLOCK_MARGIN_MS = 10_000;
type Place = { name: string; number: number; pid: number };

// The number the kit's orchestrator-kit-test-limit set, or half this
// computer's threads (scripts/test-limit.mjs works it out the same way).
function caseLimit(): number {
  let set = "";
  try {
    set = fs.readFileSync(path.join(QUEUE_DIR, "limit"), "utf8").trim();
  } catch {}
  if (/^[1-9]\d{0,2}$/.test(set)) return Number(set);
  return Math.max(1, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2));
}

// Places this process has finished with, whose file couldn't be deleted yet.
const finished = new Set<string>();
const inOrder = (a: Place, b: Place): number => a.number - b.number || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Deletes a place's file. False when it is still there, as when another
// program has it open on Windows.
function removePlace(name: string): boolean {
  try {
    fs.unlinkSync(path.join(QUEUE_DIR, name));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  finished.delete(name);
  return true;
}
async function givePlaceBack(name: string): Promise<void> {
  finished.add(name);
  for (let i = 0; i < 50 && !removePlace(name); i++) await pause(100);
}

// Every place that counts. Deletes the files of processes that are gone.
function places(): Place[] {
  const all: Place[] = [];
  for (const name of fs.readdirSync(QUEUE_DIR)) {
    const m = /^(\d{1,15})-([1-9]\d*)-[0-9a-f]+$/.exec(name);
    if (!m) continue;
    const place = { name, number: Number(m[1]), pid: Number(m[2]) };
    if (!finished.has(name) && isRunning(place.pid)) all.push(place);
    else removePlace(name);
  }
  return all;
}
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH"; // EPERM: someone else's
  }
}

// Waits for a place, and returns what gives it back. Calls `waiting` with the
// limit once the wait has taken SAY_WAITING_MS. Throws when the queue folder
// can't be used. (Exported for the kit's tests.)
export async function takePlace(waiting?: (limit: number) => void): Promise<() => Promise<void>> {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const since = performance.now();
  const owners = new Set<string>(); // files ahead known to be their process's own
  let mine: Place | null = null;
  let fewest = Infinity; // the fewest ahead so far, and since when
  let fewestSince = since;
  let nextCheck = 0;
  try {
    for (;;) {
      if (!mine) {
        const number = Math.max(0, ...places().map((p) => p.number)) + 1;
        const place: Place = { name: `${number}-${process.pid}-${randomBytes(6).toString("hex")}`, number, pid: process.pid };
        fs.writeFileSync(path.join(QUEUE_DIR, place.name), "", { flag: "wx" });
        mine = place;
        if (places().some((p) => inOrder(p, place) > 0)) {
          mine = null;
          await givePlaceBack(place.name);
          await pause(5 + Math.random() * 20);
          continue;
        }
      }
      const me: Place = mine;
      const all = places();
      if (!all.some((p) => p.name === me.name)) {
        mine = null; // someone emptied the folder
        continue;
      }
      const ahead = all.filter((p) => inOrder(p, me) < 0);
      const limit = caseLimit();
      if (ahead.length < limit) return () => givePlaceBack(me.name);
      const now = performance.now();
      if (now - since >= SAY_WAITING_MS) {
        waiting?.(limit);
        waiting = undefined;
      }

      // Is a process ahead a new one with an old one's id? The next in line
      // asks once it has waited OWNER_CHECK_MS, as asking starts PowerShell
      // on Windows. A case further back asks only when nobody ahead has left
      // for twice as long: with more such files than the limit, no case is
      // ever next in line.
      if (ahead.length < fewest) [fewest, fewestSince] = [ahead.length, now];
      const unknown = ahead.filter((p) => !owners.has(p.name));
      const due = ahead.length === limit ? now - since >= OWNER_CHECK_MS : now - fewestSince >= 2 * OWNER_CHECK_MS;
      if (due && unknown.length && now >= nextCheck) {
        nextCheck = now + OWNER_CHECK_MS;
        const started = await startTimes(unknown.map((p) => p.pid));
        for (const p of unknown) {
          const start = started.get(p.pid);
          const made = fs.statSync(path.join(QUEUE_DIR, p.name), { throwIfNoEntry: false })?.mtimeMs;
          if (start === undefined || made === undefined) continue;
          if (start > made + CLOCK_MARGIN_MS) removePlace(p.name);
          else owners.add(p.name);
        }
        continue;
      }
      await pause(LOOK_MS * (0.75 + Math.random() / 2));
    }
  } catch (e) {
    if (mine) await givePlaceBack(mine.name);
    throw e;
  }
}

// When each of these processes started, in ms. One it can't tell is left out.
async function startTimes(pids: number[]): Promise<Map<number, number>> {
  const run = async (cmd: string, args: string[], env = process.env) => {
    try {
      return (await promisify(execFile)(cmd, args, { encoding: "utf8", windowsHide: true, timeout: LOOKUP_MS, env })).stdout;
    } catch {
      return "";
    }
  };
  const found = new Map<number, number>();
  const note = (pid: number, time: string) => {
    const ms = Date.parse(time.trim());
    if (!Number.isNaN(ms)) found.set(pid, ms);
  };
  const ids = [...new Set(pids)];
  if (process.platform === "win32") {
    const cmd = `Get-CimInstance Win32_Process -Filter '${ids.map((p) => `ProcessId=${p}`).join(" OR ")}' | Where-Object CreationDate | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }`;
    for (const line of (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd])).split(/\r?\n/)) {
      const [pid, time = ""] = line.split("\t");
      note(Number(pid), time);
    }
  } else for (const pid of ids) note(pid, await run("ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, LC_ALL: "C" }));
  return found;
}

// Says `text` once in a run, whichever worker comes first: that one makes the
// file `mark` in the output folder, which is emptied when a run starts.
function warnOnce(testInfo: TestInfo, mark: string, text: string): void {
  try {
    fs.mkdirSync(testInfo.project.outputDir, { recursive: true });
    fs.writeFileSync(path.join(testInfo.project.outputDir, mark), text, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
  }
  console.warn(text);
}

// The host name in a URL, without brackets, or "".
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}
// What a request to `url` (relative to `baseURL`) names: its host and port.
function urlSeen(url: string | undefined, baseURL: string | undefined, seen: "request" | "websocket" = "request"): Seen | null {
  try {
    const u = new URL(String(url), baseURL);
    if (!["http:", "https:", "ws:", "wss:"].includes(u.protocol)) return null;
    const secure = u.protocol === "https:" || u.protocol === "wss:";
    return { address: null, host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port || (secure ? 443 : 80)), seen };
  } catch {
    return null;
  }
}

// An IP address for comparing: no brackets or zone, lower case, an
// IPv4-mapped IPv6 address as its IPv4 (as app-check.mjs's normalAddress).
function normalAddress(a: string): string {
  const s = String(a ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "")
    .toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped ? mapped[1] : s;
}
// Whether `address` is this machine's: a loopback address, or one of its
// network interfaces'.
function isLocalAddress(address: string): boolean {
  const a = normalAddress(address);
  if (/^127\./.test(a) || a === "::1") return true;
  return Object.values(os.networkInterfaces()).some((list) => (list ?? []).some((i) => normalAddress(i.address) === a));
}
async function isLocal(s: Seen): Promise<boolean> {
  if (s.address) return isLocalAddress(s.address);
  if (s.host === "localhost" || net.isIP(s.host)) return s.host === "localhost" || isLocalAddress(s.host);
  try {
    const all = await dns.promises.lookup(s.host, { all: true });
    return all.some((r) => isLocalAddress(r.address));
  } catch {
    return false;
  }
}

// The processes listening on TCP `port` on this machine, as app-check.mjs's
// listenersOn finds them: { listeners: [{ pid, name, started, addresses }] }
// (started: an ISO time or null) or { error }.
export type Listener = { pid: number; name: string; started: string | null; addresses: string[] };
type Found = { listeners: Listener[] } | { error: string };
// How long one command of a lookup may take: well under Playwright's 30 s
// test timeout. ACCEPTANCE_LOOKUP_MS overrides it (the kit's tests use it).
const LOOKUP_MS = Math.max(1, Number(process.env.ACCEPTANCE_LOOKUP_MS ?? 8000) || 8000);
const iso = (t: string): string | null => {
  const ms = Date.parse(t);
  return t && !Number.isNaN(ms) ? new Date(ms).toISOString() : null;
};
export function listenersOn(port: number): Found {
  if (process.platform === "win32") return windowsListenersOn([port]).get(port)!;
  const byPid = new Map<number, Set<string>>();
  const add = (pid: number, address: string | null) => {
    if (!byPid.has(pid)) byPid.set(pid, new Set());
    if (address) byPid.get(pid)!.add(normalAddress(address));
  };
  const hostPart = (local: string) => local.replace(/:\d+$/, "");
  const lsof = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], { encoding: "utf8", timeout: LOOKUP_MS });
  if (!lsof.error && (lsof.status === 0 || (lsof.status === 1 && !String(lsof.stdout).trim() && !String(lsof.stderr).trim()))) {
    let pid: number | null = null;
    for (const line of String(lsof.stdout).split(/\r?\n/)) {
      if (line.startsWith("p")) add((pid = Number(line.slice(1))), null);
      else if (line.startsWith("n") && pid !== null) add(pid, hostPart(line.slice(1)));
    }
  } else {
    const ss = spawnSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8", timeout: LOOKUP_MS });
    if (ss.error || ss.status !== 0) return { error: "neither lsof nor ss could list the processes listening on it" };
    for (const line of String(ss.stdout).split(/\r?\n/).filter((l) => l.trim())) {
      const local = line.trim().split(/\s+/)[3] ?? "";
      for (const m of line.matchAll(/pid=(\d+)/g)) add(Number(m[1]), hostPart(local));
    }
  }
  return {
    listeners: [...byPid].map(([pid, addresses]) => {
      const comm = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: LOOKUP_MS });
      const start = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: LOOKUP_MS, env: { ...process.env, LC_ALL: "C" } });
      return {
        pid,
        name: comm.status === 0 && String(comm.stdout).trim() ? path.basename(String(comm.stdout).trim()) : "(unknown)",
        started: start.status === 0 ? iso(String(start.stdout).trim()) : null,
        addresses: [...addresses],
      };
    }),
  };
}

// listenersOn for several ports in one PowerShell call: starting PowerShell
// is most of what a lookup costs.
function windowsListenersOn(ports: number[]): Map<number, Found> {
  const cmd = `$c = Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter '(${ports.map((p) => `LocalPort=${p}`).join(" OR ")}) AND State=2' -ErrorAction Stop; if ($c) { $all = @{}; foreach ($p in Get-CimInstance Win32_Process -Filter (@($c | ForEach-Object { 'ProcessId=' + $_.OwningProcess } | Sort-Object -Unique) -join ' OR ')) { $all[[string]$p.ProcessId] = $p }; foreach ($g in @($c | Group-Object -Property LocalPort, OwningProcess)) { $id = [string]$g.Group[0].OwningProcess; $a = (@($g.Group | ForEach-Object { [string]$_.LocalAddress }) | Sort-Object -Unique) -join ','; $p = $all[$id]; $n = ''; $t = ''; if ($p) { $n = $p.Name; $t = $p.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }; [string]$g.Group[0].LocalPort + [char]9 + $id + [char]9 + $n + [char]9 + $t + [char]9 + $a } }`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true, timeout: LOOKUP_MS });
  if (r.status !== 0) {
    const error = `listing the listening TCP connections (MSFT_NetTCPConnection) failed: ${r.error?.code === "ETIMEDOUT" ? `it took over ${LOOKUP_MS / 1000} seconds` : ""}${String(r.stderr ?? "").trim().split(/\r?\n/)[0] || r.error?.message || `exit ${r.status}`}`;
    return new Map(ports.map((p) => [p, { error }]));
  }
  const listeners = new Map<number, Listener[]>(ports.map((p) => [p, []]));
  for (const line of String(r.stdout).split(/\r?\n/).filter((l) => l.trim())) {
    const [port, pid, name, t, a = ""] = line.split("\t");
    listeners.get(Number(port))?.push({ pid: Number(pid), name: name || "(unknown)", started: iso(t), addresses: a.trim().split(",").filter(Boolean).map(normalAddress) });
  }
  return new Map([...listeners].map(([port, found]) => [port, { listeners: found }]));
}

// netstat's listening lines (address and process id) for each port, as one
// string to compare. No entry for a port with none, and none at all when
// netstat fails. A listening line is known by its foreign address: Windows
// translates the state's name.
function netstatListening(): Map<number, string> {
  const r = spawnSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true, timeout: LOOKUP_MS });
  const byPort = new Map<number, string[]>();
  for (const line of r.status === 0 ? r.stdout.split(/\r?\n/) : []) {
    const [proto, local, foreign] = line.trim().split(/\s+/);
    if (proto !== "TCP" || (foreign !== "0.0.0.0:0" && foreign !== "[::]:0")) continue;
    const port = Number(local.slice(local.lastIndexOf(":") + 1));
    byPort.set(port, [...(byPort.get(port) ?? []), line]);
  }
  return new Map([...byPort].map(([port, lines]) => [port, lines.sort().join("\n")]));
}

// Windows: each port's last answer in this worker, with what netstat showed
// just before that lookup. Before, not after: a process that changed while
// the lookup ran then shows as a difference the next time, unless it changed
// back: so only an answer naming the processes netstat showed is kept.
const kept = new Map<number, { shown: string; found: Found }>();
function namesThoseShown(listeners: Listener[], shown: string): boolean {
  const pids = new Set(shown.split("\n").map((line) => Number(line.trim().split(/\s+/).pop())));
  return listeners.length === pids.size && listeners.every((l) => pids.has(l.pid));
}
// The processes listening on each of `ports` now.
function lookUp(ports: number[]): Map<number, Found> {
  if (process.platform !== "win32") return new Map(ports.map((p) => [p, listenersOn(p)]));
  if (!ports.length) return new Map();
  const shown = netstatListening();
  const changed = ports.filter((p) => !shown.has(p) || kept.get(p)?.shown !== shown.get(p));
  const fresh = changed.length ? windowsListenersOn(changed) : new Map<number, Found>();
  for (const [port, found] of fresh) {
    // Not one that failed, or couldn't read when a process started.
    const lines = shown.get(port);
    if (lines && "listeners" in found && found.listeners.every((l) => l.started) && namesThoseShown(found.listeners, lines)) kept.set(port, { shown: lines, found });
    else kept.delete(port);
  }
  return new Map(ports.map((p) => [p, fresh.get(p) ?? kept.get(p)!.found]));
}

// The process that answered on `port` at `address` (null: not known), out of
// those `found` listening there, as { process }, { processes } (more than
// one could have) or { error }.
function whoAnswered(found: Found, { port, address, host }: Seen): Pick<Server, "process" | "processes" | "error"> {
  if ("error" in found) return { error: `can't list the processes listening on port ${port}: ${found.error}` };
  const proc = (l: Listener): Proc => ({ pid: l.pid, name: l.name, started: l.started });
  let candidates = found.listeners;
  if (address) {
    const a = normalAddress(address);
    const exact = found.listeners.filter((l) => l.addresses.includes(a));
    candidates = exact.length
      ? exact
      : found.listeners.filter((l) => l.addresses.some((x) => x === "*" || x === "::" || (x === "0.0.0.0" && !a.includes(":"))));
  }
  if (!candidates.length) return { error: `nothing was listening on port ${port} for ${address ?? host} when the test ended` };
  return candidates.length === 1 ? { process: proc(candidates[0]) } : { processes: candidates.map(proc) };
}

// The app the test checked: its base URL and every server that answered
// (see `app` above).
async function appRecord(testInfo: TestInfo, record: Record): Promise<{ baseURL: string | null; servers: Server[] }> {
  const baseURL = testInfo.project.use.baseURL ?? null;
  let seen = (await Promise.all(record.seen)).filter((s): s is Seen => !!s);
  if (!seen.length && baseURL) {
    const c = await connectTo(baseURL);
    if (c) seen = [c];
  }
  const servers: Server[] = [];
  const keys = new Set<string>();
  for (const s of seen) {
    const key = `${s.address ?? `host ${s.host}`}|${s.port}`;
    if (keys.has(key)) continue;
    keys.add(key);
    servers.push({ ...s, local: await isLocal(s) });
  }
  const found = lookUp([...new Set(servers.filter((s) => s.local).map((s) => s.port))]);
  return { baseURL, servers: servers.map((s) => (s.local ? { ...s, ...whoAnswered(found.get(s.port)!, s) } : s)) };
}

// The server one connection to `url`'s host and port reaches, or null.
function connectTo(url: string): Promise<Seen | null> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return resolve(null);
    }
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const socket = net.connect({ host, port });
    const done = (s: Seen | null) => {
      socket.destroy();
      resolve(s);
    };
    socket.setTimeout(5000, () => done(null));
    socket.once("connect", () => done({ address: socket.remoteAddress ?? null, host, port: socket.remotePort ?? port, seen: "connection" }));
    socket.once("error", () => done(null));
  });
}

// Runs `fn` as the step `label`, with the banner shown on `page`.
export async function ac<T>(page: Page, label: string, fn: () => Promise<T> | T): Promise<T> {
  const info = test.info();
  const record = records.get(info);
  if (!record) throw new Error('ac() needs the kit\'s test: import { test, expect, ac } from "../_kit/ac" instead of "@playwright/test".');
  const state = watch(page);
  record.firstPage ??= page;
  return test.step(label, async () => {
    const step: Step = { label, startMs: Date.now() - state.videoStart, endMs: null, status: "running" };
    record.steps.push(step);
    state.label = label;
    await banner(page, label, false);
    if (HOLD_MS) await page.waitForTimeout(HOLD_MS);
    // An expect.soft that fails doesn't throw: it adds to the test's errors.
    const errorsBefore = info.errors.length;
    try {
      const out = await fn();
      const soft = info.errors.slice(errorsBefore);
      if (soft.length) {
        step.status = "failed";
        step.error = soft.map(firstLine).join("; ");
        await banner(page, `FAILED  ${label}`, true);
      } else step.status = "passed";
      return out;
    } catch (e) {
      step.status = "failed";
      step.error = [...info.errors.slice(errorsBefore).map(firstLine), firstLine(e)].join("; ");
      await banner(page, `FAILED  ${label}`, true);
      throw e;
    } finally {
      step.endMs = Date.now() - state.videoStart;
      state.label = null;
      if (step.status === "passed") await banner(page, null, false);
    }
  });
}

// The page's state, set up the first time it's seen: when its video started,
// and the banner to put back after each navigation.
function watch(page: Page): PageState {
  let state = pages.get(page);
  if (!state) {
    const s: PageState = { videoStart: Date.now(), label: null };
    pages.set(page, s);
    page.on("domcontentloaded", () => {
      if (s.label) void banner(page, s.label, false);
    });
    state = s;
  }
  return state;
}

// Shows `text` in the banner (red when `failed`), or removes it when `text`
// is null. Never throws: a page that's closing or navigating just has no
// banner for that moment.
async function banner(page: Page, text: string | null, failed: boolean): Promise<void> {
  try {
    await page.evaluate(
      async ([tag, text, failed]) => {
        for (const old of Array.from(document.getElementsByTagName(tag))) old.remove();
        if (text === null) return;
        const host = document.createElement(tag);
        host.setAttribute("aria-hidden", "true");
        // Styles through the CSSOM, which a page's CSP doesn't block.
        host.style.cssText =
          "all: initial; position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483647; pointer-events: none; display: block;";
        const root = host.attachShadow({ mode: "closed" });
        const bar = document.createElement("div");
        bar.textContent = text;
        bar.style.cssText = [
          "pointer-events: none",
          "box-sizing: border-box",
          "width: 100%",
          "padding: 10px 16px",
          "font: 600 18px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
          "color: #fff",
          `background: ${failed ? "rgba(179, 38, 30, 0.92)" : "rgba(20, 20, 28, 0.85)"}`,
          `border-top: 4px solid ${failed ? "#ff8a80" : "#7cb7ff"}`,
          "white-space: nowrap",
          "overflow: hidden",
          "text-overflow: ellipsis",
        ].join(";");
        root.append(bar);
        document.documentElement.append(host);
        // Wait for it to be painted, so the recording has it.
        await new Promise<void>((r) => {
          requestAnimationFrame(() => requestAnimationFrame(() => r()));
          setTimeout(r, 100);
        });
      },
      [HOST_TAG, text, failed] as const,
    );
  } catch {}
}

// The commit the repo's checkout is at, and whether it has uncommitted
// changes (the library's own output aside): { commit: null, dirty: null }
// outside a git repo.
let checkout: { commit: string | null; dirty: boolean | null } | undefined;
function readCheckout(dir: string): { commit: string | null; dirty: boolean | null } {
  if (checkout) return checkout;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const top = git("rev-parse", "--show-toplevel");
    const commit = git("-C", top, "rev-parse", "HEAD");
    const status = git("-C", top, "status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude)acceptance/.results");
    checkout = { commit, dirty: status !== "" };
  } catch {
    checkout = { commit: null, dirty: null };
  }
  return checkout;
}

const firstLine = (e: unknown): string =>
  String((e as { message?: unknown })?.message ?? e)
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .find((l) => l.trim()) ?? "";

function writeResults(testInfo: TestInfo, record: Record, app: { baseURL: string | null; servers: Server[] }): void {
  const file = testInfo.outputPath(RESULTS);
  const dir = path.dirname(file);
  const posix = (p: string) => p.split(path.sep).join("/");
  const videos = testInfo.attachments.filter((a) => a.name === "video" && a.path).map((a) => a.path as string);
  // The first page's video, as the runner saved it; null when there's no
  // such file (no page, or video off).
  const video = [...videos, path.join(dir, "video.webm")].find((v) => fs.existsSync(v)) ?? null;
  const state = record.firstPage ? pages.get(record.firstPage) : undefined;
  const result = {
    title: testInfo.title,
    titlePath: testInfo.titlePath,
    file: posix(path.relative(testInfo.config.rootDir, testInfo.file)),
    tags: testInfo.tags,
    status: testInfo.status,
    ...(testInfo.error ? { error: firstLine(testInfo.error) } : {}),
    retry: testInfo.retry,
    startedAt: new Date(record.startedAt).toISOString(),
    videoStartedAt: state ? new Date(state.videoStart).toISOString() : null,
    video: video ? posix(path.relative(dir, video)) : null,
    ...readCheckout(testInfo.config.rootDir),
    app,
    steps: record.steps.map((s) => ({ ...s, status: s.status === "running" ? "interrupted" : s.status })),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
}
