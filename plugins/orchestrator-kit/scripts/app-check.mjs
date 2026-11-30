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
//     worktree. HEAD last moved at the time of the worktree's newest HEAD
//     reflog entry (`git reflog -1 --date=unix`, to the second; not the
//     commit's date, which a pull or cherry-pick can leave in the past).
// The listener comes from MSFT_NetTCPConnection (the CIM class
// Get-NetTCPConnection reads, queried directly: four times faster) through
// powershell.exe on Windows, and from `lsof -nP -iTCP:<port> -sTCP:LISTEN -t` elsewhere (`ss
// -ltnp` on a Linux without lsof); its start time from Win32_Process's
// CreationDate on Windows (to the millisecond), and from `ps -o lstart= -p
// <pid>` elsewhere (to the second). The messages name the process and its
// pid, so a proxy in front of the app (Docker's, say) is recognisable.
import { spawnSync } from "node:child_process";
import path from "node:path";

const firstLine = (s) => String(s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

// What the messages say, for each command: who checks, what to do once the
// app is fixed, and what to add to "started before the latest commit". The
// build's results must come from the app as it runs now, so after a restart
// the ticket's cases run again before the build.
export const REVERIFY_WORDS = { checker: "re-verifying", next: "re-verify", stale: "" };
export const BUILD_WORDS = {
  checker: "the build",
  next: "run the ticket's acceptance cases against it again, then build again",
  stale: " (every commit counts, a commit of acceptance/ too)",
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

// The latest moment a process read as started at `started` (a Date) may
// really have started, in ms: the time itself on Windows, the end of its
// second elsewhere (ps gives whole seconds).
export const latestStart = (started) => (process.platform === "win32" ? started.getTime() : Math.floor(started.getTime() / 1000) * 1000 + 999);

// When HEAD last moved in `worktree` (unix seconds), from its newest HEAD
// reflog entry, or null.
export function headMovedAt(worktree) {
  const r = spawnSync("git", ["reflog", "-1", "--format=%gd", "--date=unix", "HEAD"], { cwd: worktree, encoding: "utf8" });
  const m = /@\{(\d+)\}/.exec(r.stdout ?? "");
  return r.status === 0 && m ? Number(m[1]) : null;
}

// The names this machine goes by in a URL.
export const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// The TCP port an http(s) URL names.
export const portOf = (url) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

// The processes listening on TCP `port` on this machine:
// { listeners: [{ pid, name, started }] } (started: a Date, or null when it
// can't be read), or { error } when that can't be found out. Windows:
// MSFT_NetTCPConnection's listening connections (State 2, Listen) through
// powershell.exe; elsewhere lsof, or ss on a Linux without lsof.
export function listenersOn(port) {
  if (process.platform === "win32") {
    const cmd = `$c = Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort=${port} AND State=2' -ErrorAction Stop; foreach ($id in @($c | Select-Object -ExpandProperty OwningProcess -Unique)) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); $n = ''; $t = ''; if ($p) { $n = $p.Name; $t = $p.CreationDate.ToUniversalTime().ToString('yyyy-MM-dd''T''HH:mm:ss.fff') + 'Z' }; [string]$id + [char]9 + $n + [char]9 + $t }`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", windowsHide: true, timeout: 60000 });
    if (r.status !== 0) return { error: `listing the listening TCP connections (MSFT_NetTCPConnection) failed: ${firstLine(r.stderr) || r.error?.message || `exit ${r.status}`}` };
    const listeners = r.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        const [pid, name, t] = l.split("\t");
        const ms = Date.parse(t);
        return { pid: Number(pid), name: name || "(unknown)", started: t && !Number.isNaN(ms) ? new Date(ms) : null };
      });
    return { listeners };
  }
  let pids;
  const lsof = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 60000 });
  if (!lsof.error && (lsof.status === 0 || (lsof.status === 1 && !lsof.stdout.trim() && !lsof.stderr.trim()))) pids = lsof.stdout.split(/\s+/).filter(Boolean).map(Number);
  else {
    const ss = spawnSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8", timeout: 60000 });
    if (ss.error || ss.status !== 0) return { error: "neither lsof nor ss could list the processes listening on it" };
    pids = [...ss.stdout.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
  }
  const listeners = [...new Set(pids)].map((pid) => {
    const comm = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 30000 });
    return { pid, name: comm.status === 0 && comm.stdout.trim() ? path.basename(comm.stdout.trim()) : "(unknown)", started: processStart(pid) };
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
  if (Math.floor(app.started.getTime() / 1000) <= moved) return `the app at ${url} (${named(app)}) was started before the latest commit${stale}; restart it from the worktree, then ${next}`;
  return null;
}

// The whole check for the app at `url` and the worktree: { problem, app }.
// problem is appProblem's answer; app the one process listening (with its
// start time) when there is no problem, else null. The port is only looked
// up for a URL on this machine.
export function checkApp(url, worktree, words = REVERIFY_WORDS) {
  let u = null;
  try {
    u = new URL(url);
  } catch {}
  const found = u && LOCAL_HOSTS.includes(u.hostname) ? listenersOn(portOf(u)) : { listeners: [] };
  const problem = appProblem({ url, found, moved: headMovedAt(worktree), words });
  return { problem, app: problem ? null : found.listeners[0] };
}
