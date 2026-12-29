// A ticket's status file, <notes folder>/runs/<ticket>-<slug>/status.json:
// where the ticket is, who has it, and what it waits for. There is one file
// per ticket, so tickets in flight at once never write to the same one.
// orchestrator-kit-status writes them (status.mjs), `orchestrator-kit-wt add`
// starts them, board.md is generated from them, and the factory view reads
// them (factory-state.mjs).
//
// {
//   "version": 1,
//   "ticket": "ABC-123", "title": "Refund part of a payment",
//   "step": "build",            one of STEPS
//   "by": "builder",            who has it, one of WORKERS
//   "part": 2, "parts": 4,      the part being built, of how many (or null)
//   "note": null,               words for this state instead of the usual ones
//   "waiting": { "ask", "todo": [], "detail", "since" },   for the owner, or null
//   "blocked": { "on", "since" },                 for something else, or null
//   "branch", "worktree", "base", "port", "pr",   each may be null
//   "holds": ["migration-slot"],                  shared things, from HOLDS
//   "session": "<Claude Code session id>",        whose files show activity
//   "history": [{ "at", "step", "by", "state", "label" }],   oldest first
//   "updatedAt": "<ISO time>"
// }
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, configPath, findConfigRoot, loadConfig } from "../hooks/config.mjs";
import { mainRoot } from "../hooks/worktrees.mjs";
import { findLink, io, isObject, LinkError, safeWrite } from "./kit-lib.mjs";

export const STATUS_FILE = "status.json";
export const BOARD_FILE = "board.md";
export const NOTES_FILE = "board-notes.md";
export const STEPS = ["queued", "agree", "plan", "build", "test", "review", "check", "pr", "merged", "dropped"];
// The steps of a ticket in flight, in order: step 1 of 7 is "agree".
export const LIVE = STEPS.slice(1, 8);
const ENDED = ["merged", "dropped"];
export const WORKERS = ["lead", "builder", "tester", "reviewer"];
export const HOLDS = ["migration-slot", "default-port"];
export const ASK_MAX = 80;

// Who has a ticket when its step starts.
const STARTS_WITH = { queued: "lead", agree: "lead", plan: "lead", build: "builder", test: "tester", review: "reviewer", check: "lead", pr: "lead" };

export class StatusError extends Error {}

// --- the repo ----------------------------------------------------------------

// { main, config, runs } for the kit repo `from` is in; throws StatusError
// when it isn't one.
export function kitRepo(from) {
  const main = mainRoot(from);
  if (!main) throw new StatusError("Not inside a git repo.");
  let config;
  try {
    const root = findConfigRoot(from);
    config = root ? (loadConfig(main) ?? loadConfig(root)) : null;
  } catch (e) {
    if (e instanceof ConfigError) throw new StatusError(e.message);
    throw e;
  }
  if (!config) throw new StatusError(`This repo isn't set up for the orchestrator kit: there's no ${configPath(main)}.`);
  return { main, config, runs: path.join(main, config.notesDir, "runs") };
}

// How many tickets may be in flight at once: { limit, own }. `own` is the
// number /agent-limit set, or null when the repo's maxTickets counts. It is in
// the git settings of this copy of the repo: how much runs at once depends on
// the computer, and a change there leaves nothing to commit.
const LIMIT = "orchestrator-kit.agent-limit";
const gitConfig = (main, ...args) => spawnSync("git", ["config", "--local", ...args], { cwd: main, encoding: "utf8" });
export function limitOf({ main, config }) {
  const set = (gitConfig(main, "--get", LIMIT).stdout ?? "").trim();
  const own = /^[1-9]\d{0,2}$/.test(set) ? Number(set) : null;
  return { limit: own ?? config.maxTickets, own };
}
export function setLimit({ main }, limit) {
  const r = limit === null ? gitConfig(main, "--unset-all", LIMIT) : gitConfig(main, "--replace-all", LIMIT, String(limit));
  if (r.status !== 0 && !(limit === null && r.status === 5)) throw new StatusError(`Git couldn't save the limit: ${(r.stderr || r.error?.message || "it didn't say why").trim()}`); // 5: there was none
}
export const inFlight = ({ runs }) => readAll(runs).tickets.filter((t) => LIVE.includes(t.status.step)).length;

