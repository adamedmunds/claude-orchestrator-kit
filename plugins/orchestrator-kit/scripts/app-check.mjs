// Whether the app at a URL can be trusted to run the worktree's HEAD: shared
// by `orchestrator-kit-reverify` (before it re-runs anything) and
// `orchestrator-kit-evidence build` (before it writes evidence from
// acceptance results). An app started before the latest commit may still
// run the old code, and its passes would be recorded as passes at HEAD.
//
// The app passes when:
//   - its URL is on this machine (localhost, 127.0.0.1 or [::1]);
//   - exactly one process is listening on its port (none, or more than one,
//     fails), and that process's start time can be read;
//   - that process started in a later second than HEAD last moved in the
//     worktree. HEAD last moved at the latest of: the time of the worktree's
//     newest HEAD reflog entry (`git reflog -1 --date=unix`, to the second;
//     not the commit's date, which a pull or cherry-pick can leave in the
//     past), and when the files git writes as HEAD or its branch moves were
//     last written: the worktree's logs/HEAD, and the branch's reflog and
//     loose ref (`git rev-parse --git-path`). The files catch a reflog entry
//     back-dated with GIT_COMMITTER_DATE, and the branch moved from another
//     checkout (`git update-ref` in the main repo). They also catch git
//     housekeeping that rewrites those files without moving HEAD (gc,
//     reflog expire): the app then needs a restart too. In a repo whose refs
//     are kept in reftable those files don't exist, and only the reflog's own
//     time counts.
// The listener comes from MSFT_NetTCPConnection (the CIM class
// Get-NetTCPConnection reads, queried directly: four times faster) through
// powershell.exe on Windows, and from `lsof -nP -iTCP:<port> -sTCP:LISTEN
// -Fpn` elsewhere (`ss -ltnp` on a Linux without lsof), with the local
// addresses it listens on; its start time from Win32_Process's CreationDate
// on Windows (to the millisecond), and from `ps -o lstart= -p <pid>`
// elsewhere (to the second). The messages name the process and its pid, so
// a proxy in front of the app (Docker's, say) is recognisable.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const firstLine = (s) => String(s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

// What the messages say, for each command: who checks, what to do once the
// app is fixed, and what to add to "started before the latest commit". The
// build's results must come from the app as it runs now, so after a restart
// the ticket's cases run again before the build. `library` is what to do about
// a whole-library run that can't be used: --whole-library refuses a draft that
// hasn't been built from, so the build comes first, without that run.
export const REVERIFY_WORDS = { checker: "re-verifying", next: "re-verify", stale: "", library: "the whole library has to run again (orchestrator-kit-reverify --whole-library)" };
export const BUILD_WORDS = {
  checker: "the build",
  next: "run the ticket's acceptance cases against it again, then build again",
  stale: "; every commit counts, a commit of acceptance/ too",
  library: `build without --library, then ${REVERIFY_WORDS.library}`,
};

// When process `pid` started (a Date), or null when it isn't running or that
// can't be read. ps on macOS and Linux; Win32_Process through PowerShell on
// Windows.
export function processStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return null;
  }
  let text;
  if (process.platform === "win32") {
    const cmd = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    text = r.status === 0 ? r.stdout.trim() : "";
  } else {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 30000, env: { ...process.env, LC_ALL: "C" } });
    text = r.status === 0 ? r.stdout.trim() : "";
  }
  const t = Date.parse(text);
  return text && !Number.isNaN(t) ? new Date(t) : null;
}

// The latest and earliest moments a process read as started at `started` (a
// Date) may really have started, in ms: the time itself on Windows; the end,
// or the start, of its second elsewhere (ps gives whole seconds).
export const latestStart = (started) => (process.platform === "win32" ? started.getTime() : Math.floor(started.getTime() / 1000) * 1000 + 999);
export const earliestStart = (started) => (process.platform === "win32" ? started.getTime() : Math.floor(started.getTime() / 1000) * 1000);

