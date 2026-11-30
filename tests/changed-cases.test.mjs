// node --test tests/
// Changes to existing acceptance cases: what is flagged as a change to agreed
// behaviour and what is maintenance, for two versions of one spec
// (scripts/spec-cases.mjs), and the command that finds them from git
// (scripts/changed-cases.mjs) on a scratch repo whose commits are made here.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { validateEvidence } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";
import { compareSpecs } from "../plugins/orchestrator-kit/scripts/spec-cases.mjs";
import { commitAll, git, kit, runScript, tempDir } from "./setup-helpers.mjs";

const FILE = "acceptance/refunds/refund.spec.ts";

// A spec like the ones the verifier writes: one test, two steps.
const SPEC = `import { test, expect, ac } from "../_kit/ac";

test.describe("refunds", () => {
  test("refund a payment", { tag: "@ABC-12" }, async ({ page }) => {
    await page.goto("/payments/1");
    await ac(page, "AC 1: the form asks for an amount", async () => {
      await expect(page.getByLabel("Amount")).toBeVisible();
    });
    await ac(page, "AC 2: a refund is issued", async () => {
      await page.getByLabel("Amount").fill("12.50");
      await page.getByRole("button", { name: "Refund" }).click();
      await expect(page.getByText("Refunded")).toBeVisible();
    });
  });

  test("a refund over the limit is refused", async ({ page }) => {
    await page.goto("/payments/1");
    await test.step("AC 3: over 1000 needs a manager", async () => {
      await page.getByLabel("Amount").fill("1000.01");
      await page.getByRole("button", { name: "Refund" }).click();
      await expect(page.getByText("Refunds over 1000.00 need a manager")).toBeVisible();
    });
  });
});
`;

// `SPEC` with each [from, to] replaced (each must be there).
function spec(...edits) {
  let text = SPEC;
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `the spec has no ${from}`);
    text = text.replace(from, to);
  }
  return text;
}
const compare = (newText, oldText = SPEC) => compareSpecs(oldText, newText, { file: FILE });
const T1 = "refunds > refund a payment";
const T2 = "refunds > a refund over the limit is refused";