// The ticket key a run folder's name starts with ("abc-123" for
// "abc-123-part-refunds"), or null.
export function ticketOf(run, pattern) {
  const words = run.toLowerCase().split("-");
  const re = new RegExp(pattern);
  for (let n = 1; n <= words.length; n++) if (re.test(words.slice(0, n).join("-"))) return words.slice(0, n).join("-");
  return null;
}

const slugOf = (title) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "");

// The run folder for `id`, a ticket key or a run folder's name:
// { ticket, run, dir, exists }. A ticket with no folder yet gets one named
// after its title. Throws StatusError when it can't tell which is meant.
export function findRun({ config, runs }, id, title = null) {
  const name = String(id).toLowerCase();
  const ticket = /^[^\\/]+$/.test(name) && !name.startsWith(".") ? ticketOf(name, config.ticketPattern) : null;
  if (!ticket) throw new StatusError(`That isn't a ticket key or a run folder's name: ${id} (keys match ${config.ticketPattern}, like abc-123).`);
  const at = (run) => ({ ticket, run, dir: path.join(runs, run), exists: true });
  const folders = subfolders(runs).filter((f) => ticketOf(f, config.ticketPattern) === ticket);
  if (folders.includes(name)) return at(name);
  if (name !== ticket) return { ...at(name), exists: false };
  // A ticket can have several, one per PR. One that has ended isn't meant
  // while another is open, and a title then names a new one.
  const which = (list) => new StatusError(`${id} has ${list.length} run folders: ${list.join(", ")}. Name the one you mean instead of the ticket key.`);
  const stepOf = Object.fromEntries(folders.map((f) => [f, readStatus(path.join(runs, f)).status?.step]));
  const left = folders.filter((f) => !ENDED.includes(stepOf[f]));
  const open = left.filter((f) => stepOf[f]);
  if (open.length === 1) return at(open[0]);
  if (left.length === 1) return at(left[0]);
  if (left.length) throw which(left);
  const slug = slugOf(title ?? "");
  if (slug) return { ...at(`${ticket}-${slug}`), exists: folders.includes(`${ticket}-${slug}`) };
  if (folders.length === 1) return at(folders[0]);
  if (folders.length) throw which(folders);
  throw new StatusError(`${id} has no run folder in ${runs} yet: give its --title, and one is made.`);
}

export function subfolders(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return [];
    throw e;
  }
}

// --- reading -----------------------------------------------------------------

const isTime = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));
const isText = (v) => typeof v === "string" && v.trim() !== "";
const orNull = (ok) => (v) => v === null || ok(v);
const isCount = (v) => Number.isInteger(v) && v > 0;
const listOf = (ok) => (v) => Array.isArray(v) && v.every(ok);
const SHAPE = {
  version: (v) => v === 1,
  ticket: isText,
  title: isText,
  step: (v) => STEPS.includes(v),
  by: (v) => WORKERS.includes(v),
  part: orNull(isCount),
  parts: orNull(isCount),
  note: orNull(isText),
  waiting: orNull((v) => isObject(v) && isText(v.ask) && listOf(isText)(v.todo) && orNull(isText)(v.detail) && isTime(v.since)),
  blocked: orNull((v) => isObject(v) && isText(v.on) && isTime(v.since)),
  branch: orNull(isText),
  worktree: orNull(isText),
  base: orNull(isText),
  port: orNull(isCount),
  pr: orNull(isCount),
  holds: listOf((v) => HOLDS.includes(v)),
  session: orNull(isText),
  history: (v) =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((h) => isObject(h) && isTime(h.at) && STEPS.includes(h.step) && WORKERS.includes(h.by) && ["working", "waiting", "blocked", "still"].includes(h.state) && typeof h.label === "string"),
  updatedAt: isTime,
};