// When HEAD last moved in `worktree` (unix seconds), or null when it has no
// HEAD reflog: the latest of its newest HEAD reflog entry's time and when
// logs/HEAD, the branch's reflog and the branch's loose ref file were last
// written (whichever of them exist).
export function headMovedAt(worktree) {
  const run = (args) => spawnSync("git", args, { cwd: worktree, encoding: "utf8" });
  const r = run(["reflog", "-1", "--format=%gd", "--date=unix", "HEAD"]);
  const m = /@\{(\d+)\}/.exec(r.stdout ?? "");
  if (r.status !== 0 || !m) return null;
  const ref = run(["symbolic-ref", "-q", "HEAD"]);
  const branch = ref.status === 0 ? ref.stdout.trim() : "";
  const names = ["logs/HEAD", ...(branch ? [`logs/${branch}`, branch] : [])];
  const where = run(["rev-parse", ...names.flatMap((n) => ["--git-path", n])]);
  const files = where.status === 0 ? where.stdout.split(/\r?\n/).filter(Boolean).map((p) => path.resolve(worktree, p)) : [];
  let moved = Number(m[1]);
  for (const file of files) {
    try {
      moved = Math.max(moved, Math.floor(fs.statSync(file).mtimeMs / 1000));
    } catch {}
  }
  return moved;
}

// The names this machine goes by in a URL.
export const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// The TCP port an http(s) URL names.
export const portOf = (url) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

// An IP address as Windows, lsof, ss or a browser writes it, for comparing:
// no brackets or zone, lower case, an IPv4-mapped IPv6 address as its IPv4.
export function normalAddress(a) {
  const s = String(a ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "")
    .toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped ? mapped[1] : s;
}
// The processes listening on TCP `port` on this machine:
// { listeners: [{ pid, name, started, addresses }] } (started: a Date, or
// null when it can't be read; addresses: the local addresses it listens on,
// as normalAddress gives them), or { error } when that can't be found out.
// Windows: MSFT_NetTCPConnection's listening connections (State 2, Listen)
// through powershell.exe; elsewhere lsof, or ss on a Linux without lsof.
export function listenersOn(port) {
  if (process.platform === "win32") {
    const cmd = `$c = Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort=${port} AND State=2' -ErrorAction Stop; if ($c) { foreach ($g in @($c | Group-Object -Property OwningProcess)) { $id = $g.Name; $a = (@($g.Group | ForEach-Object { [string]$_.LocalAddress }) | Sort-Object -Unique) -join ','; $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); $n = ''; $t = ''; if ($p) { $n = $p.Name; $t = $p.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }; [string]$id + [char]9 + $n + [char]9 + $t + [char]9 + $a } }`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true, timeout: 60000 });
    if (r.status !== 0) return { error: `listing the listening TCP connections (MSFT_NetTCPConnection) failed: ${firstLine(r.stderr) || r.error?.message || `exit ${r.status}`}` };
    const listeners = r.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        const [pid, name, t, a = ""] = l.split("\t");
        const ms = Date.parse(t);
        return { pid: Number(pid), name: name || "(unknown)", started: t && !Number.isNaN(ms) ? new Date(ms) : null, addresses: a.trim().split(",").filter(Boolean).map(normalAddress) };
      });
    return { listeners };
  }
  // pid -> the local addresses it listens on.
  const byPid = new Map();
  const add = (pid, address) => {
    if (!byPid.has(pid)) byPid.set(pid, new Set());
    if (address) byPid.get(pid).add(normalAddress(address));
  };
  // "127.0.0.1:3000", "[::1]:3000", "*:3000" -> the address.
  const hostOf = (local) => local.replace(/:\d+$/, "");
  const lsof = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], { encoding: "utf8", timeout: 60000 });
  if (!lsof.error && (lsof.status === 0 || (lsof.status === 1 && !lsof.stdout.trim() && !lsof.stderr.trim()))) {
    let pid = null;
    for (const line of lsof.stdout.split(/\r?\n/)) {
      if (line.startsWith("p")) add((pid = Number(line.slice(1))), null);
      else if (line.startsWith("n") && pid !== null) add(pid, hostOf(line.slice(1)));
    }
  } else {
    const ss = spawnSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8", timeout: 60000 });
    if (ss.error || ss.status !== 0) return { error: "neither lsof nor ss could list the processes listening on it" };
    for (const line of ss.stdout.split(/\r?\n/).filter((l) => l.trim())) {
      const local = line.trim().split(/\s+/)[3] ?? "";
      for (const m of line.matchAll(/pid=(\d+)/g)) add(Number(m[1]), hostOf(local));
    }
  }
  const listeners = [...byPid].map(([pid, addresses]) => {
    const comm = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 30000 });
    return { pid, name: comm.status === 0 && comm.stdout.trim() ? path.basename(comm.stdout.trim()) : "(unknown)", started: processStart(pid), addresses: [...addresses] };
  });
  return { listeners };
}

