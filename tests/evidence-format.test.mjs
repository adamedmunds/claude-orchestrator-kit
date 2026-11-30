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
    for (const bad of ["2026-11-30", "2026-11-30T14:05:09+01:00", "yesterday", "2026-13-40T99:00:00Z"])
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
    test("OWNER CHECK may say the owner deferred it, and nothing else", () => {
      const check = (owner) =>
        full((d) => {
          const i = item(d, "AC5");
          i.status = "OWNER CHECK";
          if (owner === undefined) delete i.owner;
          else i.owner = owner;
        });
      assert.deepEqual(validateEvidence(check(undefined)), []);
      assert.deepEqual(validateEvidence(check({ deferred: true })), []);
      oneError(check({ deferred: "yes" }), "checklist[4].owner.deferred", /true or false/);
      oneError(check({ deferred: true, note: "x" }), "checklist[4].owner.note", /isn't a key/);
    });
    test("owner is only for the OWNER statuses", () =>
      oneError(full((d) => (d.checklist[0].owner = { deferred: true })), "checklist[0].owner", /only for OWNER CHECK and OWNER CONFIRMED/));
  });

  describe("evidence entries", () => {
    const entry = (e) => full((d) => (d.checklist[0].evidence = [e]));
    const at = "checklist[0].evidence[0]";
    test("every type in the spec's table is accepted", () => {
      const ok = [
        { type: "test", file: "test/a.test.mjs", name: "a" },
        { type: "query", command: "psql -c 'select 1'", output: "1", expect: { contains: ["1"] } },
        { type: "query", command: "psql -c 'select 1'", output: "", expect: { equals: "" } },
        { type: "request", method: "GET", url: "http://localhost:3100/health", status: 200 },
        { type: "file", path: "files/export.csv", caption: "" },
        { type: "manual", text: "Dragged the card to the second column; it stayed there after a reload." },
      ];
      for (const e of ok) assert.deepEqual(validateEvidence(entry(e)), [], JSON.stringify(e));
    });
    test("an unknown type is an error", () => oneError(entry({ type: "video", path: "v.webm" }), `${at}.type`, /must be one of/));
    test("evidence paths are relative to the evidence folder, with forward slashes and no ..", () => {
      const shot = (p) => entry({ type: "screenshot", path: p, caption: "" });
      oneError(shot("C:/notes/x.png"), `${at}.path`, /not absolute/);
      oneError(shot("/tmp/x.png"), `${at}.path`, /not absolute/);
      oneError(shot("screens\\x.png"), `${at}.path`, /forward slashes/);
      oneError(shot("../x.png"), `${at}.path`, /\.\./);
      oneError(shot("a//x.png"), `${at}.path`, /\/\//);
      oneError(shot(""), `${at}.path`, /relative to the evidence folder/);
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
      oneError(entry({ type: "request", method: "GET", url: "/", status: 99 }), `${at}.status`));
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
    assert.deepEqual(validateEvidence(full((d) => (d.library.unreliable[0].base = null))), []);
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
    assert.match(r[0], /covers commit 3f9c2a7, not bbbbbbb: re-verify/);
    for (const id of ["AC1", "AC2", "AC3", "AC4"]) assert.ok(r.some((m) => m.startsWith(`${id} (`) && /checked at 3f9c2a7/.test(m)), id);
    assert.ok(r.some((m) => /changed-cases check ran at 3f9c2a7/.test(m)));
    assert.ok(r.some((m) => /tests-fail-before check ran on the tests at 3f9c2a7/.test(m)));
    // Owner confirmations carry over; the library may have run earlier.
    assert.ok(!r.some((m) => m.startsWith("AC5") || /library/.test(m)), r.join("\n"));
    assert.equal(r.length, 7);
  });

  test("one item checked at an older commit holds it back", () => {
    const r = prReadiness(full((d) => (d.checklist[1].checkedAt = OTHER)), HEAD);
    assert.deepEqual(r, [`AC2 (${FULL.checklist[1].text}) was checked at bbbbbbb, not 3f9c2a7`]);
  });

  test("a FAIL holds it back", () =>
    assert.deepEqual(prReadiness(full((d) => (d.checklist[0].status = "FAIL")), HEAD), [`AC1 (${FULL.checklist[0].text}) is FAIL`]));

  test("an OWNER CHECK holds it back unless the owner deferred it", () => {
    const owner = (o) =>
      full((d) => {
        const i = item(d, "AC5");
        i.status = "OWNER CHECK";
        if (o) i.owner = o;
        else delete i.owner;
      });
    assert.match(prReadiness(owner(null), HEAD).join(), /AC5 .* needs the owner's check/);
    assert.match(prReadiness(owner({ deferred: false }), HEAD).join(), /AC5 .* needs the owner's check/);
    assert.deepEqual(prReadiness(owner({ deferred: true }), HEAD), []);
  });

  test("a flagged change without a reason holds it back", () => {
    for (const reason of [null, "", "  "])
      assert.deepEqual(prReadiness(full((d) => (d.changedCases.flagged[0].reason = reason)), HEAD), [
        'the change to acceptance/refunds/refund.spec.ts ("issue a refund") (assertion-changed) has no reason',
      ]);
  });

  test("the changed-cases check and the library must have run", () => {
    assert.deepEqual(prReadiness(full((d) => (d.changedCases = null)), HEAD), ["the changed-cases check hasn't run"]);
    assert.deepEqual(prReadiness(full((d) => (d.library = null)), HEAD), ["the acceptance library hasn't run"]);
  });

  test("tests-fail-before is optional, but when present it must be from this commit", () => {
    assert.deepEqual(prReadiness(full((d) => (d.testsFailBefore = null)), HEAD), []);
    assert.equal(prReadiness(full((d) => (d.testsFailBefore.commit = OTHER)), HEAD).length, 1);
  });

  test("a library case this ticket broke holds it back; one run at an older commit doesn't", () => {
    const broke = { file: "acceptance/a.spec.ts", test: "adds a thing", branch: { passed: 0, runs: 3 }, base: { passed: 3, runs: 3 }, fixTicket: null };
    assert.deepEqual(prReadiness(full((d) => (d.library.brokeIt = [broke])), HEAD), [
      'this ticket broke "adds a thing" (acceptance/a.spec.ts): it passes on main and fails on the branch',
    ]);
    assert.deepEqual(prReadiness(full((d) => (d.library.commit = OTHER)), HEAD), []);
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
    assert.match(no.stdout, /^Not ready for a PR at bbbbbbb:\n {2}- the evidence covers commit 3f9c2a7/);
    assert.equal(run("ready", path.join(tmp, "nope.json"), "--head", HEAD).status, 1);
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
});
