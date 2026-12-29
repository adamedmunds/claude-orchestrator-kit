// What the factory view shows for one repo, read from the ticket's own files:
// status.json (status-lib.mjs), the verifier's draft.json and evidence.json,
// brief.md or refined.md, decisions.tsv, and how recently the session's files
// and the acceptance results in its worktree changed. It only reads, and nothing here throws for one ticket's bad file:
// that ticket goes in `problems` and the rest are shown.
//
// Session files are Claude Code's own (<config folder>/projects/<project>/
// <session>.jsonl, and <session>/subagents/). Their format is internal, so
// only their times are used, plus two fields of an agent's small .meta.json
// when they're there; without them the session's own times are enough.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../hooks/config.mjs";
import { briefChecklistIds } from "../hooks/pr-gate.mjs";
import { parseDecisions } from "./evidence-build.mjs";
import { githubPrUrl } from "./evidence-text.mjs";
import { isObject, userConfigDir } from "./kit-lib.mjs";
import { doingOf, LIVE, readAll, roundsOf, sinceOf, stateOf, STATUS_FILE, subfolders, ticketOf } from "./status-lib.mjs";

// How long a ticket someone is working on may go without any sign of it.
// Measured on two long real sessions (over 21,000 lines each): between two
// lines written during work, 15 minutes was passed once or twice.
export const QUIET_MS = 15 * 60_000;
const MERGED_FOR_MS = 14 * 24 * 60 * 60_000;

const json = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const text = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

// When something last happened on a ticket, in ms, or null when its session's
// files can't be found. An agent's description starts with its ticket's key
// (agents/orchestrator.md), so one working on another ticket doesn't count:
// the session can be stuck on this one meanwhile. A run of its acceptance
// cases counts too: the orchestrator runs the whole library itself, with no
// agent, and it can take longer than QUIET_MS. Playwright gives each case a
// folder in test-output, so that folder's time moves as cases run.
function lastActivity(status, root, projects, pattern) {
  if (!status.session || !/^[\w-]+$/.test(status.session)) return null;
  const home = subfolders(projects).find((p) => fs.existsSync(path.join(projects, p, `${status.session}.jsonl`)));
  if (!home) return null;
  const since = Date.parse(sinceOf(status));
  let session = mtime(path.join(projects, home, `${status.session}.jsonl`));
  let own = 0;
  const dir = path.join(projects, home, status.session, "subagents");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    // This session has started no agents.
  }
  for (const f of files) {
    const at = mtime(path.join(dir, f));
    if (at <= session && (at < since || at <= own)) continue;
    const meta = json(path.join(dir, f.replace(/\.jsonl$/, ".meta.json")));
    const key = /^\s*([^\s:]+):/.exec(isObject(meta) ? (meta.description ?? "") : "")?.[1].toLowerCase();
    const mine = key === status.ticket.toLowerCase();
    if (mine || !key || !new RegExp(pattern).test(key)) session = Math.max(session, at);
    // While its own agent is at work, only that says whether it is moving.
    if (mine && meta.finished !== true && at >= since) own = Math.max(own, at);
  }
  const cases = status.worktree ? mtime(path.join(path.resolve(root, status.worktree), "acceptance", ".results", "test-output")) : 0;
  return Math.max(own || session, cases, Date.parse(status.updatedAt));
}

// The ticket's checks: { total, passed, failed, owner, ownerLeft }, from
// whichever of the draft and the evidence is newer, or null before either.
// `total` leaves out the owner's. The draft gains items as the verifier gets
// to them, so the brief's list says how many there will be.
function checksOf(dir, agreed) {
  const files = ["draft.json", "evidence.json"].map((f) => path.join(dir, "evidence", f)).sort((a, b) => mtime(b) - mtime(a));
  for (const f of files) {
    const items = json(f)?.checklist;
    if (!Array.isArray(items) || !items.length || !items.every(isObject)) continue;
    const owner = items.filter((i) => i.kind === "owner");
    const mine = items.filter((i) => i.kind !== "owner");
    return {
      total: Math.max(mine.length, agreed - owner.length),
      passed: mine.filter((i) => i.status === "PASS").length,
      failed: mine.filter((i) => i.status === "FAIL").length,
      owner: owner.length,
      ownerLeft: owner.filter((i) => i.status !== "OWNER CONFIRMED" && !i.owner?.deferred).length,
    };
  }
  return null;
}

const agreedChecks = (dir) => {
  for (const f of ["brief.md", "refined.md"]) {
    const t = text(path.join(dir, f));
    const n = t === null ? 0 : (briefChecklistIds(t)?.ids.length ?? 0);
    if (n) return n;
  }
  return 0;
};

// One line for each of the seven steps, or null for one with nothing to say.
function progress(s, agreed, checks) {
  const at = LIVE.indexOf(s.step) + 1;
  const now = s.waiting || s.blocked ? null : doingOf(s);
  const rounds = roundsOf(s.history);
  return [
    agreed || checks ? `${many(checks ? checks.total + checks.owner : agreed, "check")} agreed` : null,
    s.parts ? (s.parts === 1 ? "One part" : `Split into ${s.parts} parts`) : null,
    at === 3 ? (now ?? (s.parts > 1 && s.part ? `Part ${s.part} of ${s.parts}` : null)) : at > 3 ? (s.parts > 1 ? `All ${s.parts} parts built` : "Built") : null,
    at >= 4 && checks ? `${checks.passed} of ${checks.total} passed${checks.failed ? `, ${checks.failed} failed` : ""}${checks.ownerLeft ? `, and ${many(checks.ownerLeft, "more needs", "more need")} you` : ""}` : at === 4 ? now : null,
    at === 5 ? now : at > 5 && rounds ? `Done after ${many(rounds, "round")}` : null,
    at === 6 && s.waiting?.todo.length ? many(s.waiting.todo.length, "thing to try", "things to try") : at >= 6 && checks && !checks.owner ? "Nothing to try by hand" : at > 6 && checks?.owner && !checks.ownerLeft ? "Done" : null,
    s.pr ? `#${s.pr} is open` : at === 7 ? now : null,
  ];
}