// What's wrong with a status, in a few words, or null.
export function statusProblem(data) {
  if (!isObject(data)) return "it isn't a JSON object";
  for (const [key, ok] of Object.entries(SHAPE)) {
    if (!Object.hasOwn(data, key)) return `\`${key}\` is missing`;
    if (!ok(data[key])) return `\`${key}\` isn't something the kit writes`;
  }
  return null;
}

// The status in a run folder: { status }, { missing: true } or { problem }.
// It never throws: one ticket's bad file must not hide the others.
export function readStatus(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, STATUS_FILE), "utf8");
  } catch (e) {
    return e.code === "ENOENT" || e.code === "ENOTDIR" ? { missing: true } : { problem: e.code ?? e.message };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { problem: "it isn't valid JSON" };
  }
  // "browser" was a shared thing until each ticket got a browser of its own.
  if (Array.isArray(data?.holds)) data.holds = data.holds.filter((h) => h !== "browser");
  const problem = statusProblem(data);
  return problem ? { problem } : { status: data };
}

// Every status file in the notes folder: { tickets: [{ run, dir, status }],
// broken: [{ run, problem }] }. Folders without one are older runs.
export function readAll(runs) {
  const tickets = [];
  const broken = [];
  for (const run of subfolders(runs).sort()) {
    const dir = path.join(runs, run);
    const { status, problem } = readStatus(dir);
    if (status) tickets.push({ run, dir, status });
    else if (problem) broken.push({ run, problem });
  }
  return { tickets, broken };
}

// --- changing ----------------------------------------------------------------

export const stateOf = (s) => (!LIVE.includes(s.step) ? "still" : s.waiting ? "waiting" : s.blocked ? "blocked" : "working");

// How many review rounds the ticket has had: each time a reviewer took over.
export function roundsOf(history) {
  let n = 0;
  let last = null;
  for (const h of history.filter((x) => x.state === "working")) {
    if (h.by === "reviewer" && last !== "reviewer") n++;
    last = h.by;
  }
  return n;
}

// What's happening to the ticket, in words.
export function doingOf(s) {
  if (s.waiting) return s.waiting.ask;
  if (s.blocked) return `Waits for ${s.blocked.on}`;
  if (s.note) return s.note;
  const part = s.parts > 1 && s.part ? ` part ${s.part} of ${s.parts}` : "";
  const round = roundsOf(s.history);
  if (s.step === "queued") return "Ready to start";
  if (s.step === "merged") return "Merged";
  if (s.step === "dropped") return "Dropped";
  if (s.by === "builder") return s.step === "build" ? `Building${part}` : `Fixing what ${{ test: "testing", review: "review" }[s.step] ?? "the last check"} found`;
  if (s.by === "reviewer") return s.step === "review" ? `Final review, round ${round}` : `Reviewing${part}`;
  if (s.by === "tester") return s.step === "build" ? "Reproducing the bug" : s.step === "pr" ? "Running every saved check" : "Testing";
  return { agree: "Agreeing what to build", plan: "Planning", build: `Planning${part || " the build"}`, check: "Getting your check ready", pr: s.pr ? `Looking after pull request #${s.pr}` : "Getting the pull request ready" }[s.step] ?? "Planning";
}

// The same, short enough for a block on the timeline.
function labelOf(s) {
  if (s.waiting || s.blocked || stateOf(s) === "still") return "";
  if (s.by === "reviewer") return `Round ${roundsOf(s.history)}`;
  if (s.by === "tester") return "Tests";
  if (s.by === "builder") return s.step === "build" ? (s.parts > 1 && s.part ? `Part ${s.part}` : "Build") : "Fixes";
  return { agree: "Questions", plan: "Plan", pr: "Pull request" }[s.step] ?? "";
}

// A new ticket's status, before its first change.
const blank = (ticket) => ({
  version: 1,
  ticket: ticket.toUpperCase(),
  title: ticket.toUpperCase(),
  step: "queued",
  by: "lead",
  part: null,
  parts: null,
  note: null,
  waiting: null,
  blocked: null,
  branch: null,
  worktree: null,
  base: null,
  port: null,
  pr: null,
  holds: [],
  session: null,
  history: [],
  updatedAt: null,
});

