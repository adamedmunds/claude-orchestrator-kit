// node --test tests/
// Reading JSON test reports and sorting a test into a tests-fail-before
// bucket (scripts/test-report.mjs), and the kit's node:test reporter that
// writes the same report shape (scripts/node-test-json-reporter.mjs).
//
// tests/fixtures/test-reports/*.json are hand-written in the shapes the real
// tools document: jest.json is jest's `--json --outputFile` output (the
// AggregatedResult / AssertionResult types of @jest/test-result: a failed
// expect() carries failureDetails[].matcherResult, a node assert failure the
// AssertionError's own fields, a file that couldn't load is a failed
// testResults entry with a "Test suite failed to run" message and no
// assertionResults); vitest.json is vitest's `--reporter=json` output (its
// JsonTestResults type, the jest shape without failureDetails: chai's
// "AssertionError: expected … to …" messages, status "skipped", a file that
// couldn't load reported as "Failed to load url …").
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { baseBucket, excerptOf, isAssertionFailure, isTestFile, readReport, ReportError, resultsForFile } from "../plugins/orchestrator-kit/scripts/test-report.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (name) => fs.readFileSync(path.join(kit, "tests", "fixtures", "test-reports", name), "utf8");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-test-report-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

// The bucket and excerpt of the test called `title` in `file`, as if this
// report were the run on the base.
function bucketOf(report, file, title) {
  const entry = resultsForFile(report, file);
  const t = entry?.tests.find((x) => x.titlePath.at(-1) === title) ?? null;
  return baseBucket(t, entry);
}

describe("which files are tests", () => {
  for (const f of ["src/refunds.test.ts", "src/refunds.spec.mjs", "test/helpers.js", "tests/api/refunds.cts", "src/__tests__/Refund.tsx", "packages/a/test/x.jsx", "scripts/acceptance/x.test.ts", "test/acceptance/x.mjs"])
    test(`${f} is a test file`, () => assert.equal(isTestFile(f), true));
  for (const f of ["src/refunds.ts", "acceptance/x.spec.ts", "acceptance/refunds/refund.spec.ts", "acceptance/test/helper.mjs", "test/data.json", "node_modules/x/test/a.js", "packages/a/node_modules/x/a.test.js", "src/testing.mjs", "contest/a.js"])
    test(`${f} isn't`, () => assert.equal(isTestFile(f), false));
});

describe("reading reports", () => {
  test("a jest report: every test, with its describe titles", () => {
    const report = readReport(fixture("jest.json"));
    assert.equal(report.length, 2);
    const refunds = resultsForFile(report, "src/refunds.test.js");
    assert.deepEqual(
      refunds.tests.map((t) => [t.titlePath, t.status]),
      [
        [["refunds", "leaves the rest refundable"], "passed"],
        [["refunds", "limits", "refuses more than was paid"], "failed"],
        [["refunds", "can be cancelled"], "failed"],
        [["refunds", "rounds to the penny"], "failed"],
        [["refunds", "emails a receipt"], "pending"],
        [["refunds", "refunds to a gift card"], "todo"],
        [["refunds", "refuses more than the total (toThrow, a pattern)"], "failed"],
        [["refunds", "refuses more than the total (toThrow, a class)"], "failed"],
        [["refunds", "refuses more than the total (assert.throws)"], "failed"],
        [["refunds", "refuses more than the total (no check on the base)"], "failed"],
      ],
    );
  });
  test("a file is found by its path's end, not another file's", () => {
    const report = readReport(fixture("vitest.json"));
    assert.equal(resultsForFile(report, "src/receipts.test.ts").name, "/home/dev/shop/src/receipts.test.ts");
    assert.equal(resultsForFile(report, "other/refunds.test.ts"), null);
    assert.equal(resultsForFile(report, "s.test.ts"), null);
  });
  test("a report's only entry is never taken for another file", () => {
    const report = [{ name: "C:\\Users\\RUNNER~1\\AppData\\x\\test\\other.test.mjs", status: "passed", message: "", tests: [] }];
    assert.equal(resultsForFile(report, "test/a.test.mjs"), null);
    assert.equal(resultsForFile(report, "test/other.test.mjs").name, report[0].name);
  });
  test("what isn't a jest-shaped report is a ReportError", () => {
    assert.throws(() => readReport("not json"), ReportError);
    assert.throws(() => readReport("{}"), ReportError);
    assert.throws(() => readReport('{"testResults":[{"assertionResults":[{"status":"passed"}]}]}'), ReportError);
  });
});

