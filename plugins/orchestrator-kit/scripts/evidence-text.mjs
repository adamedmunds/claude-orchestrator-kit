// Plain-words pieces shared by the proof page (proof-page.mjs) and the PR
// body (pr-body.mjs): what a status, a confidence level or a library result
// means for someone who doesn't know the kit, and which checks are older
// than the commit the evidence covers.
//
// Every function takes data that validateEvidence (evidence-format.mjs)
// already accepted.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHANGE_WORDS } from "./evidence-format.mjs";

export const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : "");

// Text on one line: newlines and runs of spaces become one space.
// \s covers the line and paragraph separators (U+2028, U+2029) but not U+0085
// (next line), which some renderers break a line on.
export const WHITESPACE = /[\s\u0085]+/g;
export const oneLine = (s) => String(s ?? "").replace(WHITESPACE, " ").trim();

// The host a link goes to ("evil.example"), shown next to release-notes
// links.
export function linkHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return /^[a-z]+:\/\/([^/?#]*)/i.exec(String(url))?.[1] ?? String(url);
  }
}

// A principle's name as its skill titles it ("Subtract Before You Add"),
// from the slug the decision log and review record
// ("subtract-before-you-add"); words from the slug when there is no such
// skill; null for "none" or nothing.
const skills = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skills");
export function principleName(p) {
  const slug = oneLine(p).toLowerCase().replace(/^principle-/, "").replace(/\s+/g, "-");
  if (!slug || slug === "none") return null;
  if (/^[a-z0-9-]+$/.test(slug))
    try {
      const title = /^# (.+)$/m.exec(fs.readFileSync(path.join(skills, `principle-${slug}`, "SKILL.md"), "utf8"))?.[1];
      if (title) return title.trim();
    } catch {}
  const words = oneLine(p).replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The blast-radius ladder (skills/blast-radius): how sure a risk is.
export const CONFIDENCE = {
  1: "said so, not checked",
  2: "pointed at the code",
  3: "walked through the code",
  4: "ran it",
  5: "reproduced in the app",
};
export const confidenceWords = (n) => `confidence ${n} of 5: ${CONFIDENCE[n]}`;

export const KIND_WORDS = {
  unit: "Unit or integration test",
  web: "In the website",
  api: "Through the API",
  db: "In the database",
  owner: "Checked by the owner",
};

// A flagged change in words, starting a sentence (the format's words).
export const changeWords = (change) => {
  const w = CHANGE_WORDS[change] ?? String(change);
  return w.charAt(0).toUpperCase() + w.slice(1);
};

// An item counts as passing when it passed or the owner confirmed it.
export const isPassing = (item) => item.status === "PASS" || item.status === "OWNER CONFIRMED";

// { mark, words } for an item's status: ✅ and ❌ only for a check that
// passed or failed.
export function statusWords(item) {
  switch (item.status) {
    case "PASS":
      return { mark: "✅", words: "Passes" };
    case "FAIL":
      return { mark: "❌", words: "Fails" };
    case "OWNER CONFIRMED":
      return { mark: "✅", words: "Confirmed by the owner" };
    default:
      return item.owner?.deferred
        ? { mark: "", words: "The owner will check this later" }
        : { mark: "", words: "Waiting for the owner's check" };
  }
}

// The checklist in numbers, and the header line ("5/5 checks pass, ❌ 1
// fails"). The page adds ✅ only when the whole page is green.
export function tally(data) {
  const items = data.checklist;
  const passing = items.filter(isPassing).length;
  const failing = items.filter((i) => i.status === "FAIL").length;
  const owner = items.filter((i) => i.status === "OWNER CHECK").length;
  const all = passing === items.length;
  const parts = [`${passing}/${items.length} ${items.length === 1 ? "check passes" : "checks pass"}`];
  if (failing) parts.push(`❌ ${failing} ${failing === 1 ? "fails" : "fail"}`);
  if (owner) parts.push(`${owner} ${owner === 1 ? "waits" : "wait"} for the owner`);
  return { passing, failing, owner, total: items.length, all, line: parts.join(", ") };
}

// Why an item's result may be out of date, in words, or null.
// - a PASS or FAIL checked at another commit than the file's;
// - an owner confirmation given at another commit (it carries over, but
//   the reader should know).
export function itemStaleness(item, commit) {
  if ((item.status === "PASS" || item.status === "FAIL") && item.checkedAt !== commit)
    return `checked at ${short(item.checkedAt)}, an earlier commit than ${short(commit)}`;
  if (item.status === "OWNER CONFIRMED" && item.owner.confirmedAt !== commit)
    return `confirmed at ${short(item.owner.confirmedAt)}; later commits since`;
  return null;
}

// Whether an evidence entry that can't be re-run was made at an earlier
// commit than its item was checked at (a re-run moved the item on).
export function entryIsOlder(entry, item) {
  return Object.hasOwn(entry, "takenAt") && typeof item.checkedAt === "string" && entry.takenAt !== item.checkedAt;
}

// An item's evidence that can't be re-run and was made at an earlier commit
// than the item was checked at, in words, or null: "checked by hand at an
// earlier commit" when a by-hand check is among them.
export function olderEvidence(item) {
  const older = item.evidence.filter((e) => entryIsOlder(e, item));
  if (!older.length) return null;
  return older.some((e) => e.type === "manual") ? "checked by hand at an earlier commit" : "some of its evidence is from an earlier commit";
}

// What keeps a page or PR body from being all green even when it is ready
// for a PR: evidence from an earlier commit, no code review yet, or a
// failing saved check the owner said isn't this change's. Plain sentences;
// [] when there is nothing.
export function caveats(data) {
  const out = [];
  const older = data.checklist.filter((i) => olderEvidence(i)).map((i) => i.id);
  if (older.length) out.push(`Some evidence for ${older.join(", ")} is from an earlier commit.`);
  if (!data.review) out.push("The code hasn't been reviewed yet.");
  const overridden = (data.library?.brokeIt ?? []).filter((c) => c.base === null && c.override).length;
  if (overridden)
    out.push(
      `${overridden === 1 ? "1 saved check fails" : `${overridden} saved checks fail`} on this branch and couldn't be compared with ${data.base}; the owner said ${overridden === 1 ? "it isn't" : "they aren't"} this change's.`,
    );
  return out;
}

// The library run in plain words: { summary, rows, setAside, stale,
// broke, notCompared }. `broke` are the failures this ticket broke (compared
// with the base); `notCompared` the ones that fail on the branch but
// couldn't be compared, which count as this ticket's unless the owner
// overrode them. Their row is there only when it has cases. In a repo with
// no acceptance library (`libraryRequired: false`) there is no run to wait
// for, and `setAside` is null.
export function libraryWords(data, { libraryRequired = true } = {}) {
  const lib = data.library;
  if (!lib && !libraryRequired)
    return { summary: "This repo keeps no saved acceptance checks, so there are none to run.", rows: [], setAside: null, stale: null, broke: [], notCompared: [] };
  if (!lib)
    return {
      summary: "The full set of saved checks hasn't run yet.",
      rows: [],
      setAside: "Checks set aside as unreliable: not known until the full set runs.",
      stale: null,
      broke: [],
      notCompared: [],
    };
  const broke = lib.brokeIt.filter((c) => c.base !== null);
  const notCompared = lib.brokeIt.filter((c) => c.base === null);
  // A run that couldn't compare sorted nothing (a valid file never mixes
  // the two), so it has only that row: no counts that read as measured.
  const rows = notCompared.length
    ? [{ key: "not-compared", title: `Fails on this branch, couldn't compare with ${data.base}: counts as broken by this change unless the owner says it isn't`, cases: notCompared }]
    : [
        { key: "broke", title: `Passes on ${data.base}, fails on this branch: this change broke it`, cases: broke },
        { key: "already", title: `Fails on ${data.base} too: broken before this change`, cases: lib.alreadyBroken },
        { key: "unreliable", title: "Passes only sometimes: set aside as unreliable", cases: lib.unreliable },
      ];
  const skipped = lib.total - lib.passed - lib.failed;
  return {
    summary: `${plural(lib.total, "saved check")} ran at ${short(lib.commit)}: ${lib.passed} passed, ${lib.failed} failed${skipped ? `, ${skipped} skipped` : ""}.`,
    rows,
    setAside: `${plural(lib.setAside, "check")} set aside as unreliable.`,
    stale: lib.commit !== data.commit ? `These results are from commit ${short(lib.commit)}, not ${short(data.commit)}.` : null,
    broke,
    notCompared,
  };
}

// When the owner overrode a failure that couldn't be compared, in words:
// "given at 1111111, 29 Nov 2026, 09:00 UTC, for the run at 3f9c2a7". Only
// what the build checked: the commit they were shown (the run's, or one
// before it), when they said it, and the run it is on now.
export function overrideWhen(c, lib) {
  const o = c.override;
  return `given at ${short(o.givenAt)}, ${when(o.givenOn)}, for the run at ${short(lib.commit)}`;
}

// "30 Nov 2026, 14:05 UTC" from an ISO time.
export function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

// The GitHub URL of PR `pr` in the repo holding `dir`, from its origin
// remote, or null when that isn't a GitHub repo (or git can't say).
export function githubPrUrl(dir, pr) {
  if (!pr) return null;
  const r = spawnSync("git", ["remote", "get-url", "origin"], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) return null;
  const m = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(r.stdout.trim());
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${pr}` : null;
}

// The top folder of the git repo holding `dir`, or null.
export function repoRoot(dir) {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