describe("what is flagged and what is maintenance", () => {
  test("no change: nothing", () => assert.deepEqual(compare(SPEC), { flagged: [], maintenance: [] }));

  test("a changed expect line is flagged, with the old and new statement", () =>
    assert.deepEqual(compare(spec(['getByText("Refunded")', 'getByText("Refund issued")'])), {
      flagged: [
        {
          file: FILE,
          test: T1,
          change: "assertion-changed",
          old: 'await expect(page.getByText("Refunded")).toBeVisible();',
          new: 'await expect(page.getByText("Refund issued")).toBeVisible();',
        },
      ],
      maintenance: [],
    }));

  test("a changed getByRole name outside any assertion is maintenance only", () =>
    assert.deepEqual(compare(spec(['{ name: "Refund" }).click();\n      await expect(page.getByText("Refunded"))', '{ name: "Issue refund" }).click();\n      await expect(page.getByText("Refunded"))'])), {
      flagged: [],
      maintenance: [{ file: FILE, test: T1, summary: "1 line changed outside assertions" }],
    }));

  test("a changed locator inside an expect() is flagged: it is part of what is checked", () => {
    const { flagged } = compare(spec(['expect(page.getByLabel("Amount")).toBeVisible()', 'expect(page.getByRole("textbox")).toBeVisible()']));
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].change, "assertion-changed");
    assert.equal(flagged[0].new, 'await expect(page.getByRole("textbox")).toBeVisible();');
  });

  test("a changed matcher is flagged", () => {
    const { flagged } = compare(spec(['expect(page.getByText("Refunded")).toBeVisible()', 'expect(page.getByText("Refunded")).toBeAttached()']));
    assert.deepEqual(flagged.map((f) => [f.test, f.change]), [[T1, "assertion-changed"]]);
  });

  test("a removed assertion is flagged, with nothing new beside it", () =>
    assert.deepEqual(compare(spec(['      await expect(page.getByText("Refunded")).toBeVisible();\n', ""])).flagged, [
      { file: FILE, test: T1, change: "assertion-changed", old: 'await expect(page.getByText("Refunded")).toBeVisible();', new: null },
    ]));

  test("a removed step is flagged", () =>
    assert.deepEqual(
      compare(
        spec([
          `    await ac(page, "AC 1: the form asks for an amount", async () => {
      await expect(page.getByLabel("Amount")).toBeVisible();
    });
`,
          "",
        ]),
      ).flagged,
      [{ file: FILE, test: T1, change: "step-removed", old: "AC 1: the form asks for an amount", new: null }],
    ));

  test("a renamed step (same place, same body) is flagged as a rename", () =>
    assert.deepEqual(compare(spec(['"AC 2: a refund is issued"', '"AC 2: the refund is issued"'])), {
      flagged: [{ file: FILE, test: T1, change: "step-renamed", old: "AC 2: a refund is issued", new: "AC 2: the refund is issued" }],
      maintenance: [],
    }));

  test("a renamed test.step is flagged as a rename too", () =>
    assert.deepEqual(compare(spec(['"AC 3: over 1000 needs a manager"', '"AC 3: more than 1000 needs a manager"'])).flagged, [
      { file: FILE, test: T2, change: "step-renamed", old: "AC 3: over 1000 needs a manager", new: "AC 3: more than 1000 needs a manager" },
    ]));

  test("a step whose label and body both changed is a removal (the new one is an addition)", () => {
    const { flagged } = compare(spec(['"AC 2: a refund is issued"', '"AC 2: the refund is issued"'], ['fill("12.50")', 'fill("10.00")']));
    assert.deepEqual(flagged.map((f) => [f.change, f.old, f.new]), [["step-removed", "AC 2: a refund is issued", null]]);
  });

  test("a removed test is flagged", () => {
    const start = SPEC.indexOf('  test("a refund over the limit');
    const end = SPEC.indexOf("\n  });\n", start) + "\n  });\n".length;
    const { flagged } = compare(SPEC.slice(0, start) + SPEC.slice(end));
    assert.deepEqual(flagged, [{ file: FILE, test: T2, change: "case-removed", old: T2, new: null }]);
  });

  test("a renamed test (same steps) is flagged as a rename", () =>
    assert.deepEqual(compare(spec(['test("refund a payment"', 'test("refund part of a payment"'])), {
      flagged: [{ file: FILE, test: "refunds > refund part of a payment", change: "case-renamed", old: T1, new: "refunds > refund part of a payment" }],
      maintenance: [],
    }));

  test("a renamed test with a changed assertion: both are flagged", () => {
    const { flagged } = compare(spec(['test("refund a payment"', 'test("refund part of a payment"'], ['getByText("Refunded")', 'getByText("Refund issued")']));
    assert.deepEqual(flagged.map((f) => f.change), ["case-renamed", "assertion-changed"]);
  });

  test("a renamed describe block renames each test in it", () => {
    const { flagged } = compare(spec(['test.describe("refunds"', 'test.describe("refunding"']));
    assert.deepEqual(
      flagged.map((f) => [f.change, f.old, f.new]),
      [
        ["case-renamed", T1, "refunding > refund a payment"],
        ["case-renamed", T2, "refunding > a refund over the limit is refused"],
      ],
    );
  });

  test("a test whose title and steps both changed is a removal", () => {
    const { flagged } = compare(spec(['test("refund a payment"', 'test("refund part of a payment"'], ['"AC 1: the form asks for an amount"', '"AC 1: the form shows"'], ['fill("12.50")', 'fill("10")']));
    assert.deepEqual(flagged.map((f) => [f.change, f.test]), [["case-removed", T1]]);
  });

  test("an added test, step or assertion isn't flagged", () => {
    const { flagged } = compare(
      spec(
        ['      await expect(page.getByText("Refunded")).toBeVisible();\n', '      await expect(page.getByText("Refunded")).toBeVisible();\n      await expect(page.getByText("12.50")).toBeVisible();\n'],
        ["  });\n});\n", '  });\n\n  test("a new case", async ({ page }) => {\n    await ac(page, "AC 4: new", async () => {\n      await expect(page.getByText("x")).toBeVisible();\n    });\n  });\n});\n'],
        ['    await ac(page, "AC 2', '    await ac(page, "AC 1b: a new step", async () => {\n      await expect(page.getByText("y")).toBeVisible();\n    });\n    await ac(page, "AC 2'],
      ),
    );
    assert.deepEqual(flagged, []);
  });

  test("a multi-line expect is one statement: a change on its second line is flagged, shown whole", () => {
    const multi = spec(['await expect(page.getByText("Refunded")).toBeVisible();', 'await expect(\n        page.getByText("Refunded"),\n      ).toBeVisible();']);
    assert.deepEqual(compare(multi), { flagged: [], maintenance: [] }, "reformatting alone isn't a change");
    assert.deepEqual(compare(multi.replace('        page.getByText("Refunded"),', '        page.getByText("Refund issued"),'), multi).flagged, [
      {
        file: FILE,
        test: T1,
        change: "assertion-changed",
        old: 'await expect(page.getByText("Refunded")).toBeVisible();',
        new: 'await expect(page.getByText("Refund issued")).toBeVisible();',
      },
    ]);
  });

  test("a chained expect split over lines without semicolons is one statement", () => {
    const noSemi = (s) => s.replace(/;\n/g, "\n");
    const old = noSemi(spec(['await expect(page.getByText("Refunded")).toBeVisible();', 'await expect(page.getByText("Refunded"))\n        .toBeVisible();']));
    const changed = old.replace("        .toBeVisible()\n", "        .toBeAttached()\n");
    assert.deepEqual(compare(noSemi(SPEC), old), { flagged: [], maintenance: [] });
    assert.deepEqual(compare(changed, old).flagged.map((f) => [f.change, f.new]), [["assertion-changed", 'await expect(page.getByText("Refunded")).toBeAttached()']]);
  });

  test("expect( inside a comment doesn't count", () =>
    assert.deepEqual(compare(spec(['await page.goto("/payments/1");\n    await ac', 'await page.goto("/payments/1");\n    // expect(page.getByText("Refunded")) was here\n    await ac'])), { flagged: [], maintenance: [] }));

  test("expect( inside a string doesn't count: changing it is maintenance", () => {
    const old = spec(['fill("12.50")', 'fill("expect(1)")']);
    assert.deepEqual(compare(spec(['fill("12.50")', 'fill("expect(2)")']), old), {
      flagged: [],
      maintenance: [{ file: FILE, test: T1, summary: "1 line changed outside assertions" }],
    });
  });

  test("expect.soft and expect.poll are assertions", () => {
    const old = spec(['await expect(page.getByLabel("Amount")).toBeVisible();', 'await expect.soft(page.getByLabel("Amount")).toBeVisible();\n      await expect.poll(() => count()).toBe(1);']);
    const changed = old.replace("toBe(1)", "toBe(2)").replace('expect.soft(page.getByLabel("Amount"))', 'expect.soft(page.getByLabel("Sum"))');
    assert.deepEqual(compare(changed, old).flagged.map((f) => f.new), ['await expect.soft(page.getByLabel("Sum")).toBeVisible();', "await expect.poll(() => count()).toBe(2);"]);
  });

  test("whitespace, quote style, comments, semicolons and trailing commas aren't changes", () => {
    const restyled = SPEC.replace(/"/g, "'").replace(/;\n/g, "\n").replace(/{ name: 'Refund' }/g, "{ name: 'Refund', }").replace(/\n {4}await page\.goto/g, "\n    // go there\n    await  page.goto");
    assert.deepEqual(compare(restyled), { flagged: [], maintenance: [] });
  });

  test("a test switched off (test.skip, or a test.fixme call inside it) is flagged", () => {
    assert.deepEqual(compare(spec(['test("refund a payment"', 'test.skip("refund a payment"'])).flagged.map((f) => [f.test, f.change, f.old, f.new]), [
      [T1, "assertion-changed", 'test("refund a payment", …)', 'test.skip("refund a payment", …)'],
    ]);
    assert.deepEqual(compare(spec(['await page.goto("/payments/1");\n    await ac', 'test.fixme(true, "flaky");\n    await page.goto("/payments/1");\n    await ac'])).flagged.map((f) => [f.test, f.change, f.new]), [
      [T1, "assertion-changed", 'test.fixme(true, "flaky");'],
    ]);
    assert.deepEqual(compare(spec(['test.describe("refunds"', 'test.describe.skip("refunds"'])).flagged.length, 2);
  });

  test("changes outside the tests (imports, hooks) are maintenance with no test; an assertion in a hook is flagged", () => {
    const old = spec(['test.describe("refunds", () => {\n', 'test.describe("refunds", () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto("/");\n    await expect(page.getByText("Payments")).toBeVisible();\n  });\n\n']);
    const changed = old.replace('await page.goto("/");', 'await page.goto("/home");').replace('getByText("Payments")', 'getByText("Your payments")');
    assert.deepEqual(compare(changed, old), {
      flagged: [{ file: FILE, test: null, change: "assertion-changed", old: 'await expect(page.getByText("Payments")).toBeVisible();', new: 'await expect(page.getByText("Your payments")).toBeVisible();' }],
      maintenance: [{ file: FILE, test: null, summary: "1 line changed outside the tests" }],
    });
  });

  test("a file it can't read is flagged whole, not guessed at", () => {
    const broken = spec(['getByText("Refunded")', 'getByText("Refunded)']);
    const { flagged } = compare(broken);
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].test, null);
    assert.equal(flagged[0].change, "assertion-changed");
    assert.match(flagged[0].new, /couldn't be read as a spec \(a string isn't closed on line 12\)/);
    assert.match(compare(SPEC, spec(["});\n});\n", "});\n"])).flagged[0].old, /couldn't be read as a spec/);
  });

  test("reads TypeScript, regular expressions and tests made in a loop", () => {
    const ts = `import { test, expect, ac, type Page } from "../_kit/ac";
const open = async (page: Page): Promise<void> => { await page.goto(\`/p/\${1}\`) };
for (const a of [1, 2] as Array<number>) {
  test(\`refund \${a}\`, async ({ page }) => {
    await open(page);
    await ac(page, \`AC 1: refund \${a}\`, async () => {
      await expect(page.getByText(/refunded \\d+ ['"]ok['"]/i)).toBeVisible();
      const half = a / 2 / 1;
      expect(half as number).toBeGreaterThan(0);
    });
  });
}
`;
    assert.deepEqual(compareSpecs(ts, ts.replace("toBeGreaterThan(0)", "toBeGreaterThan(1)"), { file: FILE }).flagged, [
      { file: FILE, test: "`refund ${a}`", change: "assertion-changed", old: "expect(half as number).toBeGreaterThan(0);", new: "expect(half as number).toBeGreaterThan(1);" },
    ]);
    assert.deepEqual(compareSpecs(ts, ts.replace("/refunded", "/Refunded"), { file: FILE }).flagged.length, 1, "a regex inside an expect is part of it");
  });

  test("a removed file: each of its tests is a removed case", () =>
    assert.deepEqual(
      compareSpecs(SPEC, null, { file: FILE }).flagged.map((f) => [f.change, f.test]),
      [
        ["case-removed", T1],
        ["case-removed", T2],
      ],
    ));

  test("a new file: nothing flagged", () => assert.deepEqual(compareSpecs(null, SPEC, { file: FILE }), { flagged: [], maintenance: [] }));
});

