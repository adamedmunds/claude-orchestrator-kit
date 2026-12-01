// Evidence files for the proof page and PR body tests, made from
// tests/fixtures/evidence/full.json (a valid file using every section).
// Each function returns a fresh copy that validateEvidence accepts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { kit } from "./setup-helpers.mjs";

const FULL = fs.readFileSync(path.join(kit, "tests", "fixtures", "evidence", "full.json"), "utf8");
export const COMMIT = JSON.parse(FULL).commit;
export const OLD = "1111111111111111111111111111111111111111";

export function valid(data) {
  assert.deepEqual(validateEvidence(data), [], "the test's evidence isn't valid");
  return data;
}

// The passing ticket: every item passes or is owner-confirmed.
export const full = () => JSON.parse(FULL);

// A flagged change to an existing check whose reason is missing: not ready.
export function flaggedNoReason() {
  const d = full();
  d.changedCases.flagged[0].reason = null;
  return valid(d);
}

// A ticket checked only by unit tests: no video, no "How it works now", no
// release notes, decisions or follow-ups, and no changes to existing checks.
export function testOnly() {
  const d = full();
  d.summary = { what: "parseAmount rounds to whole pence.", why: "Amounts were stored with three decimals.", scope: "src/refunds.mjs", outOfScope: "", tradeoffs: "" };
  d.releaseNotes = null;
  d.checklist = [
    { id: "AC1", text: "12.505 is stored as 12.51", kind: "unit", status: "PASS", checkedAt: COMMIT, evidence: [{ type: "test", file: "test/refunds.test.mjs", name: "rounds half a penny up" }] },
    { id: "AC2", text: "12.504 is stored as 12.50", kind: "unit", status: "PASS", checkedAt: COMMIT, evidence: [{ type: "test", file: "test/refunds.test.mjs", name: "rounds under half a penny down" }] },
  ];
  d.changedCases = { ...d.changedCases, flagged: [], maintenance: [] };
  d.decisions = [];
  d.library = { ...d.library, failed: 0, passed: 6, unreliable: [], setAside: 0 };
  delete d.howItWorks;
  delete d.followUps;
  return valid(d);
}

// A big ticket for the PR body's line limit: 20 items (16 pass, 2 fail, one
// waiting for the owner, one owner-confirmed), 10 risks, 5 flagged changes
// (one without a reason) and 4 follow-ups.
export function large() {
  const d = full();
  const pass = (n) => ({ id: `AC${n}`, text: `Passing check number ${n}`, kind: "unit", status: "PASS", checkedAt: COMMIT, evidence: [{ type: "test", file: "test/a.test.mjs", name: `test ${n}` }] });
  d.checklist = [];
  for (let n = 1; n <= 20; n++) {
    if (n === 5 || n === 12) d.checklist.push({ id: `AC${n}`, text: `Failing check number ${n}`, kind: "web", status: "FAIL", checkedAt: COMMIT, note: `Expected ${n}, saw nothing`, evidence: [] });
    else if (n === 9) d.checklist.push({ id: "AC9", text: "Owner check number 9", kind: "owner", status: "OWNER CHECK", checkedAt: null, evidence: [] });
    else if (n === 17)
      d.checklist.push({
        id: "AC17",
        text: "Owner-confirmed check number 17",
        kind: "owner",
        status: "OWNER CONFIRMED",
        checkedAt: null,
        evidence: [],
        owner: { note: "Looks right", confirmedAt: COMMIT, confirmedOn: "2026-11-30T13:00:00Z" },
      });
    else d.checklist.push(pass(n));
  }
  d.risk = Array.from({ length: 10 }, (_, i) => ({ risk: `Risk number ${i + 1}`, confidence: (i % 5) + 1, evidence: "" }));
  d.changedCases.flagged = Array.from({ length: 5 }, (_, i) => ({
    file: `acceptance/area/case-${i + 1}.spec.ts`,
    test: `case ${i + 1}`,
    change: "assertion-changed",
    old: `expect(a).toBe(${i})`,
    new: `expect(a).toBe(${i + 10})`,
    reason: i === 3 ? null : `Reason ${i + 1}`,
  }));
  d.followUps = Array.from({ length: 4 }, (_, i) => ({ title: `Follow-up ${i + 1}`, kind: "follow-up", status: "draft", key: null, url: null }));
  return valid(d);
}

// A library run that couldn't compare against the base: two failures the
// owner said aren't this ticket's (one given at this run's commit, one
// carried over from a run at an earlier commit) and, with `waiting`, one
// they haven't answered yet.
export function notCompared({ waiting = false } = {}) {
  const d = full();
  const c = (test, file, override) => ({ file, test, branch: { passed: 0, runs: 3 }, base: null, fixTicket: null, ...(override ? { override } : {}) });
  d.library.baseCommit = null;
  d.library.unreliable = [];
  d.library.brokeIt = [
    c("lists payments", "acceptance/payments/list.spec.ts", {
      note: "The payments list is the payments team's; it broke in their release on Friday.",
      givenAt: COMMIT,
      givenOn: "2026-11-30T14:05:09Z",
    }),
    c("exports a CSV", "acceptance/export/csv.spec.ts", { note: "Export is being rewritten in ABC-140.", givenAt: OLD, givenOn: "2026-11-29T09:00:00Z" }),
    ...(waiting ? [c("shows the balance", "acceptance/balance/show.spec.ts")] : []),
  ];
  d.library.failed = d.library.brokeIt.length;
  d.library.passed = d.library.total - d.library.failed;
  return valid(d);
}

// Writes `data` as evidence.json in a new folder under `root`; returns its path.
let n = 0;
export function writeEvidence(root, data, name = `ev-${++n}`) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "evidence.json");
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}
