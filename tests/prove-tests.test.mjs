// node --test tests/
// The tests-fail-before check (scripts/prove-tests.mjs) on copies of the
// sample app, with branches whose commits are made here: each kind of test a
// ticket adds lands in its bucket, the temporary worktrees are gone
// afterwards (after a failure too), and the real node_modules survives.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { commitAll, fixtureRepo, git, kit, plugin, runScript, tempDir } from "./setup-helpers.mjs";

const root = tempDir("orch-kit-prove-test-");
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const edit = (dir, file, from, to) => {
  const text = fs.readFileSync(path.join(dir, file), "utf8");
  assert.ok(text.includes(from), `${file} has no ${from}`);
  fs.writeFileSync(path.join(dir, file), text.replace(from, to));
};

// A copy of the sample app on main, with a node_modules (gitignored, as in
// the fixture) holding a package the branch's tests import and a marker file;
// then a branch `ticket` with what `change` does committed.
function scenario(name, change) {
  const dir = path.join(root, name);
  fixtureRepo(dir);
  write(dir, "node_modules/fake-dep/package.json", JSON.stringify({ name: "fake-dep", type: "module", exports: "./index.mjs" }));
  write(dir, "node_modules/fake-dep/index.mjs", "export const answer = 42;\n");
  write(dir, "node_modules/marker.txt", "the real node_modules\n");
  git(dir, "checkout", "-q", "-b", "ticket");
  change(dir);
  commitAll(dir, "the ticket");
  return dir;
}