// --- the command, on a scratch repo ------------------------------------------
describe("orchestrator-kit-changed-cases", () => {
  const dir = tempDir("orch-kit-changed-cases-");
  after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const run = (...args) => {
    const r = runScript("changed-cases.mjs", args, dir);
    let section = null;
    try {
      section = JSON.parse(r.stdout);
    } catch {}
    return { ...r, section };
  };
  const OTHER = 'import { test, expect } from "../_kit/ac";\ntest("exports a CSV", async ({ page }) => {\n  await expect(page.getByText("CSV")).toBeVisible();\n});\n';
  const MOVED = 'import { test, expect } from "../_kit/ac";\ntest("searches", async ({ page }) => {\n  await expect(page.getByText("Results")).toBeVisible();\n});\n';
  let section;

  before(() => {
    git(dir, "init", "-q", "-b", "main");
    write(FILE, SPEC);
    write("acceptance/export/csv.spec.ts", OTHER);
    write("acceptance/search/search.spec.ts", MOVED);
    write("acceptance/_kit/ac.ts", "export const x = expect(1);\n");
    write("acceptance/_kit/self.spec.ts", OTHER);
    write("acceptance/.results/old.spec.ts", OTHER);
    write("src/app.spec.ts", 'test("x", () => { expect(1).toBe(1); });\n');
    write("tests/unit.spec.mjs", 'test("y", () => { expect(2).toBe(2); });\n');
    commitAll(dir, "base");
    git(dir, "checkout", "-q", "-b", "ticket");
    write(FILE, spec(['getByText("Refunded")', 'getByText("Refund issued")'], ['{ name: "Refund" }).click();\n      await expect(page.getByText("Refund', '{ name: "Issue refund" }).click();\n      await expect(page.getByText("Refund']));
    fs.rmSync(path.join(dir, "acceptance/export/csv.spec.ts"));
    fs.mkdirSync(path.join(dir, "acceptance/find"), { recursive: true });
    fs.renameSync(path.join(dir, "acceptance/search/search.spec.ts"), path.join(dir, "acceptance/find/search.spec.ts"));
    write("acceptance/_kit/ac.ts", "export const x = expect(2);\n");
    write("acceptance/_kit/self.spec.ts", OTHER.replace('"CSV"', '"TSV"'));
    write("acceptance/.results/old.spec.ts", OTHER.replace('"CSV"', '"TSV"'));
    write("acceptance/new/new.spec.ts", 'test("new", async () => { await expect(1).toBe(1); });\n');
    write("src/app.spec.ts", 'test("x", () => { expect(1).toBe(2); });\n');
    write("tests/unit.spec.mjs", 'test("y", () => { expect(2).toBe(3); });\n');
    commitAll(dir, "the ticket");
    // Not committed: HEAD is what the evidence covers.
    write(FILE, SPEC.replace('getByLabel("Amount")).toBeVisible()', 'getByLabel("Sum")).toBeVisible()'));
    section = run("--worktree", dir, "--base", "main");
  });

  test("exits 0 with the section pinned to HEAD and the merge base", () => {
    assert.equal(section.status, 0, section.stderr);
    assert.equal(section.section.commit, git(dir, "rev-parse", "HEAD"));
    assert.equal(section.section.baseCommit, git(dir, "rev-parse", "main"));
  });
  test("flags the changed assertion and the removed file's case, each with reason null", () =>
    assert.deepEqual(section.section.flagged, [
      { file: "acceptance/export/csv.spec.ts", test: "exports a CSV", change: "case-removed", old: "exports a CSV", new: null, reason: null },
      {
        file: FILE,
        test: T1,
        change: "assertion-changed",
        old: 'await expect(page.getByText("Refunded")).toBeVisible();',
        new: 'await expect(page.getByText("Refund issued")).toBeVisible();',
        reason: null,
      },
    ]));
  test("the locator change and the moved file are maintenance", () =>
    assert.deepEqual(section.section.maintenance, [
      { file: "acceptance/find/search.spec.ts", test: null, summary: "moved from acceptance/search/search.spec.ts" },
      { file: FILE, test: T1, summary: "1 line changed outside assertions" },
    ]));
  test("ignores files outside acceptance/, _kit/, .results/, new files, and uncommitted changes", () => {
    const files = [...section.section.flagged, ...section.section.maintenance].map((e) => e.file);
    for (const f of files) assert.match(f, /^acceptance\/(export|refunds|find)\//);
    assert.doesNotMatch(JSON.stringify(section.section), /Sum/);
  });
  test("the output is a valid changedCases section of an evidence file", () => {
    const full = JSON.parse(fs.readFileSync(path.join(kit, "tests", "fixtures", "evidence", "full.json"), "utf8"));
    assert.deepEqual(validateEvidence({ ...full, changedCases: section.section }), []);
  });

  test("--evidence keeps the reasons for changes still there, and only those", () => {
    const evidence = path.join(dir, "..", `${path.basename(dir)}-evidence.json`);
    const flagged = section.section.flagged.map((f) => ({ ...f, reason: f.change === "case-removed" ? "AC 5 drops the CSV export." : "AC 3 renames the message." }));
    // A reason for a change that is no longer there, and one for the same
    // place with different words: neither carries over.
    flagged.push({ file: FILE, test: T1, change: "assertion-changed", old: "await expect(x).toBe(1);", new: "await expect(x).toBe(2);", reason: "stale" });
    fs.writeFileSync(evidence, JSON.stringify({ changedCases: { commit: "a".repeat(40), baseCommit: "b".repeat(40), flagged, maintenance: [] } }));
    try {
      const r = run("--worktree", dir, "--base", "main", "--evidence", evidence);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.section.flagged.map((f) => f.reason), ["AC 5 drops the CSV export.", "AC 3 renames the message."]);
      assert.match(r.stderr, /2 with a reason kept/);

      // Change the assertion again: its old reason no longer applies.
      write(FILE, spec(['getByText("Refunded")', 'getByText("Refund made")']));
      commitAll(dir, "again");
      const again = run("--worktree", dir, "--base", "main", "--evidence", evidence);
      assert.deepEqual(again.section.flagged.map((f) => [f.change, f.reason]), [
        ["case-removed", "AC 5 drops the CSV export."],
        ["assertion-changed", null],
      ]);
    } finally {
      fs.rmSync(evidence, { force: true });
    }
  });

  test("--out writes the section to a file", () => {
    const out = path.join(dir, "..", `${path.basename(dir)}-out`, "cc.json");
    try {
      const r = run("--worktree", dir, "--base", "main", "--out", out);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "");
      assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).commit, git(dir, "rev-parse", "HEAD"));
    } finally {
      fs.rmSync(path.dirname(out), { recursive: true, force: true });
    }
  });
  test("an unreadable --evidence file: exits 1", () => {
    const r = run("--worktree", dir, "--base", "main", "--evidence", path.join(dir, "nope.json"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /can't read the evidence file/);
  });
  test("a base git doesn't know: exits 1", () => {
    const r = run("--worktree", dir, "--base", "nope");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"nope" isn't a commit or branch/);
  });
  test("--help: the usage, exit 0; a usage error: exit 2", () => {
    const h = run("--help");
    assert.equal(h.status, 0);
    assert.match(h.stdout, /^Usage: orchestrator-kit-changed-cases --worktree <dir> --base <ref>/);
    for (const args of [["--worktree", dir], ["--base", "main"], ["--worktree", dir, "--base", "main", "--bogus"], ["--worktree", dir, "--base", "main", "extra"]]) {
      const r = run(...args);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /Usage: orchestrator-kit-changed-cases/);
    }
  });
});
