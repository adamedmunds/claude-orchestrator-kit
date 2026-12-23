// node --test tests/
// The evidence.json format: scripts/evidence-format.mjs (the rules),
// scripts/evidence.mjs (the command) and reference/evidence-format.md (the
// spec). tests/fixtures/evidence/full.json is a valid file that uses every
// section; each test changes one thing in a copy of it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUCKETS,
  CHANGES,
  KINDS,
  needsVerifier,
  prReadiness,
  readEvidence,
  STATUSES,
  validateEvidence,
} from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const script = path.join(plugin, "scripts", "evidence.mjs");
const spec = fs.readFileSync(path.join(plugin, "reference", "evidence-format.md"), "utf8");
const fullFile = path.join(kit, "tests", "fixtures", "evidence", "full.json");
const FULL = JSON.parse(fs.readFileSync(fullFile, "utf8"));
const HEAD = FULL.commit;
const OTHER = "b".repeat(40);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-evidence-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

// A copy of the full example with `change` applied to it.
const full = (change = () => {}) => {
  const data = structuredClone(FULL);
  change(data);
  return data;
};
// Asserts `data` has exactly one problem, at `where`, matching `re`.
function oneError(data, where, re) {
  const errors = validateEvidence(data);
  assert.equal(errors.length, 1, errors.join("\n"));
  assert.ok(errors[0].startsWith(`${where}: `), errors[0]);
  if (re) assert.match(errors[0], re);
}
const item = (data, id) => data.checklist.find((i) => i.id === id);

