// node --test tests/
// The tests-fail-before check (scripts/prove-tests.mjs) on copies of the
// sample app, with branches whose commits are made here: each kind of test a
// ticket adds lands in its bucket, the temporary worktrees are gone
// afterwards (after a failure too), and the real node_modules survives.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
// then a branch `ticket` with what `change` does committed (and what
// `onMain` does committed to main first).
function scenario(name, change, onMain = null) {
  const dir = path.join(root, name);
  fixtureRepo(dir);
  if (onMain) {
    onMain(dir);
    commitAll(dir, "more on main");
  }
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
  edit(dir, "src/refunds.mjs", "    list: () => refunds.slice(),", "    list: () => refunds.slice(),\n    remove(id) { const i = refunds.findIndex((r) => r.id === id); if (i === -1) throw new Error(`no refund ${id}`); refunds.splice(i, 1); },");
  fs.appendFileSync(
    path.join(dir, "test/refunds.test.mjs"),
    `test("formats whole pounds", () => assert.equal(formatPence(1200), "12.00"));
test("the store can remove a refund", () => { const s = createStore(); s.add(100); s.remove(1); assert.equal(s.list().length, 0); });
test("removing an unknown refund throws", () => assert.throws(() => createStore().remove(99), /no refund 99/));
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
  test("an assert.throws whose function hit a TypeError on the base (no such method) couldn't run there", () => {
    const t = byName(r.section)["test/refunds.test.mjs: removing an unknown refund throws"];
    assert.equal(t.bucket, "could-not-run-on-base");
    assert.match(t.excerpt, /TypeError: .*remove is not a function/);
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
    assert.equal(r.section.tests.length, 10);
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
    const silent = path.join(root, "writes-nothing.mjs");
    fs.writeFileSync(silent, "// a runner that writes no report\n");
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", `node ${silent} {file} {report}`]);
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
    assert.equal(section.tests.length, 10);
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
    ["quotes around {file}", ["--worktree", ".", "--base", "main", "--command", 'npx vitest run "{file}" --outputFile={report}'], /don't quote in --command .*; the kit quotes \{file\} and \{report\} itself/],
    ["quotes around {report}", ["--worktree", ".", "--base", "main", "--command", "npx vitest run {file} --outputFile='{report}'"], /don't quote in --command/],
    ["a placeholder inside a quoted group", ["--worktree", ".", "--base", "main", "--command", 'node fake-runner.mjs "file: {file} " {report}'], /don't quote in --command/],
    ["a \" inside single quotes (cmd.exe knows only \")", ["--worktree", ".", "--base", "main", "--command", `node r.mjs '"' {file} '"' {report}`], /don't quote in --command/],
    ["a quote nowhere near a placeholder", ["--worktree", ".", "--base", "main", "--command", 'node -e "1" {file} {report}'], /don't quote in --command/],
    ["a backtick", ["--worktree", ".", "--base", "main", "--command", "node `r` {file} {report}"], /don't quote in --command/],
    ["cmd's ^ escape", ["--worktree", ".", "--base", "main", "--command", "node r.mjs ^& {file} {report}"], /don't quote in --command/],
  ])
    test(`usage error (${why}): exits 2`, () => {
      const r = prove(dir, args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, message);
      assert.match(r.stderr, /Usage: orchestrator-kit-prove-tests/);
    });
});

describe("prove-tests: fixtures and helpers in the test folders go to the base too", () => {
  test("a test of changed fixture data, with no code change, passes on the base: it proves nothing", () => {
    const dir = scenario(
      "support",
      (d) => {
        write(d, "test/fixtures/orders.json", '{ "count": 3 }\n');
        write(d, "test/orders.test.mjs", 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport { test } from "node:test";\ntest("there are three orders", () => assert.equal(JSON.parse(fs.readFileSync(new URL("./fixtures/orders.json", import.meta.url))).count, 3));\n');
      },
      (d) => write(d, "test/fixtures/orders.json", '{ "count": 2 }\n'),
    );
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 0, r.stderr);
    // Run against the base's orders.json the test would fail there and look
    // like proof of a code change; the branch's copy goes over, so it passes.
    assert.deepEqual(
      r.section.tests.map((t) => [t.file, t.bucket]),
      [["test/orders.test.mjs", "passed-on-base"]],
    );
    assertCleanedUp(dir, r.tmp);
  });
  test("a new helper in a test folder is copied, so a test using it still runs on the base", () => {
    const dir = scenario("helper", (d) => {
      write(d, "test/helpers/amounts.json", '["12", "0.07"]\n');
      write(d, "test/amounts.test.mjs", 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport { test } from "node:test";\nimport { parseAmount } from "../src/refunds.mjs";\ntest("each sample amount reads", () => { for (const a of JSON.parse(fs.readFileSync(new URL("./helpers/amounts.json", import.meta.url)))) assert.ok(parseAmount(a).pence); });\n');
    });
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.section.tests.map((t) => t.bucket), ["passed-on-base"]);
  });
});

describe("prove-tests: a nested folder named acceptance isn't the acceptance library", () => {
  test("its tests are found and run, with the fixtures of one in a test folder; the root's acceptance/ is still left out", () => {
    const dir = scenario("nested-acceptance", (d) => {
      write(d, "scripts/acceptance/run-site.test.mjs", 'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport { test } from "node:test";\ntest("there are two sites", () => assert.equal(JSON.parse(fs.readFileSync("test/acceptance/sites.json", "utf8")).length, 2));\n');
      write(d, "test/acceptance/sites.json", '["a", "b"]\n');
      write(d, "acceptance/refunds.spec.mjs", 'throw new Error("acceptance specs are not run by prove-tests");\n');
    });
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.section.tests, [{ file: "scripts/acceptance/run-site.test.mjs", name: "there are two sites", bucket: "passed-on-base", excerpt: "" }]);
  });
});

describe("prove-tests: changed tests that don't run", () => {
  test("a changed test file whose tests are all skipped or to do: exits 1, nothing is proven", () => {
    const dir = scenario("allskipped", (d) => write(d, "test/later.test.mjs", 'import { test } from "node:test";\ntest.skip("refund leaves the rest", () => {});\ntest.todo("refund over the total throws");\n'));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /none of the 2 tests in the changed test files ran on the branch/);
    assert.equal(r.stdout, "");
    assertCleanedUp(dir, r.tmp);
  });
  test("some skipped and some run: runs, and says which were left out", () => {
    const dir = scenario("someskipped", (d) => write(d, "test/later.test.mjs", 'import { test } from "node:test";\ntest.skip("later", () => {});\ntest("now", () => {});\n'));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.section.tests.map((t) => t.name), ["now"]);
    assert.match(r.stderr, /"later" is pending on the branch, so it proves nothing and is left out/);
  });
});

describe("prove-tests: what reaches the shell", () => {
  const reporter = pathToFileURL(path.join(plugin, "scripts", "node-test-json-reporter.mjs")).href;
  test("a file name with %VAR%, $VAR and & runs as that file, and nothing in it runs as a command", () => {
    const name = "test/%USERNAME%&echo PWNED$HOME.test.mjs";
    const dir = scenario("names", (d) => write(d, name, 'import { test } from "node:test";\ntest("runs", () => {});\n'));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", `node --test --test-reporter=${reporter} --test-reporter-destination={report} {file}`]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.section.tests, [{ file: name, name: "runs", bucket: "passed-on-base", excerpt: "" }]);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /^PWNED/m);
  });
  test("a file name that would make a folder two levels up, if it reached the shell, doesn't", () => {
    // The temporary worktree is <tmp>/orch-kit-prove-*/head: cd.. twice is
    // the run's own temporary folder, which must be empty afterwards.
    const name = "test/a&cd..&cd..&mkdir PWNED&.test.mjs";
    const dir = scenario("names2", (d) => write(d, name, 'import { test } from "node:test";\ntest("runs", () => {});\n'));
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", `node --test --test-reporter=${reporter} --test-reporter-destination={report} {file}`]);
    try {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.section.tests.map((t) => t.file), [name]);
      assertCleanedUp(dir, r.tmp);
    } finally {
      for (const d of [r.tmp, path.dirname(r.tmp), dir]) fs.rmSync(path.join(d, "PWNED"), { recursive: true, force: true });
    }
  });
  test("a template whose own quotes would pair up with the kit's is refused before anything runs", () => {
    // On Windows, cmd.exe knows only ": '"' opens a real quoted part, and the
    // kit's "%OKIT_FILE%" would close it, leaving the file name bare.
    const name = "test/a&cd..&cd..&mkdir PWNED&.test.mjs";
    const dir = scenario("names3", (d) => write(d, name, 'import { test } from "node:test";\ntest("runs", () => {});\n'));
    const runner = path.join(root, "r.mjs");
    fs.writeFileSync(runner, "// never reached\n");
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", `node ${runner} '"' {file} '"' {report}`]);
    try {
      assert.equal(r.status, 2);
      assert.match(r.stderr, /don't quote in --command .*the kit quotes \{file\} and \{report\} itself/);
      assertCleanedUp(dir, r.tmp);
      for (const d of [r.tmp, path.dirname(r.tmp), root, dir]) assert.ok(!fs.existsSync(path.join(d, "PWNED")), d);
    } finally {
      for (const d of [r.tmp, path.dirname(r.tmp), root, dir]) fs.rmSync(path.join(d, "PWNED"), { recursive: true, force: true });
    }
  });
  test("the report commands the verification guide and its skill give pass the check", () => {
    const commands = ["templates/verify-app/SKILL.md", "skills/kit-verify-guide/SKILL.md"].flatMap((f) =>
      [...fs.readFileSync(path.join(plugin, f), "utf8").matchAll(/`([^`]*\{file\}[^`]*)`/g)].map((m) => m[1]).filter((c) => c.includes(" ") && c.includes("{report}")),
    );
    assert.ok(commands.length >= 4, commands.join(" | "));
    const dir = scenario("guide", (d) => edit(d, "src/greet.mjs", "Hello", "Hi"));
    for (const c of commands) {
      const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", c]);
      assert.equal(r.status, 0, `${c}: ${r.stderr}`);
    }
  });
  test("a report about another file isn't taken for this one: exits 1", () => {
    const dir = scenario("otherfile", (d) => write(d, "test/a.test.mjs", 'import { test } from "node:test";\ntest("a", () => {});\n'));
    const fake = path.join(root, "fake-runner.mjs");
    fs.writeFileSync(fake, 'import fs from "node:fs";\nfs.writeFileSync(process.argv[2], JSON.stringify({ testResults: [{ name: "test/other.test.mjs", status: "passed", assertionResults: [{ title: "t", status: "passed", ancestorTitles: [] }] }] }));\n');
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--command", `node ${fake} {report} {file}`]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is about other files \(test\/other\.test\.mjs\), not test\/a\.test\.mjs/);
    assertCleanedUp(dir, r.tmp);
  });
});

describe("prove-tests: node_modules", () => {
  test("a branch that has node_modules in git: exits 1 with the reason, and cleans up", () => {
    const dir = scenario("tracked", (d) => {
      write(d, "test/a.test.mjs", 'import { test } from "node:test";\ntest("a", () => {});\n');
      git(d, "add", "-f", "node_modules/marker.txt");
    });
    const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /has a node_modules folder in git/);
    assertCleanedUp(dir, r.tmp);
  });

  test("the clean-up of earlier runs leaves other worktrees alone, even ones in a folder named like its own", () => {
    const dir = scenario("others", (d) => write(d, "test/a.test.mjs", 'import { test } from "node:test";\ntest("a", () => {});\n'));
    const mine = path.join(root, "orch-kit-prove-someone", "head");
    git(dir, "worktree", "add", "--detach", "-q", mine, "main");
    try {
      const r = prove(dir, ["--worktree", dir, "--base", "main", "--runner", "node-test"]);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(path.join(mine, "package.json")));
      assert.match(git(dir, "worktree", "list"), /orch-kit-prove-someone/);
    } finally {
      git(dir, "worktree", "remove", "--force", mine);
    }
  });

  test("a run killed outright leaves its worktree locked, and the next run clears it, link first", async () => {
    const dir = scenario("killed", (d) => write(d, "test/a.test.mjs", 'import { test } from "node:test";\ntest("a", () => {});\n'));
    const tmp = path.join(root, "killed-tmp");
    fs.mkdirSync(tmp);
    const { NODE_TEST_CONTEXT, ...rest } = process.env;
    const env = { ...rest, GIT_CEILING_DIRECTORIES: fs.realpathSync.native(os.tmpdir()), TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    // A runner that takes a while and writes nothing: the run is killed
    // while it waits.
    const script = path.join(plugin, "scripts", "prove-tests.mjs");
    const slow = path.join(root, "slow-runner.mjs");
    fs.writeFileSync(slow, "setTimeout(() => {}, 3000);\n");
    const child = spawn(process.execPath, [script, "--worktree", dir, "--base", "main", "--command", `node ${slow} {file} {report}`], { cwd: dir, env, stdio: "ignore" });
    const temporary = () => git(dir, "worktree", "list", "--porcelain").split(/\r?\n/).filter((l) => l.startsWith("worktree ") && /orch-kit-prove-\w+[\\/]head$/.test(l));
    const deadline = Date.now() + 60000;
    while (!temporary().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.equal(temporary().length, 1, "the run never made its worktree");
    await new Promise((r) => setTimeout(r, 500)); // the link is made just after
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 4000)); // the runner it started finishes on its own

    const wt = path.resolve(temporary()[0].slice("worktree ".length));
    assert.ok(fs.lstatSync(path.join(wt, "node_modules")).isSymbolicLink(), "the killed run's link is still there");
    assert.match(git(dir, "worktree", "list", "--porcelain"), /^locked orchestrator-kit prove-tests: remove the node_modules link first/m);
    // Locked: a plain forced remove (anyone's) is refused, so it can't
    // follow the link into the real node_modules.
    const r = spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: dir, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.equal(fs.readFileSync(path.join(dir, "node_modules", "marker.txt"), "utf8"), "the real node_modules\n");

    // Owned by a run on another machine (a shared folder): left alone.
    const ownerFile = path.join(path.dirname(wt), "owner.json");
    const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
    assert.equal(owner.host, os.hostname());
    fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, host: "another-machine" }));
    const elsewhere = runScript("prove-tests.mjs", ["--worktree", dir, "--base", "main", "--runner", "node-test"], dir, { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
    assert.equal(elsewhere.status, 0, elsewhere.stderr);
    assert.ok(temporary().length === 1, "another machine's worktree was swept");
    // Windows reuses process ids quickly; under a busy parallel run the killed
    // run's id can already belong to another process, and the sweep then
    // (rightly) leaves the worktree for that "still running" owner. Only in
    // that case, name an id that can't be alive, so this test checks the
    // clean-up rather than the machine's pid reuse.
    let reused = false;
    try {
      process.kill(owner.pid, 0);
      reused = true;
    } catch (e) {
      reused = e.code === "EPERM";
    }
    fs.writeFileSync(ownerFile, JSON.stringify(reused ? { ...owner, pid: 0 } : owner));

    const next = runScript("prove-tests.mjs", ["--worktree", dir, "--base", "main", "--runner", "node-test"], dir, { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stderr, /Removed a temporary worktree an earlier, interrupted run left/);
    assertCleanedUp(dir, tmp);
  });
});