// The status after `change`, at `now` (an ISO time). `before` is null for a
// ticket without one. The keys of `change` are the command's options: title,
// step, by, part ([2, 4]), note, ask, todo, detail, answered, blocked, pr,
// holds, releases; and port, branch, worktree, base and session, set as given.
export function applyChange(before, ticket, change, now) {
  const s = structuredCopy(before ?? blank(ticket));
  for (const k of ["title", "pr", "port", "branch", "worktree", "base", "session"]) if (change[k] !== undefined) s[k] = change[k];

  const moves = change.step !== undefined || change.by !== undefined || change.part !== undefined;
  if (moves || change.answered || change.blocked || change.ask) {
    s.waiting = null;
    s.blocked = null;
    s.note = null;
  }
  if (change.step !== undefined) s.step = change.step;
  if (change.part) [s.part, s.parts] = change.part;
  if (change.by !== undefined) s.by = change.by;
  else if (change.step !== undefined) s.by = STARTS_WITH[s.step] ?? s.by;
  else if (change.part && s.step === "build") s.by = "builder";
  if (change.note !== undefined) s.note = change.note;
  if (change.ask) {
    const same = before?.waiting?.ask === change.ask;
    s.waiting = { ask: change.ask, todo: change.todo ?? [], detail: change.detail ?? null, since: same ? before.waiting.since : now };
  }
  if (change.blocked) s.blocked = { on: change.blocked, since: before?.blocked?.on === change.blocked ? before.blocked.since : now };

  s.holds = HOLDS.filter((h) => (s.holds.includes(h) || change.holds?.includes(h)) && !change.releases?.includes(h));
  if (stateOf(s) === "still") Object.assign(s, { waiting: null, blocked: null, holds: [], port: null });

  // The round and the label count this state too, so it goes in first.
  const entry = { at: now, step: s.step, by: s.by, state: stateOf(s), label: "" };
  const last = s.history.at(-1);
  s.history.push(entry);
  entry.label = labelOf(s);
  if (last && ["step", "by", "state", "label"].every((k) => last[k] === entry[k])) s.history.pop();
  s.updatedAt = now;
  return s;
}
// structuredClone needs Node 17; the kit's hooks and commands run on 16.9.
const structuredCopy = (v) => JSON.parse(JSON.stringify(v));

// When the ticket got into the state it is in now.
export const sinceOf = (s) => s.waiting?.since ?? s.blocked?.since ?? s.history.at(-1).at;

// Runs `fn` while no other command changes this repo's status files or
// board: each reads what is there before it writes. A lock older than
// STALE_MS was left by a command that was stopped half-way.
const STALE_MS = 10_000;
function locked(repo, fn) {
  const lock = path.join(repo.runs, ".status.lock");
  const link = findLink(lock, repo.main);
  if (link) throw new LinkError(`Refusing to write in ${repo.runs}: ${link} is a symlink or junction, and the kit never writes through one.`);
  fs.mkdirSync(repo.runs, { recursive: true });
  const giveUp = Date.now() + 2 * STALE_MS;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      // Windows says EPERM or EBUSY for one that is just being removed.
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(e.code) || Date.now() > giveUp) throw new StatusError(`Nothing was recorded: ${lock} can't be taken (${e.code}). If no other command is running, delete it.`);
    }
    const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > STALE_MS) unlock(lock);
    else io.pause(20);
  }
  try {
    return fn();
  } finally {
    unlock(lock);
  }
}
function unlock(lock) {
  for (let i = 0; i < 10; i++) {
    try {
      return fs.rmSync(lock, { force: true });
    } catch {
      io.pause(20); // another command is looking at it
    }
  }
}