describe("validateEvidence", () => {
  test("the full example is valid", () => assert.deepEqual(validateEvidence(FULL), []));

  test("the smallest valid file: one item, every optional section null or left out", () => {
    const data = full((d) => {
      d.checklist = [d.checklist[0]];
      for (const k of ["changedCases", "testsFailBefore", "library", "review"]) d[k] = null;
      d.releaseNotes = null;
      d.decisions = [];
      d.risk = [];
      delete d.howItWorks;
      delete d.followUps;
      d.summary = { what: "x", why: "y", scope: "", outOfScope: "", tradeoffs: "" };
    });
    assert.deepEqual(validateEvidence(data), []);
  });

  test("a file that isn't an object", () => {
    for (const v of [null, [], "x", 1]) assert.match(validateEvidence(v)[0], /^\(file\): must be an object/);
  });

  test("a key the format doesn't have is an error, at any depth (catches typos)", () => {
    oneError(full((d) => (d.checkList = [])), "checkList", /isn't a key/);
    oneError(full((d) => (d.checklist[0].checkedat = HEAD)), "checklist[0].checkedat", /isn't a key/);
    oneError(full((d) => (d.checklist[0].evidence[0].Video = "x")), "checklist[0].evidence[0].Video", /isn't a key/);
  });

  test("a missing key is an error", () => {
    oneError(full((d) => delete d.commit), "commit", /is missing/);
    oneError(full((d) => delete d.checklist[1].checkedAt), "checklist[1].checkedAt", /is missing/);
    oneError(full((d) => delete d.library.setAside), "library.setAside", /is missing/);
  });

  test("format must be 1", () => oneError(full((d) => (d.format = 2)), "format", /must be 1/));

  test("commits are full lowercase SHAs", () => {
    for (const bad of ["3f9c2a7", "HEAD", "main", HEAD.toUpperCase(), `${HEAD}0`])
      oneError(full((d) => (d.commit = bad)), "commit", /full commit SHA/);
    assert.deepEqual(validateEvidence(full((d) => (d.commit = "c".repeat(64)))), []);
  });

  test("times are UTC ISO 8601", () => {
    for (const bad of ["2026-11-30", "2026-11-30T14:05:09+01:00", "yesterday", "2026-13-40T99:00:00Z", "2026-02-30T00:00:00Z"])
      oneError(full((d) => (d.generatedAt = bad)), "generatedAt", /UTC ISO 8601/);
    assert.deepEqual(validateEvidence(full((d) => (d.generatedAt = "2026-11-30T14:05:09.123Z"))), []);
  });

  test("pr is a positive whole number or null; pageUrl https or null", () => {
    oneError(full((d) => (d.pr = 0)), "pr");
    oneError(full((d) => (d.pr = "12")), "pr");
    assert.deepEqual(validateEvidence(full((d) => (d.pr = 12))), []);
    oneError(full((d) => (d.pageUrl = "http://claude.ai/x")), "pageUrl", /https/);
    oneError(full((d) => (d.pageUrl = "not a url")), "pageUrl", /https/);
    assert.deepEqual(validateEvidence(full((d) => (d.pageUrl = "https://claude.ai/artifact/abc"))), []);
  });

  test("summary: what and why must be said; the rest may be empty", () => {
    oneError(full((d) => (d.summary.what = "  ")), "summary.what", /empty/);
    oneError(full((d) => (d.summary = null)), "summary", /not null/);
    assert.deepEqual(validateEvidence(full((d) => (d.summary.tradeoffs = ""))), []);
  });

  describe("checklist", () => {
    test("needs at least one item", () => oneError(full((d) => (d.checklist = [])), "checklist", /at least 1 entry/));
    test("ids are unique", () => oneError(full((d) => (d.checklist[1].id = "AC1")), "checklist[1].id", /also checklist\[0\]'s id/));
    test("kind and status come from fixed lists", () => {
      oneError(full((d) => (d.checklist[0].kind = "browser")), "checklist[0].kind", /"unit", "web", "api", "db", "owner"/);
      oneError(full((d) => (d.checklist[0].status = "PASSED")), "checklist[0].status");
      oneError(full((d) => (d.checklist[0].status = "pass")), "checklist[0].status");
    });
    test("PASS and FAIL need the commit they were checked at", () => {
      oneError(full((d) => (d.checklist[0].checkedAt = null)), "checklist[0].checkedAt", /full commit SHA/);
      oneError(full((d) => ((d.checklist[0].status = "FAIL"), (d.checklist[0].checkedAt = null))), "checklist[0].checkedAt");
    });
    test("a PASS without evidence is an error (green needs proof)", () =>
      oneError(full((d) => (d.checklist[0].evidence = [])), "checklist[0].evidence", /PASS needs at least one evidence entry/));
    test("a FAIL needs a note or evidence", () => {
      oneError(
        full((d) => Object.assign(d.checklist[1], { status: "FAIL", evidence: [] })),
        "checklist[1]",
        /FAIL needs a note/,
      );
      assert.deepEqual(validateEvidence(full((d) => Object.assign(d.checklist[1], { status: "FAIL", evidence: [], note: "Expected X, saw Y." }))), []);
    });
    test("OWNER CONFIRMED records the owner's note, commit and time", () => {
      oneError(full((d) => delete item(d, "AC5").owner), "checklist[4].owner", /is missing/);
      oneError(full((d) => delete item(d, "AC5").owner.confirmedAt), "checklist[4].owner.confirmedAt", /is missing/);
      oneError(full((d) => (item(d, "AC5").owner.note = "")), "checklist[4].owner.note", /empty/);
      oneError(full((d) => (item(d, "AC5").owner.deferred = true)), "checklist[4].owner.deferred", /isn't a key/);
    });
    test("OWNER CHECK may record that the owner deferred it: what they said and when", () => {
      const check = (owner) =>
        full((d) => {
          const i = item(d, "AC5");
          i.status = "OWNER CHECK";
          if (owner === undefined) delete i.owner;
          else i.owner = owner;
        });
      const deferred = { deferred: true, note: "Check it after the release.", deferredOn: "2026-11-30T13:00:00Z" };
      assert.deepEqual(validateEvidence(check(undefined)), []);
      assert.deepEqual(validateEvidence(check(deferred)), []);
      oneError(check({ ...deferred, deferred: false }), "checklist[4].owner.deferred", /must be true/);
      oneError(check({ ...deferred, deferred: "yes" }), "checklist[4].owner.deferred", /must be true/);
      oneError(check({ deferred: true, deferredOn: deferred.deferredOn }), "checklist[4].owner.note", /is missing/);
      oneError(check({ deferred: true, note: "x" }), "checklist[4].owner.deferredOn", /is missing/);
      oneError(check({ ...deferred, confirmedAt: HEAD }), "checklist[4].owner.confirmedAt", /isn't a key/);
    });
    test("owner is only for the OWNER statuses", () =>
      oneError(full((d) => (d.checklist[0].owner = { deferred: true })), "checklist[0].owner", /only for OWNER CHECK and OWNER CONFIRMED/));
    test("only owner items take the OWNER statuses, and owner items take nothing else", () => {
      oneError(full((d) => Object.assign(d.checklist[0], { status: "OWNER CHECK" })), "checklist[0].status", /a web item is PASS or FAIL/);
      oneError(
        full((d) => Object.assign(d.checklist[0], { status: "OWNER CONFIRMED", owner: item(d, "AC5").owner })),
        "checklist[0].status",
        /a web item is PASS or FAIL/,
      );
      oneError(
        full((d) => {
          const i = item(d, "AC5");
          Object.assign(i, { status: "PASS", checkedAt: HEAD, evidence: [{ type: "manual", text: "asked", takenAt: HEAD }] });
          delete i.owner;
        }),
        "checklist[4].status",
        /an owner item is OWNER CHECK or OWNER CONFIRMED, not PASS/,
      );
    });
  });

  // A PASS can't rest on evidence that says otherwise, and each kind is
  // proved by something the orchestrator can re-run.
  describe("what a PASS needs", () => {
    test("an acceptance step that failed or was interrupted", () => {
      for (const status of ["failed", "interrupted"])
        oneError(full((d) => (d.checklist[1].evidence[0].status = status)), "checklist[1].evidence[0].status", new RegExp(`step ${status}, so the item can't be PASS`));
      // The same evidence on a FAIL is fine.
      assert.deepEqual(validateEvidence(full((d) => Object.assign(d.checklist[1], { status: "FAIL" }) && (d.checklist[1].evidence[0].status = "failed"))), []);
    });
    test("a query whose output doesn't meet its expect", () => {
      const db = (output, expect) =>
        full((d) => d.checklist.push({ id: "AC9", text: "t", kind: "db", status: "PASS", checkedAt: HEAD, evidence: [{ type: "query", command: "c", output, expect }] }));
      assert.deepEqual(validateEvidence(db("amount 30\n", { contains: ["30"] })), []);
      assert.deepEqual(validateEvidence(db(" 30 \n", { equals: "30" })), []);
      oneError(db("amount 50", { contains: ["30"] }), "checklist[5].evidence[0].output", /doesn't meet its expect/);
      oneError(db("amount 30", { contains: ["30", "refunded"] }), "checklist[5].evidence[0].output", /doesn't meet its expect/);
      oneError(db("50", { equals: "30" }), "checklist[5].evidence[0].output", /doesn't meet its expect/);
    });
    test("a unit item needs a test entry, an api item an acceptance entry, a db item a query entry", () => {
      const manual = { type: "manual", text: "looked at it", takenAt: HEAD };
      const request = { type: "request", method: "POST", url: "/api/refunds", status: 400, takenAt: HEAD };
      oneError(full((d) => (item(d, "AC4").evidence = [manual])), "checklist[3].evidence", /a unit item's PASS needs a "test" entry/);
      oneError(full((d) => (item(d, "AC3").evidence = [request])), "checklist[2].evidence", /an? api item's PASS needs a "acceptance" entry/);
      oneError(
        full((d) => d.checklist.push({ id: "AC9", text: "t", kind: "db", status: "PASS", checkedAt: HEAD, evidence: [manual] })),
        "checklist[5].evidence",
        /a db item's PASS needs a "query" entry/,
      );
      // A web item may rest on a by-hand check; a FAIL needs none of these.
      assert.deepEqual(validateEvidence(full((d) => (d.checklist[0].evidence = [manual]))), []);
      assert.deepEqual(validateEvidence(full((d) => Object.assign(item(d, "AC4"), { status: "FAIL", evidence: [manual] }))), []);
    });
  });

  describe("evidence entries", () => {
    // On a FAIL item with a note, so only the entry's own rules apply.
    const entry = (e) => full((d) => Object.assign(d.checklist[0], { status: "FAIL", note: "n", evidence: [e] }));
    const at = "checklist[0].evidence[0]";
    test("every type in the spec's table is accepted", () => {
      const ok = [
        { type: "test", file: "test/a.test.mjs", name: "a" },
        { type: "query", command: "psql -c 'select 1'", output: "1", expect: { contains: ["1"] } },
        { type: "query", command: "psql -c 'select 1'", output: "", expect: { equals: "" } },
        { type: "request", method: "GET", url: "http://localhost:3100/health", status: 200, takenAt: HEAD },
        { type: "screenshot", path: "shots/a.png", caption: "", takenAt: HEAD },
        { type: "file", path: "files/export.csv", caption: "", takenAt: HEAD },
        { type: "manual", text: "Dragged the card to the second column; it stayed there after a reload.", takenAt: HEAD },
      ];
      for (const e of ok) assert.deepEqual(validateEvidence(entry(e)), [], JSON.stringify(e));
    });
    test("entries that can't be re-run record the commit they were taken at", () => {
      for (const e of [
        { type: "request", method: "GET", url: "/", status: 200 },
        { type: "screenshot", path: "a.png", caption: "" },
        { type: "file", path: "a.csv", caption: "" },
        { type: "manual", text: "x" },
      ]) {
        oneError(entry(e), `${at}.takenAt`, /is missing/);
        oneError(entry({ ...e, takenAt: "abc1234" }), `${at}.takenAt`, /full commit SHA/);
      }
    });
    test("acceptance entries carry the test's titlePath", () => {
      oneError(full((d) => delete d.checklist[0].evidence[0].titlePath), "checklist[0].evidence[0].titlePath", /is missing/);
      for (const bad of [[], "a > b", [1]])
        oneError(full((d) => (d.checklist[0].evidence[0].titlePath = bad)), "checklist[0].evidence[0].titlePath", /non-empty array of strings/);
    });
    test("an unknown type is an error", () => oneError(entry({ type: "video", path: "v.webm" }), `${at}.type`, /must be one of/));
    test("evidence paths are relative to the evidence folder, with forward slashes, no .. and no URL scheme", () => {
      const shot = (p) => entry({ type: "screenshot", path: p, caption: "", takenAt: HEAD });
      oneError(shot("C:/notes/x.png"), `${at}.path`, /not absolute/);
      oneError(shot("/tmp/x.png"), `${at}.path`, /not absolute/);
      oneError(shot("screens\\x.png"), `${at}.path`, /forward slashes/);
      oneError(shot("../x.png"), `${at}.path`, /\.\./);
      oneError(shot("a//x.png"), `${at}.path`, /\/\//);
      oneError(shot(""), `${at}.path`, /relative to the evidence folder/);
      for (const url of ["javascript:alert(1)", "data:text/html,<script>x</script>", "https://example.com/a.png", "vbscript:x"])
        oneError(shot(url), `${at}.path`, /must be a path, not a URL/);
      oneError(full((d) => (d.checklist[0].evidence[0].video = "data:video/webm;base64,AAAA")), "checklist[0].evidence[0].video", /not a URL/);
      // A colon further along is just part of a file name.
      assert.deepEqual(validateEvidence(shot("shots/12:30.png")), []);
    });
    test("repo paths in acceptance and test entries follow the same rules", () => {
      oneError(full((d) => (d.checklist[0].evidence[0].spec = "C:\\repo\\a.spec.ts")), "checklist[0].evidence[0].spec", /forward slashes/);
      oneError(entry({ type: "test", file: "../other/a.test.mjs", name: "a" }), `${at}.file`, /\.\./);
    });
    test("acceptance steps: a known status, times that make sense, video may be null", () => {
      oneError(full((d) => (d.checklist[0].evidence[0].status = "ok")), "checklist[0].evidence[0].status");
      oneError(full((d) => (d.checklist[0].evidence[0].endMs = 10)), "checklist[0].evidence[0].endMs", /before startMs/);
      oneError(full((d) => (d.checklist[0].evidence[0].startMs = -1)), "checklist[0].evidence[0].startMs");
      assert.deepEqual(validateEvidence(full((d) => (d.checklist[0].evidence[0].endMs = null))), []);
    });
    test("a query's expect is exactly one of contains (non-empty strings) or equals", () => {
      const q = (expect) => entry({ type: "query", command: "c", output: "o", expect });
      oneError(q({ contains: ["a"], equals: "a" }), `${at}.expect`, /exactly one key/);
      oneError(q({ contains: [] }), `${at}.expect.contains`);
      oneError(q({ contains: [""] }), `${at}.expect.contains`);
      oneError(q("a"), `${at}.expect`);
    });
    test("a request's status is an HTTP status", () =>
      oneError(entry({ type: "request", method: "GET", url: "/", status: 99, takenAt: HEAD }), `${at}.status`));
  });

  test("changed cases: a known change, a reason that may still be null", () => {
    oneError(full((d) => (d.changedCases.flagged[0].change = "renamed")), "changedCases.flagged[0].change", /"step-renamed"/);
    assert.deepEqual(validateEvidence(full((d) => (d.changedCases.flagged[0].reason = null))), []);
    assert.deepEqual(validateEvidence(full((d) => Object.assign(d.changedCases.flagged[0], { change: "case-removed", new: null, test: null }))), []);
  });

  test("tests that prove it: a known bucket", () =>
    oneError(full((d) => (d.testsFailBefore.tests[0].bucket = "failed")), "testsFailBefore.tests[0].bucket", /"failed-on-base"/));

  test("library: counts add up, runs make sense", () => {
    oneError(full((d) => (d.library.failed = 2)), "library", /more than total/);
    oneError(full((d) => (d.library.unreliable[0].branch = { passed: 4, runs: 3 })), "library.unreliable[0].branch", /more than runs/);
    oneError(full((d) => (d.library.unreliable[0].branch = { passed: 0, runs: 0 })), "library.unreliable[0].branch.runs");
    oneError(full((d) => (d.library.unreliable[0].base = null)), "library.unreliable[0].base", /is null, but this run compared against the base/);
    oneError(full((d) => (d.library.setAside = -1)), "library.setAside");
  });

  test("review, risk, howItWorks, followUps", () => {
    oneError(full((d) => (d.review.fixed[0].severity = "green")), "review.fixed[0].severity", /"red", "yellow"/);
    oneError(full((d) => (d.review.notes = [""])), "review.notes[0]");
    oneError(full((d) => (d.risk[0].confidence = 6)), "risk[0].confidence", /from 1 to 5/);
    oneError(full((d) => (d.howItWorks.steps = [])), "howItWorks.steps", /at least 1/);
    oneError(full((d) => (d.followUps[0].status = "filed")), "followUps[0].status");
  });

  test("lists every problem, not just the first", () => {
    const data = full((d) => {
      d.commit = "x";
      d.checklist[0].kind = "y";
      d.library.total = "z";
    });
    assert.equal(validateEvidence(data).length, 3);
  });
});

describe("prReadiness", () => {
  test("the full example is ready at its own commit", () => assert.deepEqual(prReadiness(FULL, HEAD), []));

  test("an invalid file is not ready, with its problems in one line", () => {
    const r = prReadiness(full((d) => (d.commit = "x")), HEAD);
    assert.equal(r.length, 1);
    assert.match(r[0], /isn't valid \(1 problem\): commit: must be a full commit SHA/);
  });

  test("at another commit, everything pinned to the old one is listed", () => {
    const r = prReadiness(FULL, OTHER);
    assert.match(r[0], /^the checks were run at commit 3f9c2a7, not the latest commit, bbbbbbb: they need running again$/);
    for (const id of ["AC1", "AC2", "AC3", "AC4"]) assert.ok(r.some((m) => m.startsWith(`${id} (`) && /was last checked at commit 3f9c2a7, not the latest commit, bbbbbbb$/.test(m)), id);
    assert.ok(r.some((m) => /^changes to existing acceptance checks were looked for at commit 3f9c2a7, not the latest commit, bbbbbbb$/.test(m)));
    assert.ok(r.some((m) => /^the new tests were run without the change as they were at commit 3f9c2a7, not the latest commit, bbbbbbb$/.test(m)));
    // Owner confirmations carry over; the library may have run earlier.
    assert.ok(!r.some((m) => m.startsWith("AC5") || /library/.test(m)), r.join("\n"));
    assert.equal(r.length, 7);
  });

  test("one item checked at an older commit holds it back", () => {
    const r = prReadiness(full((d) => (d.checklist[1].checkedAt = OTHER)), HEAD);
    assert.deepEqual(r, [`AC2 (${FULL.checklist[1].text}) was last checked at commit bbbbbbb, not the latest commit, 3f9c2a7`]);
  });

  test("a FAIL holds it back", () =>
    assert.deepEqual(prReadiness(full((d) => (d.checklist[0].status = "FAIL")), HEAD), [`AC1 (${FULL.checklist[0].text}) fails`]));

  test("an OWNER CHECK holds it back unless the owner deferred it", () => {
    const owner = (o) =>
      full((d) => {
        const i = item(d, "AC5");
        i.status = "OWNER CHECK";
        if (o) i.owner = o;
        else delete i.owner;
      });
    assert.match(prReadiness(owner(null), HEAD).join(), /AC5 .* needs the owner's check/);
    assert.deepEqual(prReadiness(owner({ deferred: true, note: "Later.", deferredOn: "2026-11-30T13:00:00Z" }), HEAD), []);
  });

  test("a flagged change without a reason holds it back", () => {
    for (const reason of [null, "", "  "])
      assert.deepEqual(prReadiness(full((d) => (d.changedCases.flagged[0].reason = reason)), HEAD), [
        'an existing acceptance check changed with no reason given: acceptance/refunds/refund.spec.ts ("issue a refund"), what the check expects changed',
      ]);
  });

  test("the changed-cases check, the tests-fail-before check and the library must have run", () => {
    assert.deepEqual(prReadiness(full((d) => (d.changedCases = null)), HEAD), ["nobody has checked yet whether this ticket changed existing acceptance checks"]);
    assert.deepEqual(prReadiness(full((d) => (d.testsFailBefore = null)), HEAD), ["the new tests haven't been run without the change, to show they fail on main"]);
    assert.deepEqual(prReadiness(full((d) => (d.library = null)), HEAD), ["the full set of saved acceptance checks hasn't been run"]);
  });

  test("a repo with no acceptance library: only the missing run is waived", () => {
    const none = { libraryRequired: false };
    assert.deepEqual(prReadiness(full((d) => (d.library = null)), HEAD, none), []);
    assert.deepEqual(prReadiness(full((d) => (d.library = null)), HEAD, { libraryRequired: true }), ["the full set of saved acceptance checks hasn't been run"]);
    const rest = prReadiness(full((d) => Object.assign(d, { library: null, changedCases: null, testsFailBefore: null }) && (d.checklist[0].status = "FAIL")), HEAD, none);
    assert.equal(rest.length, 3, rest.join("\n"));
    // A run that is there is still judged.
    assert.deepEqual(prReadiness(full((d) => Object.assign(d.library, { passed: 4, failed: 2, ticketFailed: 1 })), HEAD, none), [
      "1 of this ticket's own acceptance checks failed when the full set ran",
    ]);
  });
  test("tests-fail-before with no tests is ready, but must be from this commit", () => {
    assert.deepEqual(prReadiness(full((d) => (d.testsFailBefore.tests = [])), HEAD), []);
    assert.deepEqual(prReadiness(full((d) => (d.testsFailBefore.commit = OTHER)), HEAD), [
      "the new tests were run without the change as they were at commit bbbbbbb, not the latest commit, 3f9c2a7",
    ]);
  });

  test("a library case this ticket broke holds it back; one run at an older commit doesn't", () => {
    const broke = { file: "acceptance/a.spec.ts", test: "adds a thing", branch: { passed: 0, runs: 3 }, base: { passed: 3, runs: 3 }, fixTicket: null };
    assert.deepEqual(
      prReadiness(
        full((d) => {
          d.library.brokeIt = [broke];
          d.library.failed = 2;
          d.library.passed = 4;
        }),
        HEAD,
      ),
      ['this ticket broke "adds a thing" (acceptance/a.spec.ts): it passes on main and fails on this branch'],
    );
    assert.deepEqual(prReadiness(full((d) => (d.library.commit = OTHER)), HEAD), []);
  });

  test("library failures not yet re-run against the base hold it back", () => {
    const lib = (counts) => full((d) => Object.assign(d.library, counts));
    // 12 failures, 1 sorted (the unreliable case).
    assert.deepEqual(prReadiness(lib({ total: 42, passed: 30, failed: 12 }), HEAD), [
      "11 saved acceptance checks that failed haven't been re-run on main to see whether this ticket broke them",
    ]);
    assert.deepEqual(prReadiness(lib({ total: 42, passed: 40, failed: 2 }), HEAD), [
      "1 saved acceptance check that failed hasn't been re-run on main to see whether this ticket broke it",
    ]);
    // More sorted than failed is a broken file, not a ready one.
    oneError(lib({ total: 6, passed: 6, failed: 0 }), "library", /is more than failed \(0\)/);
  });

  test("this ticket's own cases failing in the library run hold it back", () =>
    assert.deepEqual(prReadiness(full((d) => Object.assign(d.library, { passed: 4, failed: 2, ticketFailed: 1 })), HEAD), [
      "1 of this ticket's own acceptance checks failed when the full set ran",
    ]));

  // The review's bypasses, each checked end to end through the readiness
  // rules: none of these may come back ready.
  test("ways to make a failing ticket look ready are all caught", () => {
    const cases = {
      "a PASS on a failed step": (d) => (d.checklist[0].evidence[0].status = "failed"),
      "a web item moved to the owner": (d) => (d.checklist[0].status = "OWNER CHECK"),
      "an api item proved only by a request": (d) =>
        (item(d, "AC3").evidence = [{ type: "request", method: "POST", url: "/", status: 500, takenAt: HEAD }]),
      "no tests-fail-before": (d) => (d.testsFailBefore = null),
      "unsorted library failures": (d) => Object.assign(d.library, { passed: 2, failed: 4 }),
      "a script URL as a screenshot": (d) => (d.checklist[0].evidence[1].path = "javascript:alert(1)"),
    };
    for (const [name, change] of Object.entries(cases)) assert.notDeepEqual(prReadiness(full(change), HEAD), [], name);
  });
});

describe("needsVerifier", () => {
  const it = (evidence, extra = {}) => ({ id: "A", text: "t", kind: "web", status: "PASS", checkedAt: HEAD, evidence, ...extra });
  test("items the orchestrator can re-run alone", () => {
    for (const id of ["AC1", "AC2", "AC3", "AC4"]) assert.equal(needsVerifier(item(FULL, id)), false, id);
    assert.equal(needsVerifier(it([{ type: "query", command: "c", output: "", expect: { equals: "" } }])), false);
  });
  test("items with a by-hand entry, or nothing re-runnable, need the verifier", () => {
    assert.equal(needsVerifier(it([{ type: "manual", text: "x" }])), true);
    assert.equal(needsVerifier(it([FULL.checklist[0].evidence[0], { type: "manual", text: "x" }])), true);
    assert.equal(needsVerifier(it([{ type: "screenshot", path: "a.png", caption: "" }])), true);
    assert.equal(needsVerifier(it([{ type: "request", method: "GET", url: "/", status: 200 }])), true);
    assert.equal(needsVerifier(it([])), true);
  });
  test("owner items need the owner, not the verifier", () => assert.equal(needsVerifier(item(FULL, "AC5")), false));
});

describe("the command", () => {
  const run = (...args) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    if (r.error) assert.fail(r.error.message);
    return r;
  };
  let n = 0;
  const write = (data, raw) => {
    const f = path.join(tmp, `e${n++}.json`);
    fs.writeFileSync(f, raw ?? JSON.stringify(data, null, 2));
    return f;
  };

  test("--help prints the usage", () => {
    const r = run("--help");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Usage: orchestrator-kit-evidence format/);
  });
  test("format prints the spec", () => {
    const r = run("format");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, spec);
  });
  test("check: exit 0 for a valid file, 1 with each problem listed", () => {
    assert.equal(run("check", fullFile).status, 0);
    const r = run("check", write(full((d) => ((d.commit = "x"), (d.pr = 0)))));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /\(2 problems\)/);
    assert.match(r.stdout, /^ {2}- commit: /m);
    assert.match(r.stdout, /^ {2}- pr: /m);
  });
  test("check: a missing file, a file that isn't JSON; a BOM is fine", () => {
    assert.match(run("check", path.join(tmp, "nope.json")).stdout, /can't read .*ENOENT/);
    assert.match(run("check", write(null, "{")).stdout, /isn't JSON/);
    assert.equal(run("check", write(null, `\uFEFF${JSON.stringify(FULL)}`)).status, 0);
  });
  test("ready: exit 0 at the evidence's commit, 1 with what's missing at another", () => {
    const ok = run("ready", fullFile, "--head", HEAD);
    assert.equal(ok.status, 0, ok.stdout);
    assert.match(ok.stdout, /Ready for a PR at 3f9c2a7/);
    const no = run("ready", "--head", OTHER, fullFile);
    assert.equal(no.status, 1);
    assert.match(no.stdout, /^Not ready for a PR at bbbbbbb:\n {2}- the checks were run at commit 3f9c2a7/);
    assert.equal(run("ready", path.join(tmp, "nope.json"), "--head", HEAD).status, 1);
  });
  test("ready: the kit config above the file says whether the library is needed; one that can't be used doesn't", () => {
    const repo = path.join(tmp, "repo");
    const f = path.join(repo, "docs", "agents", "runs", "abc-1-x", "evidence", "evidence.json");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.writeFileSync(f, JSON.stringify(full((d) => (d.library = null))));
    for (const [config, status] of [['{ "acceptance": false }', 0], ["{}", 1], ['{ "acceptance": true }', 1], ['{ "acceptance": "no" }', 1], ["{", 1]]) {
      fs.writeFileSync(path.join(repo, ".claude", "orchestrator-kit.json"), config);
      const r = run("ready", f, "--head", HEAD);
      assert.equal(r.status, status, `${config}: ${r.stdout}${r.stderr}`);
      if (status) assert.match(r.stdout, /the full set of saved acceptance checks hasn't been run/, config);
    }
  });
  test("usage errors exit 2", () => {
    for (const args of [[], ["nope"], ["check"], ["check", "a", "b"], ["format", "x"], ["ready", fullFile], ["ready", fullFile, "--head", "3f9c2a7"], ["ready", "--head", HEAD]]) {
      const r = run(...args);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /Usage:/);
    }
  });
});

describe("the spec and the code agree", () => {
  test("every fixed value the code accepts is in the spec", () => {
    for (const v of [...KINDS, ...BUCKETS, ...CHANGES]) assert.ok(spec.includes(`\`${v}\``), v);
    for (const s of STATUSES) assert.ok(spec.includes(`\`${s}\``), s);
  });
  test("every top-level key in the full example is in the spec's table", () => {
    for (const k of Object.keys(FULL)) assert.match(spec, new RegExp(`^\\| \`${k}\` \\|`, "m"), k);
  });
  test("the full example uses every evidence type", () => {
    const types = new Set(FULL.checklist.flatMap((i) => i.evidence.map((e) => e.type)));
    // The rest are covered by the "every type" test above.
    for (const t of ["acceptance", "screenshot", "request", "test"]) assert.ok(types.has(t), t);
  });
  test("the spec names the override and its keys, and says where it may go", () => {
    for (const k of ["`override`", "`note`", "`givenAt`", "`givenOn`", "`overrides`"]) assert.ok(spec.includes(k), k);
    assert.match(spec, /Only on a `brokeIt` case with `base: null`/);
    assert.match(spec, /\*\*Limit:\*\* an override lapses only through a build\./);
    assert.match(spec, /with `baseCommit` `null`, `alreadyBroken` and `unreliable` are empty and every `brokeIt` case has `base: null`; with `baseCommit` set, no case in any list has `base: null`/);
    assert.match(spec, /every case in its `brokeIt` is one that couldn't be compared \(`base: null`\) and that the owner overrode/);
  });
});

// The owner's override on a library failure that couldn't be compared with
// the base (brokeIt, base null).
describe("the owner's override", () => {
  const WORD = { note: "The payments list is another team's.", givenAt: HEAD, givenOn: "2026-11-30T14:05:09Z" };
  const notCompared = (test, override) => ({
    file: `acceptance/x/${test.replace(/\W+/g, "-")}.spec.ts`,
    test,
    branch: { passed: 0, runs: 3 },
    base: null,
    fixTicket: null,
    ...(override ? { override } : {}),
  });
  const compared = { file: "acceptance/a.spec.ts", test: "adds a thing", branch: { passed: 0, runs: 3 }, base: { passed: 3, runs: 3 }, fixTicket: null };
  // The full example's library with these failures added to brokeIt. A run
  // with one that couldn't be compared compared nothing (baseCommit null).
  const withBroke = (...cases) =>
    full((d) => {
      if (cases.some((c) => c.base === null)) {
        d.library.baseCommit = null;
        d.library.failed -= d.library.unreliable.length;
        d.library.total -= d.library.unreliable.length;
        d.library.unreliable = [];
      }
      d.library.brokeIt.push(...cases);
      d.library.failed += cases.length;
      d.library.total += cases.length;
    });

  test("on a failure that couldn't be compared: valid", () => assert.deepEqual(validateEvidence(withBroke(notCompared("lists payments", WORD))), []));
  test("on a failure that was compared (it passes on the base): refused, saying this ticket broke it", () =>
    oneError(withBroke({ ...compared, override: WORD }), "library.brokeIt[0].override", /was compared with the base can't be overridden: it passes there and fails on this branch, so this ticket broke it/));
  test("on an already broken or unreliable case: refused", () => {
    oneError(full((d) => (d.library.unreliable[0].override = WORD)), "library.unreliable[0].override", /only for a failure in brokeIt that couldn't be compared .*a case in unreliable/);
    assert.ok(validateEvidence(full((d) => (d.library.unreliable[0].base = null, d.library.unreliable[0].override = WORD))).some((e) => /^library\.unreliable\[0\]\.override: .*a case in unreliable/.test(e)));
    const already = full((d) => {
      d.library.alreadyBroken.push({ ...notCompared("exports a CSV"), base: { passed: 0, runs: 3 }, override: WORD });
      d.library.failed += 1;
      d.library.total += 1;
    });
    oneError(already, "library.alreadyBroken[0].override", /a case in alreadyBroken/);
  });
  test("for a case not in the library: there's nowhere to put one (it goes on the case)", () => {
    oneError(full((d) => (d.library.overrides = [{ file: "acceptance/x.spec.ts", test: "gone", ...WORD }])), "library.overrides", /isn't a key of this format/);
    oneError(full((d) => (d.overrides = [])), "overrides", /isn't a key of this format/);
  });
  test("missing the owner's note, the commit or the time, or with them wrong: refused", () => {
    for (const k of ["note", "givenAt", "givenOn"]) {
      const { [k]: _, ...rest } = WORD;
      oneError(withBroke(notCompared("lists payments", rest)), `library.brokeIt[0].override.${k}`, /is missing/);
    }
    oneError(withBroke(notCompared("lists payments", { ...WORD, note: "  " })), "library.brokeIt[0].override.note", /must not be empty/);
    oneError(withBroke(notCompared("lists payments", { ...WORD, givenAt: "3f9c2a7" })), "library.brokeIt[0].override.givenAt", /full commit SHA/);
    oneError(withBroke(notCompared("lists payments", { ...WORD, givenOn: "yesterday" })), "library.brokeIt[0].override.givenOn", /UTC ISO 8601/);
    oneError(withBroke(notCompared("lists payments", { ...WORD, by: "the owner" })), "library.brokeIt[0].override.by", /isn't a key/);
    oneError(withBroke(notCompared("lists payments", "yes")), "library.brokeIt[0].override", /must be an object/);
  });

  test("every failure that couldn't be compared overridden: ready", () =>
    assert.deepEqual(prReadiness(withBroke(notCompared("lists payments", WORD), notCompared("exports a CSV", { ...WORD, givenAt: OTHER })), HEAD), []));
  test("one left: not ready, naming it and why it counts", () =>
    assert.deepEqual(prReadiness(withBroke(notCompared("lists payments", WORD), notCompared("exports a CSV")), HEAD), [
      '"exports a CSV" (acceptance/x/exports-a-CSV.spec.ts) fails on this branch and couldn\'t be compared with main, so it counts as broken by this ticket; only the owner can say it isn\'t this ticket\'s',
    ]));
  test("a failure that was compared still holds it back when every other is overridden", () => {
    // A real run never mixes them: one that compared has no un-compared
    // case (below). Hand-mixed, the file is invalid, so still not ready.
    const mixed = withBroke(notCompared("lists payments", WORD), compared);
    mixed.library.baseCommit = OTHER;
    const r = prReadiness(mixed, HEAD);
    assert.equal(r.length, 1);
    assert.match(r[0], /isn't valid .*library\.brokeIt\[0\]\.base: is null, but this run compared against the base/);
    assert.deepEqual(prReadiness(withBroke(compared), HEAD), ['this ticket broke "adds a thing" (acceptance/a.spec.ts): it passes on main and fails on this branch']);
  });
  test("a run that didn't compare (baseCommit null) sorted nothing: no already broken or unreliable cases, and no brokeIt case with a base (R16)", () => {
    const d = withBroke(notCompared("lists payments", WORD));
    d.library.alreadyBroken.push({ ...compared, test: "was broken before", base: { passed: 0, runs: 3 } });
    d.library.unreliable.push({ ...compared, test: "flaky", branch: { passed: 1, runs: 3 } });
    d.library.brokeIt.push(compared);
    d.library.failed += 3;
    d.library.total += 3;
    assert.deepEqual(validateEvidence(d), [
      "library.alreadyBroken: must be empty when baseCommit is null: a run that didn't compare against the base sorted nothing, so every outside failure is in brokeIt with base null",
      "library.unreliable: must be empty when baseCommit is null: a run that didn't compare against the base sorted nothing, so every outside failure is in brokeIt with base null",
      "library.brokeIt[1].base: must be null when baseCommit is null: the run didn't compare against the base",
    ]);
    assert.match(prReadiness(d, HEAD)[0], /isn't valid/);
    // Nothing failed outside the ticket: a run with no baseCommit is fine.
    assert.deepEqual(validateEvidence(full((d) => Object.assign(d.library, { baseCommit: null, unreliable: [], failed: 0, total: 5 }))), []);
  });
  test("a run that compared against the base (baseCommit set) can't hold a failure that wasn't compared", () => {
    const d = withBroke(notCompared("lists payments", WORD), notCompared("exports a CSV"));
    d.library.baseCommit = OTHER;
    const errors = validateEvidence(d);
    assert.deepEqual(errors, [
      'library.brokeIt[0].base: is null, but this run compared against the base (baseCommit "bbbbbbb"), so every failure it sorted was re-run there',
      'library.brokeIt[1].base: is null, but this run compared against the base (baseCommit "bbbbbbb"), so every failure it sorted was re-run there',
    ]);
  });
  test("the gates' form quotes the case's text", () =>
    assert.match(prReadiness(withBroke(notCompared("lists payments")), HEAD, { quote: true })[0], /^"lists payments" \("acceptance\/x\/lists-payments\.spec\.ts"\) fails on this branch and couldn't be compared with "main"/));
});