describe("buckets from a jest report", () => {
  const report = readReport(fixture("jest.json"));
  const file = "src/refunds.test.js";
  test("passed -> passed-on-base, no excerpt", () => assert.deepEqual(bucketOf(report, file, "leaves the rest refundable"), { bucket: "passed-on-base", excerpt: "" }));
  test("a failed expect() (matcherResult) -> failed-on-base, with expected and received, no colour codes", () =>
    assert.deepEqual(bucketOf(report, file, "refuses more than was paid"), {
      bucket: "failed-on-base",
      excerpt: "Error: expect(received).toBe(expected) // Object.is equality\nExpected: 3000\nReceived: 5000",
    }));
  test("a TypeError -> could-not-run-on-base", () =>
    assert.deepEqual(bucketOf(report, file, "can be cancelled"), { bucket: "could-not-run-on-base", excerpt: "TypeError: store.cancel is not a function" }));
  test("a node assert failure (ERR_ASSERTION) -> failed-on-base", () =>
    assert.deepEqual(bucketOf(report, file, "rounds to the penny"), {
      bucket: "failed-on-base",
      excerpt: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n1250 !== 1251",
    }));
  test("skipped (pending) or todo on the base -> could-not-run-on-base", () => {
    assert.equal(bucketOf(report, file, "emails a receipt").bucket, "could-not-run-on-base");
    assert.equal(bucketOf(report, file, "refunds to a gift card").bucket, "could-not-run-on-base");
  });
  test("toThrow whose function hit a TypeError (the method isn't there) -> could-not-run-on-base", () => {
    assert.equal(bucketOf(report, file, "refuses more than the total (toThrow, a pattern)").bucket, "could-not-run-on-base");
    assert.equal(bucketOf(report, file, "refuses more than the total (toThrow, a class)").bucket, "could-not-run-on-base");
  });
  test("node's assert.throws whose input was a TypeError -> could-not-run-on-base", () =>
    assert.equal(bucketOf(report, file, "refuses more than the total (assert.throws)").bucket, "could-not-run-on-base"));
  test("toThrow whose function didn't throw (the base has no such check) -> failed-on-base", () =>
    assert.equal(bucketOf(report, file, "refuses more than the total (no check on the base)").bucket, "failed-on-base"));
  test("a file that failed to run -> could-not-run-on-base for its tests, with the reason", () =>
    assert.deepEqual(bucketOf(report, "src/receipts.test.js", "prints a receipt"), {
      bucket: "could-not-run-on-base",
      excerpt: "Cannot find module '../src/receipts' from 'src/receipts.test.js'\n1 | import { receipt } from '../src/receipts';",
    }));
  test("a test missing from a file that ran -> could-not-run-on-base", () =>
    assert.deepEqual(bucketOf(report, file, "a test the base doesn't have"), { bucket: "could-not-run-on-base", excerpt: "the test wasn't in the base run's report" }));
  test("a file missing from the report -> could-not-run-on-base", () =>
    assert.deepEqual(baseBucket(null, null), { bucket: "could-not-run-on-base", excerpt: "the test file wasn't in the base run's report" }));
});

describe("buckets from a vitest report", () => {
  const report = readReport(fixture("vitest.json"));
  const file = "src/refunds.test.ts";
  test("passed -> passed-on-base", () => assert.equal(bucketOf(report, file, "leaves the rest refundable").bucket, "passed-on-base"));
  test("AssertionError: expected … -> failed-on-base", () =>
    assert.deepEqual(bucketOf(report, file, "refuses more than was paid"), { bucket: "failed-on-base", excerpt: "AssertionError: expected 5000 to be 3000 // Object.is equality" }));
  test("a first line \"expected … to …\" -> failed-on-base", () => assert.equal(bucketOf(report, file, "keeps the order").bucket, "failed-on-base"));
  test("a TypeError -> could-not-run-on-base", () =>
    assert.deepEqual(bucketOf(report, file, "can be cancelled"), { bucket: "could-not-run-on-base", excerpt: "TypeError: store.cancel is not a function" }));
  test("toThrow that got a TypeError instead (\"but got '… is not a function'\") -> could-not-run-on-base", () =>
    assert.equal(bucketOf(report, file, "refuses more than the total (toThrow)").bucket, "could-not-run-on-base"));
  test("toThrow that got a SyntaxError instead (\"but got 'SyntaxError: …'\") -> could-not-run-on-base", () =>
    assert.equal(bucketOf(report, file, "reads the refund file (toThrow)").bucket, "could-not-run-on-base"));
  test("skipped or todo -> could-not-run-on-base", () => {
    assert.equal(bucketOf(report, file, "emails a receipt").bucket, "could-not-run-on-base");
    assert.equal(bucketOf(report, file, "refunds to a gift card").bucket, "could-not-run-on-base");
  });
  test("a file that failed to load -> could-not-run-on-base, with the reason", () =>
    assert.deepEqual(bucketOf(report, "src/receipts.test.ts", "prints a receipt"), {
      bucket: "could-not-run-on-base",
      excerpt: "Failed to load url ../src/receipts (resolved id: ../src/receipts) in /home/dev/shop/src/receipts.test.ts. Does the file exist?",
    }));
});