// The app's process, as the messages name it.
export const named = (l) => `${l.name}, pid ${l.pid}`;

// Why the app at `url` can't be trusted to run HEAD's code, or null. It
// must be on this machine, exactly one process must be listening on its
// port, and that process must have started in a later second than HEAD
// last moved (`moved`, unix seconds; the reflog is to the second).
// `found` is listenersOn's answer for the port; `words` says who checks and
// what to do next (REVERIFY_WORDS or BUILD_WORDS).
export function appProblem({ url, found, moved, words = REVERIFY_WORDS }) {
  const { checker, next, stale = "" } = words;
  let u;
  try {
    u = new URL(url);
  } catch {
    return `${url} isn't a URL`;
  }
  if (!LOCAL_HOSTS.includes(u.hostname))
    return `--app-url must be the ticket's app on this machine (localhost, 127.0.0.1 or [::1]), not ${u.hostname}: ${checker} checks that the app listening there started after the latest commit`;
  const port = portOf(u);
  if (found.error) return `can't tell which process is listening on port ${port} (${found.error}), so can't tell whether the app at ${url} runs the latest commit`;
  if (!found.listeners.length) return `nothing is listening on port ${port} (${url}): start the ticket's app from the worktree, then ${next}`;
  if (found.listeners.length > 1)
    return `more than one process is listening on port ${port} (${found.listeners.map(named).join("; ")}), so it isn't clear which runs the app at ${url}: stop the others, restart the app from the worktree, then ${next}`;
  const [app] = found.listeners;
  if (moved === null) return `can't tell when HEAD last moved in the worktree (no HEAD reflog), so can't tell whether the app at ${url} (${named(app)}) runs the latest commit`;
  if (app.started === null) return `can't read when the process listening on port ${port} (${named(app)}) started, so can't tell whether it runs the latest commit`;
  if (Math.floor(app.started.getTime() / 1000) <= moved)
    return `the app at ${url} (${named(app)}) was started before HEAD's log was last written (a commit, or git housekeeping such as gc${stale}); restart it from the worktree, then ${next}`;
  return null;
}

// The whole check for the app at `url` and the worktree: { problem, app }.
// problem is appProblem's answer; app the one process listening (with its
// start time and addresses) when there is no problem, else null. The port
// is only looked up for a URL on this machine.
export function checkApp(url, worktree, words = REVERIFY_WORDS) {
  let u = null;
  try {
    u = new URL(url);
  } catch {}
  const found = u && LOCAL_HOSTS.includes(u.hostname) ? listenersOn(portOf(u)) : { listeners: [] };
  const problem = appProblem({ url, found, moved: headMovedAt(worktree), words });
  return { problem, app: problem ? null : found.listeners[0] };
}