// Writes a change to a ticket's status file, then the board. Returns
// { run, dir, status, adopted }; see writeBoard for `adopted`. Throws
// StatusError, with nothing written, when the change can't be made.
export const changeStatus = (repo, id, change, options) => locked(repo, () => changeUnlocked(repo, id, change, options));
function changeUnlocked(repo, id, change, { now = new Date() } = {}) {
  const found = findRun(repo, id, change.title);
  const { status: before, problem } = found.exists ? readStatus(found.dir) : {};
  if (problem) throw new StatusError(`${path.join(found.dir, STATUS_FILE)} can't be read: ${problem}. Fix it, or delete it and record the ticket again.`);
  if (ENDED.includes(before?.step) && change.step && !ENDED.includes(change.step) && String(id).toLowerCase() !== found.run)
    throw new StatusError(`${before.ticket} is ${before.step}. For another PR of it, give that one a --title of its own. To open this one again, name its run folder: ${found.run}.`);
  const { tickets, broken } = readAll(repo.runs);
  for (const h of change.holds ?? []) {
    const unsure = broken.find((b) => b.run !== found.run && fs.readFileSync(path.join(repo.runs, b.run, STATUS_FILE), "utf8").includes(`"${h}"`));
    if (unsure) throw new StatusError(`${unsure.run} may hold the ${words(h)}, but its status can't be read: ${unsure.problem}. Fix that first.`);
    const holder = tickets.find((t) => t.run !== found.run && t.status.holds.includes(h));
    if (holder) throw new StatusError(`${holder.status.ticket} holds the ${words(h)}. Only one ticket at a time can: wait for it, or release it there first (--releases ${h}).`);
  }
  const status = applyChange(before ?? null, found.ticket, change, now.toISOString());
  const file = path.join(found.dir, STATUS_FILE);
  safeWrite(file, `${JSON.stringify(status, null, 2)}\n`, { stopAt: repo.main });
  return { ...found, status, ...boardUnlocked(repo, { now }) };
}

// A ticket recorded before its worktree is made is in a folder named after
// its title, and the worktree's slug can be another. The PR gate looks for
// the folder named like the branch, so the record moves to `run`, with
// everything beside it when `run` doesn't exist yet. Returns the folder it
// was in, or null when there is nothing to move.
export function moveRecord(repo, ticket, run) {
  return locked(repo, () => {
    const to = path.join(repo.runs, run);
    if (!readStatus(to).missing) return null;
    const notStarted = subfolders(repo.runs).filter((f) => {
      const s = f !== run && ticketOf(f, repo.config.ticketPattern) === ticket ? readStatus(path.join(repo.runs, f)).status : null;
      return s && ["queued", "agree"].includes(s.step) && !s.branch;
    });
    if (notStarted.length !== 1) return null;
    const from = path.join(repo.runs, notStarted[0]);
    if (!fs.existsSync(to)) fs.renameSync(from, to);
    else {
      fs.renameSync(path.join(from, STATUS_FILE), path.join(to, STATUS_FILE));
      if (!fs.readdirSync(from).length) fs.rmdirSync(from);
    }
    return notStarted[0];
  });
}

const words = (hold) => hold.replace("-", " ");

// --- the board ---------------------------------------------------------------

// Its first line says who wrote it, with a hash of the rest: a board that
// doesn't match was written or edited by someone, so it is kept.
const MARK = "<!-- Written by orchestrator-kit-status from each ticket's status.json. Don't edit it: the next change writes it again.";
const signed = (body) => `${MARK} ${crypto.createHash("sha256").update(body).digest("hex").slice(0, 12)} -->\n${body}`;
const isOurs = (text) => text === signed(text.slice(text.indexOf("\n") + 1));

// The newest whole-library run's count of checks set aside (tagged @flaky):
// { count, ticket, at }, or null when none has run.
export function setAsideOf(runs, pattern) {
  let newest = null;
  for (const run of subfolders(runs)) {
    try {
      const lib = JSON.parse(fs.readFileSync(path.join(runs, run, "evidence", "library.json"), "utf8"));
      const at = Date.parse(lib.ranAt);
      if (Number.isInteger(lib.setAside) && at && (!newest || at > newest.at)) newest = { count: lib.setAside, ticket: (ticketOf(run, pattern) ?? run).toUpperCase(), at };
    } catch {
      // No library run for this ticket, or a file it can't use: not the newest.
    }
  }
  return newest;
}