describe("what counts as an assertion failure", () => {
  const failed = (message, details = []) => ({ titlePath: ["t"], status: "failed", messages: [message], details });
  test("an error whose stack mentions AssertionError further down is not one", () =>
    assert.equal(isAssertionFailure(failed("TypeError: x is not a function\n    at AssertionError.check (/a.js:1:1)")), false));
  test("an error thrown from a hook is not one", () => assert.equal(isAssertionFailure(failed('Error: connect ECONNREFUSED 127.0.0.1:5432\n    at beforeAll (/a.js:3:3)')), false));
  test("a module that's missing an export is not one", () =>
    assert.equal(isAssertionFailure(failed("SyntaxError: The requested module '../src/refunds.mjs' does not provide an export named 'cancel'")), false));
  test("jest's matcherResult is one, whatever the message says", () => assert.equal(isAssertionFailure(failed("thrown: odd", [{ matcherResult: { pass: false } }])), true));
  test("an expect() matcher line is one", () => assert.equal(isAssertionFailure(failed("expect(received).toEqual(expected) // deep equality")), true));
});

describe("excerpts", () => {
  test("skip the source line and caret, start at the error", () =>
    assert.equal(
      excerptOf("file:///repo/test/a.test.mjs:2\nimport { x } from '../src/a.mjs';\n         ^\nSyntaxError: The requested module '../src/a.mjs' does not provide an export named 'x'\n    at ModuleJob._instantiate (node:internal)\n\nNode.js v22.0.0"),
      "SyntaxError: The requested module '../src/a.mjs' does not provide an export named 'x'",
    ));
  test("at most three lines, each at most 200 characters", () => {
    const e = excerptOf(`Error: ${"x".repeat(300)}\nline 2\nline 3\nline 4`);
    assert.equal(e.split("\n").length, 3);
    assert.ok(e.split("\n")[0].length <= 200);
  });
});