// Runs the check with its temporary folder pointed at a folder of its own,
// so the test can see whether anything was left there.
function prove(dir, args, name = path.basename(dir)) {
  const tmp = path.join(root, `${name}-tmp-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(tmp);
  const r = runScript("prove-tests.mjs", args, dir, { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
  let section = null;
  try {
    section = JSON.parse(r.stdout);
  } catch {}
  return { ...r, section, tmp };
}
const byName = (section) => Object.fromEntries(section.tests.map((t) => [`${t.file}: ${t.name}`, t]));

// The checks every run must leave behind it: no temporary worktree in git's
// list or on disk, and the real node_modules as it was.
function assertCleanedUp(dir, tmp) {
  assert.deepEqual(fs.readdirSync(tmp), [], "the temporary folder still holds something");
  const listed = git(dir, "worktree", "list", "--porcelain").split(/\r?\n/).filter((l) => l.startsWith("worktree "));
  assert.equal(listed.length, 1, `worktrees left: ${listed.join(", ")}`);
  assert.equal(fs.readFileSync(path.join(dir, "node_modules", "marker.txt"), "utf8"), "the real node_modules\n");
  assert.equal(fs.readFileSync(path.join(dir, "node_modules", "fake-dep", "index.mjs"), "utf8"), "export const answer = 42;\n");
}

// The ticket: each kind of test a ticket adds.
function ticket(dir) {
  // A feature: a new module, and a test of it (which also needs a package
  // from node_modules).
  write(dir, "src/receipts.mjs", 'export const receipt = (r) => `Refund ${r.id}: ${r.amount}`;\n');
  write(
    dir,
    "test/receipts.test.mjs",
    `import assert from "node:assert/strict";
import { test } from "node:test";
import { answer } from "fake-dep";
import { receipt } from "../src/receipts.mjs";
test("prints a receipt", () => { assert.equal(answer, 42); assert.equal(receipt({ id: 1, amount: "2.50" }), "Refund 1: 2.50"); });
`,
  );
  // A behaviour change: refunds up to 2000 now, and its test changed.
  edit(dir, "src/refunds.mjs", "if (pence > 100000) return { error: \"Refunds over 1000.00 need a manager\" };", "if (pence > 200000) return { error: \"Refunds over 2000.00 need a manager\" };");
  edit(dir, "test/refunds.test.mjs", 'assert.equal(parseAmount("1000.01").error, "Refunds over 1000.00 need a manager");', 'assert.equal(parseAmount("2000.01").error, "Refunds over 2000.00 need a manager");');
  // A refactor-style test: passes before and after.
  // A new method on an existing object: the test hits a TypeError on the base.
  edit(dir, "src/refunds.mjs", "    list: () => refunds.slice(),", "    list: () => refunds.slice(),\n    remove(id) { refunds.splice(refunds.findIndex((r) => r.id === id), 1); },");
  fs.appendFileSync(
    path.join(dir, "test/refunds.test.mjs"),
    `test("formats whole pounds", () => assert.equal(formatPence(1200), "12.00"));
test("the store can remove a refund", () => { const s = createStore(); s.add(100); s.remove(1); assert.equal(s.list().length, 0); });
`,
  );
  // A new export of an existing module: on the base the file can't even
  // load, so every test in it couldn't run.
  fs.appendFileSync(path.join(dir, "src/refunds.mjs"), "export const isRefundable = (pence) => pence > 0;\n");
  write(
    dir,
    "test/refundable.test.mjs",
    `import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isRefundable } from "../src/refunds.mjs";
describe("refundable", () => {
  test("a positive amount is", () => assert.equal(isRefundable(5), true));
  test("nothing isn't", () => assert.equal(isRefundable(0), false));
});
`,
  );
  // Not unit tests: an acceptance spec, and a file that isn't a test.
  write(dir, "acceptance/refunds/refund.spec.mjs", 'throw new Error("acceptance specs are not run by prove-tests");\n');
  write(dir, "src/notes.mjs", "export const note = 1;\n");
}

describe("prove-tests: the buckets", () => {
  let dir;
  let r;
  before(() => {
    dir = scenario("buckets", ticket);
    r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
  });

  test("exits 0 and prints the testsFailBefore section, pinned to HEAD and the merge base", () => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.section.commit, git(dir, "rev-parse", "HEAD"));
    assert.equal(r.section.baseCommit, git(dir, "rev-parse", "main"));
    assert.match(r.section.command, /^node --test .*<report>.*<file>$/);
  });
  test("a feature test that imports a new module couldn't run on the base", () => {
    const t = byName(r.section)["test/receipts.test.mjs: prints a receipt"];
    assert.equal(t.bucket, "could-not-run-on-base");
    assert.match(t.excerpt, /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '.*receipts\.mjs'/);
    assert.doesNotMatch(t.excerpt, /orch-kit-prove-/, "the excerpt names the temporary folder");
  });
  test("a behaviour-change test whose assertion fails on the base failed on the base", () => {
    const t = byName(r.section)["test/refunds.test.mjs: refuses what isn't a positive amount up to 1000"];
    assert.equal(t.bucket, "failed-on-base");
    assert.match(t.excerpt, /^AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:/);
    assert.match(t.excerpt, /Refunds over 1000\.00 need a manager/);
  });
  test("a refactor test that passes either way passed on the base, with no excerpt", () => {
    assert.deepEqual(byName(r.section)["test/refunds.test.mjs: formats whole pounds"], { file: "test/refunds.test.mjs", name: "formats whole pounds", bucket: "passed-on-base", excerpt: "" });
    assert.equal(byName(r.section)["test/refunds.test.mjs: formats pence"].bucket, "passed-on-base");
  });
  test("a test that hits a TypeError (a method the base lacks) couldn't run on the base", () => {
    const t = byName(r.section)["test/refunds.test.mjs: the store can remove a refund"];
    assert.equal(t.bucket, "could-not-run-on-base");
    assert.equal(t.excerpt, "TypeError: s.remove is not a function");
  });
  test("a file that can't load on the base: every test in it couldn't run, named with its describe", () => {
    for (const name of ["refundable > a positive amount is", "refundable > nothing isn't"]) {
      const t = byName(r.section)[`test/refundable.test.mjs: ${name}`];
      assert.equal(t?.bucket, "could-not-run-on-base", name);
      assert.match(t.excerpt, /^SyntaxError: The requested module '\.\.\/src\/refunds\.mjs' does not provide an export named 'isRefundable'$/);
    }
  });
  test("only the branch's test files, never acceptance/ or other files", () => {
    assert.deepEqual([...new Set(r.section.tests.map((t) => t.file))].sort(), ["test/receipts.test.mjs", "test/refundable.test.mjs", "test/refunds.test.mjs"]);
    assert.equal(r.section.tests.length, 9);
  });
  test("the base run used only the branch's test files: the base's code stayed the base's", () => {
    // If src/refunds.mjs had come across, the behaviour test would pass.
    assert.notEqual(byName(r.section)["test/refunds.test.mjs: refuses what isn't a positive amount up to 1000"].bucket, "passed-on-base");
  });
  test("the output is a valid testsFailBefore section of an evidence file", () => {
    const full = JSON.parse(fs.readFileSync(path.join(kit, "tests", "fixtures", "evidence", "full.json"), "utf8"));
    assert.deepEqual(validateEvidence({ ...full, testsFailBefore: r.section }), []);
  });
  test("the temporary worktrees are gone, and the real node_modules is still there", () => assertCleanedUp(dir, r.tmp));
  test("the ticket worktree is untouched", () => assert.equal(git(dir, "status", "--porcelain"), ""));
});

describe("prove-tests: a test that fails on the branch", () => {
  let dir;
  let r;
  before(() => {
    dir = scenario("broken", (d) => {
      ticket(d);
      fs.appendFileSync(path.join(d, "test/greet.test.mjs"), 'test("greets loudly", () => assert.equal(greet("Ada"), "HELLO, ADA!"));\n');
    });
    r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
  });
  test("exits 1, naming the failing test, and prints no section", () => {
    assert.equal(r.status, 1);
    assert.match(r.stderr, /fail on the branch/);
    assert.match(r.stderr, /test\/greet\.test\.mjs: "greets loudly": AssertionError/);
    assert.equal(r.stdout, "");
  });
  test("the temporary worktrees are gone, and the real node_modules is still there", () => assertCleanedUp(dir, r.tmp));
});

describe("prove-tests: a test file that can't load on the branch", () => {
  test("exits 1 and cleans up", () => {
    const dir = scenario("noload", (d) => write(d, "test/broken.test.mjs", 'import { nothing } from "../src/greet.mjs";\nimport { test } from "node:test";\ntest("x", () => {});\n'));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /test\/broken\.test\.mjs: the file failed to run: SyntaxError: .*'nothing'/);
    assertCleanedUp(dir, r.tmp);
  });
});

describe("prove-tests: no new or changed tests", () => {
  test("still prints the section, with tests: [], and says so on stderr", () => {
    const dir = scenario("notests", (d) => edit(d, "src/greet.mjs", "Hello", "Hi"));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.section.tests, []);
    assert.equal(r.section.commit, git(dir, "rev-parse", "HEAD"));
    assert.equal(r.section.baseCommit, git(dir, "rev-parse", "main"));
    assert.match(r.stderr, /No test files were added or changed/);
    assertCleanedUp(dir, r.tmp);
  });
});

describe("prove-tests: options", () => {
  let dir;
  before(() => {
    dir = scenario("options", ticket);
  });
  test("--command with {file} and {report}: any runner that writes the jest-shaped report", () => {
    const reporter = pathToFileURL(path.join(plugin, "scripts", "node-test-json-reporter.mjs")).href;
    const template = `node --test --test-reporter=${reporter} --test-reporter-destination={report} {file}`;
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", template]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.section.command, `node --test --test-reporter=${reporter} --test-reporter-destination=<report> <file>`);
    const t = byName(r.section);
    assert.equal(t["test/receipts.test.mjs: prints a receipt"].bucket, "could-not-run-on-base");
    assert.equal(t["test/refunds.test.mjs: refuses what isn't a positive amount up to 1000"].bucket, "failed-on-base");
    assert.equal(t["test/refunds.test.mjs: formats whole pounds"].bucket, "passed-on-base");
    assertCleanedUp(dir, r.tmp);
  });
  test("--command that writes no report: exits 1 and cleans up", () => {
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", "node -e \"\" {file} {report}"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /wrote no JSON report/);
    assertCleanedUp(dir, r.tmp);
  });
  test("--files names the files instead", () => {
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test", "--files", "test/greet.test.mjs"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.section.tests.map((t) => [t.file, t.bucket]),
      [
        ["test/greet.test.mjs", "passed-on-base"],
        ["test/greet.test.mjs", "passed-on-base"],
      ],
    );
  });
  test("--files with a file that isn't at HEAD: exits 1", () => {
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test", "--files", "test/nope.test.mjs"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /test\/nope\.test\.mjs isn't a file at HEAD/);
  });
  test("--out writes the section to a file instead", () => {
    const out = path.join(root, "out", "tfb.json");
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test", "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    const section = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(section.tests.length, 9);
    assert.deepEqual(fs.readdirSync(path.dirname(out)), ["tfb.json"]);
  });
  test("a base git doesn't know: exits 1", () => {
    const r = prove(dir, ["--worktree", dir, "--base", "no-such-branch", "--runner", "node-test"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"no-such-branch" isn't a commit or branch/);
  });
  test("--help prints the usage and exits 0", () => {
    const r = prove(dir, ["--help"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Usage: orchestrator-kit-prove-tests --worktree <dir> --base <ref>/);
  });
  for (const [why, args, message] of [
    ["no --base", ["--worktree", ".", "--runner", "node-test"], /--base <ref> is required/],
    ["no --worktree", ["--base", "main", "--runner", "node-test"], /--worktree <dir> is required/],
    ["neither a runner nor a command", ["--worktree", ".", "--base", "main"], /Give one of --runner node-test or --command/],
    ["both a runner and a command", ["--worktree", ".", "--base", "main", "--runner", "node-test", "--command", "x {file} {report}"], /Give one of/],
    ["an unknown runner", ["--worktree", ".", "--base", "main", "--runner", "jest"], /--runner must be node-test/],
    ["a command without {report}", ["--worktree", ".", "--base", "main", "--command", "npx vitest run {file}"], /must contain \{file\} .* and \{report\}/],
    ["an unknown option", ["--worktree", ".", "--base", "main", "--runner", "node-test", "--fast"], /Unknown option --fast/],
  ])
    test(`usage error (${why}): exits 2`, () => {
      const r = prove(dir, args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, message);
      assert.match(r.stderr, /Usage: orchestrator-kit-prove-tests/);
    });
});