// What each stretch of the ticket's history was, for the timeline. A ticket
// gone quiet (since `quiet`, in ms) has been waiting for the owner from then.
function blocksOf(s, quiet) {
  const out = [];
  for (const h of s.history) {
    const at = Date.parse(h.at);
    if (out.length) out.at(-1).to ??= at;
    if (h.state === "working" || h.state === "waiting") out.push({ who: h.state === "waiting" ? "you" : h.by, from: at, to: null, label: h.label });
  }
  if (quiet) {
    out.at(-1).to = quiet;
    out.push({ who: "you", from: quiet, to: null, label: "" });
  }
  return out;
}

function decisionsOf(dir) {
  const log = text(path.join(dir, "decisions.tsv"));
  return log === null ? [] : parseDecisions(log, []).map((d) => [d.decision, d.why]).reverse();
}

const isWebUrl = (v) => {
  try {
    return typeof v === "string" && ["http:", "https:"].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};

// The repo at `root` for the page. `id` is its name in proof page addresses.
// `prUrl(root, number)` can be given to save asking git each time.
export function repoState(root, { id, name = path.basename(root), now = Date.now(), projects = path.join(userConfigDir(), "projects"), prUrl = githubPrUrl } = {}) {
  const repo = { id, name, tickets: [], next: [], merged: [], problems: [] };
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    return { ...repo, problems: [e.message] };
  }
  if (!config) return { ...repo, problems: [`${root} isn't there any more, or isn't set up for the kit. To take it off this page, type /factory off ${root}`] };
  const runs = path.join(root, config.notesDir, "runs");
  const { tickets, broken } = readAll(runs);
  for (const b of broken) repo.problems.push(`${b.run}: its status can't be read (${b.problem})`);
  // A ticket being worked on that nobody has recorded.
  const known = new Set([...tickets.map((t) => t.status.ticket.toLowerCase()), ...broken.map((b) => ticketOf(b.run, config.ticketPattern))]);
  for (const w of subfolders(path.join(root, config.worktreesDir)))
    if (ticketOf(w, config.ticketPattern) === w.toLowerCase() && !known.has(w.toLowerCase())) repo.problems.push(`${w.toUpperCase()}: it has a worktree, but no ${STATUS_FILE} yet`);

  for (const { run, dir, status: s } of tickets) {
    const base = { id: `${id}/${run}`, key: s.ticket, title: s.title };
    const since = Date.parse(sinceOf(s));
    const pr = s.pr ? { number: s.pr, url: prUrl(root, s.pr) } : null;
    if (s.step === "queued") repo.next.push({ ...base, state: doingOf(s), since: Date.parse(s.history[0].at) });
    else if (s.step === "merged") now - since < MERGED_FOR_MS && repo.merged.push({ ...base, at: since, pr });
    if (!LIVE.includes(s.step)) continue;

    const state = stateOf(s);
    const seen = state === "working" ? lastActivity(s, root, projects, config.ticketPattern) : null;
    const quiet = seen !== null && now - seen > QUIET_MS;
    const agreed = agreedChecks(dir);
    const checks = checksOf(dir, agreed);
    const at = LIVE.indexOf(s.step) + 1;
    const built = s.parts ? (at > 3 ? s.parts : at === 3 && s.part ? s.part - 1 : 0) : 0;
    const pageUrl = json(path.join(dir, "evidence", "evidence.json"))?.pageUrl;
    repo.tickets.push({
      ...base,
      step: at,
      by: s.by,
      state: quiet ? "quiet" : state,
      doing: state === "working" && at === 4 && s.by === "tester" && !s.note && checks?.total ? `Testing, ${checks.passed} of ${checks.total} checks passed` : doingOf(s),
      since: quiet ? seen : since,
      ask: quiet ? `Gone quiet. Check the ${name} session` : (s.waiting?.ask ?? null),
      todo: s.waiting?.todo ?? [],
      detail: quiet ? "Nothing has happened for a while. It may be waiting for you to allow something." : (s.waiting?.detail ?? null),
      reply: quiet ? `Open the ${name} session in Claude Code to see.` : `Answer in the ${name} session in Claude Code.`,
      parts: [built, s.parts ?? 0],
      bar: at === 3 && s.parts > 1 ? [built, s.parts] : at === 4 && checks?.total ? [checks.passed, checks.total] : null,
      progress: progress(s, agreed, checks),
      decisions: decisionsOf(dir),
      branch: s.branch,
      port: s.port,
      pr,
      proof: isWebUrl(pageUrl) ? pageUrl : fs.existsSync(path.join(dir, "evidence", "index.html")) ? `/proof/${id}/${encodeURIComponent(run)}/index.html` : null,
      started: Date.parse(s.history[0].at),
      blocks: blocksOf(s, quiet ? seen : null),
    });
  }
  repo.tickets.sort((a, b) => a.started - b.started);
  repo.next.sort((a, b) => a.since - b.since);
  repo.merged.sort((a, b) => b.at - a.at);
  return repo;
}