// The kit's reporter for Node's own runner, on real node --test runs.
describe("node-test-json-reporter", () => {
  const reporter = pathToFileURL(path.join(kit, "plugins", "orchestrator-kit", "scripts", "node-test-json-reporter.mjs")).href;
  const dir = path.join(tmp, "reporter");
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "test", "a.test.mjs"),
    `import assert from "node:assert/strict";
import { describe, test } from "node:test";
describe("refunds", () => {
  describe("limits", () => {
    test("passes", () => {});
    test("fails an assertion", () => assert.equal(30, 50));
  });
  test("throws a TypeError", () => { undefined.x; });
});
test("has a subtest", async (t) => { await t.test("the subtest", () => {}); });
test.skip("is skipped", () => {});
test.todo("is to do");
`,
  );
  // How tests fail on a base that lacks the code they test, in ways that
  // look like assertions but aren't.
  fs.writeFileSync(
    path.join(dir, "test", "c.test.mjs"),
    `import assert from "node:assert/strict";
import { beforeEach, describe, it, test } from "node:test";
class Cart {}
test("throws: the method isn't there", () => assert.throws(() => new Cart().refund(10), /Insufficient/));
test("rejects: the method isn't there", async () => assert.rejects(async () => new Cart().refund(10), /Insufficient/));
test("throws: a class, the method isn't there", () => assert.throws(() => new Cart().refund(10), RangeError));
test("throws: an object, the method isn't there", () => assert.throws(() => new Cart().refund(10), { message: "Insufficient" }));
test("throws: an object, the input is a SyntaxError", () => assert.throws(() => JSON.parse("{"), { message: "missing amount" }));
test("try/catch: the method isn't there", () => { try { new Cart().refund(10); assert.fail("should throw"); } catch (e) { assert.match(e.message, /Insufficient/); } });
test("try/catch: the caught message compared", () => { let err; try { new Cart().refund(10); } catch (e) { err = e; } assert.equal(err?.message, "Insufficient funds"); });
test("try/catch: nothing thrown", () => { let err; try { new Cart(); } catch (e) { err = e; } assert.equal(err?.message, "Insufficient funds"); });
test("throws: nothing thrown", () => assert.throws(() => 1, /Insufficient/));
test("a plain Error whose message reads like chai's", () => { const e = new Error("expected refund to exist"); e.stack = "expected refund to exist\\n    at check (x.mjs:1:1)"; throw e; });
describe("a hook", () => {
  beforeEach(() => assert.ok(typeof new Cart().refund === "function", "setup: a cart can refund"));
  it("never reaches its body", () => {});
});
`,
  );
  fs.writeFileSync(path.join(dir, "test", "b.test.mjs"), `import { test } from "node:test";\nimport { missing } from "node:path";\ntest("never runs", () => {});\n`);
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const run = (file) => {
    const report = path.join(tmp, `${path.basename(file)}.json`);
    spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-reporter-destination=${report}`, file], { cwd: dir, env, encoding: "utf8" });
    return readReport(fs.readFileSync(report, "utf8"));
  };

  test("writes every test with its describe titles and status, subtests under their parent", () => {
    const report = run("test/a.test.mjs");
    const entry = resultsForFile(report, "test/a.test.mjs");
    assert.equal(entry.status, "failed");
    assert.deepEqual(
      entry.tests.map((t) => [t.titlePath, t.status]),
      [
        [["refunds", "limits", "passes"], "passed"],
        [["refunds", "limits", "fails an assertion"], "failed"],
        [["refunds", "throws a TypeError"], "failed"],
        [["has a subtest", "the subtest"], "passed"],
        [["is skipped"], "pending"],
        [["is to do"], "todo"],
      ],
    );
    const bucket = (title) => baseBucket(entry.tests.find((t) => t.titlePath.at(-1) === title), entry).bucket;
    assert.equal(bucket("fails an assertion"), "failed-on-base");
    assert.equal(bucket("throws a TypeError"), "could-not-run-on-base");
    assert.equal(bucket("passes"), "passed-on-base");
  });
  test("assertions whose input was a TypeError, and a failed hook, couldn't run; a missing throw failed", () => {
    const entry = resultsForFile(run("test/c.test.mjs"), "test/c.test.mjs");
    const bucket = (title) => baseBucket(entry.tests.find((t) => t.titlePath.at(-1) === title), entry).bucket;
    assert.equal(bucket("throws: the method isn't there"), "could-not-run-on-base");
    assert.equal(bucket("rejects: the method isn't there"), "could-not-run-on-base");
    assert.equal(bucket("throws: a class, the method isn't there"), "could-not-run-on-base");
    assert.equal(bucket("throws: an object, the method isn't there"), "could-not-run-on-base");
    assert.equal(bucket("throws: an object, the input is a SyntaxError"), "could-not-run-on-base");
    assert.equal(bucket("try/catch: the method isn't there"), "could-not-run-on-base");
    assert.equal(bucket("try/catch: the caught message compared"), "could-not-run-on-base");
    assert.equal(bucket("try/catch: nothing thrown"), "failed-on-base");
    assert.equal(bucket("throws: nothing thrown"), "failed-on-base");
    assert.equal(bucket("a plain Error whose message reads like chai's"), "could-not-run-on-base");
    assert.equal(bucket("never reaches its body"), "could-not-run-on-base");
  });
  test("a file that throws on import is a failed file with no tests and its error as the message", () => {
    const entry = resultsForFile(run("test/b.test.mjs"), "test/b.test.mjs");
    assert.equal(entry.status, "failed");
    assert.deepEqual(entry.tests, []);
    assert.match(excerptOf(entry.message), /^SyntaxError: The requested module 'node:path' does not provide an export named 'missing'$/);
    assert.deepEqual(baseBucket(null, entry), { bucket: "could-not-run-on-base", excerpt: excerptOf(entry.message) });
  });
});