const cell = (v) => String(v ?? "-").replace(/\s+/g, " ").replace(/\|/g, "\\|");
const day = (t) => new Date(t).toISOString().slice(0, 10);
const minute = (t) => `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => " --- |").join("")}`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)];

// board.md's text: what the orchestrator needs to pick every ticket up again.
export function renderBoard({ tickets, broken }, { setAside = null, notes = false } = {}) {
  const live = tickets.filter((t) => LIVE.includes(t.status.step));
  const queued = tickets.filter((t) => t.status.step === "queued").sort((a, b) => Date.parse(a.status.history[0].at) - Date.parse(b.status.history[0].at));
  const merged = tickets
    .filter((t) => t.status.step === "merged")
    .sort((a, b) => Date.parse(sinceOf(b.status)) - Date.parse(sinceOf(a.status)))
    .slice(0, 10);
  const out = ["", "# Board: tickets in flight", ""];
  if (live.length)
    out.push(
      ...table(
        ["Ticket", "Title", "Step", "Now", "Since", "Branch (base)", "Worktree", "Port", "PR", "Run folder"],
        live.map(({ run, status: s }) => [
          s.ticket,
          s.title,
          `${LIVE.indexOf(s.step) + 1}. ${s.step}`,
          s.waiting ? `**Waits for the owner:** ${s.waiting.ask}` : doingOf(s),
          minute(sinceOf(s)),
          s.branch ? `${s.branch}${s.base ? ` (${s.base})` : ""}` : null,
          s.worktree,
          s.port,
          s.pr && `#${s.pr}`,
          run,
        ]),
      ),
    );
  else out.push("Nothing is in flight.");
  out.push("");
  for (const h of HOLDS) out.push(`- **${words(h)[0].toUpperCase()}${words(h).slice(1)}:** ${tickets.find((t) => t.status.holds.includes(h))?.status.ticket ?? "free"}`);
  out.push(`- **Checks set aside:** ${setAside ? `${setAside.count} (${setAside.ticket}, ${day(setAside.at)})` : "no whole-library run yet"}`);
  if (broken.length) out.push("", "## Can't be read", "", ...broken.map((b) => `- \`${b.run}/${STATUS_FILE}\`: ${b.problem}`));
  if (queued.length) out.push("", "## Up next", "", ...table(["Ticket", "Title", "State", "Run folder"], queued.map(({ run, status: s }) => [s.ticket, s.title, doingOf(s), run])));
  if (merged.length) out.push("", "## Merged lately", "", ...merged.map(({ status: s }) => `- ${s.ticket} ${cell(s.title)}${s.pr ? ` (#${s.pr})` : ""}, ${day(sinceOf(s))}`));
  if (notes) out.push("", `Notes kept by hand are in \`${NOTES_FILE}\`.`);
  return signed(`${out.join("\n")}\n`);
}

// Writes board.md from every status file. A board someone wrote or edited by
// hand isn't lost: it is moved to board-notes.md (`adopted` is its new path),
// where notes the status files have no place for belong.
export const writeBoard = (repo, options) => locked(repo, () => boardUnlocked(repo, options));
function boardUnlocked(repo, { now = new Date() } = {}) {
  const file = path.join(repo.runs, BOARD_FILE);
  const notesFile = path.join(repo.runs, NOTES_FILE);
  let adopted = null;
  const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (old !== null && old.trim() && !isOurs(old)) {
    adopted = fs.existsSync(notesFile) ? path.join(repo.runs, `board-notes-${now.toISOString().slice(0, 19).replace(/:/g, "")}.md`) : notesFile;
    fs.renameSync(file, adopted);
  }
  const text = renderBoard(readAll(repo.runs), { setAside: setAsideOf(repo.runs, repo.config.ticketPattern), notes: fs.existsSync(notesFile) });
  if (text !== old) safeWrite(file, text, { stopAt: repo.main });
  return { board: file, adopted };
}
