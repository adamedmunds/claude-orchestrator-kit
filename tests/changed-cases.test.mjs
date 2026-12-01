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
      maintenance: [{ file: FILE, test: T1, summary: "1 statement changed outside assertions (actions, locators, navigation or waits)" }],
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
      maintenance: [{ file: FILE, test: T1, summary: "1 statement changed outside assertions (actions, locators, navigation or waits)" }],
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
    // Each test in it, and the describe block itself.
    assert.deepEqual(
      compare(spec(['test.describe("refunds"', 'test.describe.skip("refunds"'])).flagged.map((f) => f.test),
      [T1, T2, null],
    );
  });

  test("changes outside the tests (imports, hooks) are maintenance with no test; an assertion in a hook is flagged", () => {
    const old = spec(['test.describe("refunds", () => {\n', 'test.describe("refunds", () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto("/");\n    await expect(page.getByText("Payments")).toBeVisible();\n  });\n\n']);
    const changed = old.replace('await page.goto("/");', 'await page.goto("/home");').replace('getByText("Payments")', 'getByText("Your payments")');
    assert.deepEqual(compare(changed, old), {
      flagged: [{ file: FILE, test: null, change: "assertion-changed", old: 'await expect(page.getByText("Payments")).toBeVisible();', new: 'await expect(page.getByText("Your payments")).toBeVisible();' }],
      maintenance: [{ file: FILE, test: null, summary: "1 statement changed outside the tests (imports, unused locators or constants)" }],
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

// Weakened checks a review found coming out as maintenance or nothing: each
// must be flagged (the default is flagged; maintenance is a short list of
// safe shapes).
describe("weakened checks are flagged, not maintenance", () => {
  const BASE = `import { test, expect } from "@playwright/test";
import { ac } from "../_kit/ac";

const AMOUNTS = [10, 20, 30];

test("refund a payment", async ({ page }) => {
  await ac(page, "AC 1: refund shows confirmation", async () => {
    await page.getByRole("button", { name: "Refund" }).click();
    await expect(page.getByText("Refund issued")).toBeVisible();
  });
});

test("refund total", async ({ page }) => {
  const msg = page.getByText("Total refunded: 50");
  await ac(page, "AC 2: total shown", async () => {
    await expect(msg).toBeVisible();
  });
});

for (const amount of AMOUNTS) {
  test(\`refund \${amount}\`, async ({ page }) => {
    await expect(page.getByText(\`Refunded \${amount}\`)).toBeVisible();
  });
}
`;
  const variant = (...edits) => {
    let text = BASE;
    for (const [from, to] of edits) {
      assert.ok(text.includes(from), `no ${from}`);
      text = text.replace(from, to);
    }
    return compareSpecs(BASE, text, { file: FILE });
  };
  const shown = (r) => r.flagged.map((f) => [f.test, f.change, f.old, f.new]);
  const R = "refund a payment";
  const CLICK = '    await page.getByRole("button", { name: "Refund" }).click();\n';
  const EXPECT = '    await expect(page.getByText("Refund issued")).toBeVisible();\n';

  test("an assertion wrapped in if (false) { … }", () =>
    assert.deepEqual(shown(variant([EXPECT, `    if (false) {\n  ${EXPECT}    }\n`])), [[R, "assertion-changed", null, "if (false) { … }"]]));
  test("an assertion wrapped in try { … } catch {}", () =>
    assert.deepEqual(shown(variant([EXPECT, `    try {\n  ${EXPECT}    } catch {}\n`])), [[R, "assertion-changed", null, "try { … } catch { … }"]]));
  test("a return at the top of a test", () =>
    assert.deepEqual(shown(variant(['test("refund a payment", async ({ page }) => {\n', 'test("refund a payment", async ({ page }) => {\n  return;\n'])), [[R, "assertion-changed", null, "return;"]]));
  test("testInfo.skip() inside a test", () =>
    assert.deepEqual(
      shown(variant(['test("refund a payment", async ({ page }) => {\n', 'test("refund a payment", async ({ page }, testInfo) => {\n  testInfo.skip();\n'])).map((f) => f[3]),
      ['test("refund a payment", async ({ page }, testInfo) => { … });', "testInfo.skip();"],
    ));
  test("test.info().skip() inside a test", () =>
    assert.deepEqual(shown(variant(['test("refund a payment", async ({ page }) => {\n', 'test("refund a payment", async ({ page }) => {\n  test.info().skip();\n'])), [[R, "assertion-changed", null, "test.info().skip();"]]));
  test("a step turned into a function that is never called", () =>
    assert.deepEqual(
      shown(variant(['  await ac(page, "AC 1: refund shows confirmation"', '  const unused = () => ac(page, "AC 1: refund shows confirmation"'])),
      [[R, "assertion-changed", 'await ac(page, "AC 1: refund shows confirmation", async () => { … });', 'const unused = () => ac(page, "AC 1: refund shows confirmation", async () => { … });']],
    ));
  test("a locator held in a const that an expect uses, changed", () =>
    assert.deepEqual(shown(variant(['getByText("Total refunded: 50")', 'getByText("Total")'])), [
      ["refund total", "assertion-changed", 'const msg = page.getByText("Total refunded: 50");', 'const msg = page.getByText("Total");'],
    ]));
  test("a locator held in a const that an expect.soft uses, changed", () =>
    assert.deepEqual(
      shown(variant(["await expect(msg).toBeVisible();", "await expect.soft(msg).toBeVisible();"], ['getByText("Total refunded: 50")', 'getByText("Total")'])).map((f) => f[3]),
      ["await expect.soft(msg).toBeVisible();", 'const msg = page.getByText("Total");'],
    ));
  test("an import from anywhere but Playwright or the kit's helper", () =>
    assert.deepEqual(shown(variant(['import { test, expect } from "@playwright/test";', 'import { test, expect } from "./lenient-test";'])), [
      [null, "assertion-changed", 'import { test, expect } from "@playwright/test";', 'import { test, expect } from "./lenient-test";'],
    ]));
  test("the data a loop makes tests from, shrunk", () =>
    assert.deepEqual(shown(variant(["const AMOUNTS = [10, 20, 30];", "const AMOUNTS = [10];"])), [[null, "assertion-changed", "const AMOUNTS = [10, 20, 30];", "const AMOUNTS = [10];"]]));
  test("a file-level test.skip()", () =>
    assert.deepEqual(shown(variant(["const AMOUNTS", "test.skip();\n\nconst AMOUNTS"])), [[null, "assertion-changed", null, "test.skip();"]]));
  test("a beforeEach that skips", () =>
    assert.deepEqual(shown(variant(["const AMOUNTS", "test.beforeEach(() => { test.skip(); });\n\nconst AMOUNTS"])), [
      [null, "assertion-changed", null, "test.beforeEach(() => { … });"],
      [null, "assertion-changed", null, "test.skip();"],
    ]));
  test("a new test that is skipped, or that skips itself, isn't new agreed behaviour", () => {
    assert.deepEqual(shown(variant(["for (const amount", 'test.skip("refund later", async () => {});\n\nfor (const amount'])), [["refund later", "assertion-changed", null, 'test.skip("refund later", …)']]);
    assert.deepEqual(shown(variant(["for (const amount", 'test("refund later", async () => {\n  test.fixme();\n});\n\nfor (const amount'])), [["refund later", "assertion-changed", null, "test.fixme();"]]);
    assert.deepEqual(shown(variant(["for (const amount", 'test("refund later", async ({ page }) => {\n  return;\n  await expect(page.getByText("x")).toBeVisible();\n});\n\nfor (const amount'])), [["refund later", "assertion-changed", null, "return;"]]);
    assert.deepEqual(compareSpecs(null, 'test("new", async ({}, testInfo) => {\n  testInfo.skip();\n});\n', { file: FILE }).flagged.map((f) => f.new), ["testInfo.skip();"], "in a new file too");
  });
  test("a test's options changed (a tag, a timeout)", () =>
    assert.deepEqual(shown(variant(['test("refund total", async', 'test("refund total", { timeout: 1 }, async'])).map((f) => [f[0], f[1]]), [["refund total", "assertion-changed"]]));

  test("still maintenance: a changed getByRole name in a click, a removed click, a new wait, navigation", () => {
    for (const edits of [
      [['{ name: "Refund" }', '{ name: "Issue refund" }']],
      [[CLICK, ""]],
      [[CLICK, `${CLICK}    await page.waitForLoadState("networkidle");\n`]],
      [[CLICK, `    await page.goto("/payments/1");\n${CLICK}`]],
      [[CLICK, '    await page.getByRole("row").filter({ hasText: "12.50" }).first().getByRole("button").click();\n']],
      [[CLICK, `    await page.keyboard.press("Enter");\n${CLICK}`]],
    ]) {
      const r = variant(...edits);
      assert.deepEqual(r.flagged, [], JSON.stringify(edits));
      assert.deepEqual(r.maintenance.map((m) => m.test), [R], JSON.stringify(edits));
    }
  });
  test("still maintenance: a const locator no assertion uses, in a test or outside the tests, and the kit's import", () => {
    const r = variant([CLICK, '    const refund = page.getByRole("button", { name: "Refund" });\n    await refund.click();\n'], ['import { ac } from "../_kit/ac";', 'import { ac, stepTimeout } from "../_kit/ac";\nconst unused = 5;']);
    assert.deepEqual(r.flagged, []);
    assert.deepEqual(r.maintenance.map((m) => m.test), [R, null]);
  });
});

// A return switches checks off only when it can skip one: when what it can
// skip (the rest of its function, or its loop) holds anything but a bare
// `return;`, or when it is in a finally or catch. One that ends its
// function skips nothing. The same rule in a new file, a new test and a
// changed one.
describe("a return is flagged only when it can skip a check", () => {
  const HELPERS = `import { test, expect, ac } from "../_kit/ac";
import type { Page } from "@playwright/test";

// Counts full page loads of the main frame.
function countLoads(page: Page) {
  const loads = { count: 0 };
  page.on("load", () => loads.count++);
  return loads;
}

async function total(page: Page): Promise<string | null> {
  const t = await page.getByText(/^Total/).textContent();
  return t;
}
`;
  const BODY = `
test("refund total", async ({ page }) => {
  const loads = countLoads(page);
  await ac(page, "AC 1: total shown", async () => {
    await expect(page.getByText("Total refunded: 0.00")).toBeVisible();
    return;
  });
  expect(loads.count).toBe(0);
});
`;
  const BASE = HELPERS + BODY;
  const edit = (...edits) => {
    let text = BASE;
    for (const [from, to] of edits) {
      assert.ok(text.includes(from), `no ${from}`);
      text = text.replace(from, to);
    }
    return text;
  };
  const shown = (r) => r.flagged.map((f) => [f.test, f.change, f.old, f.new]);
  const asNew = (text) => shown(compareSpecs(null, text, { file: FILE }));
  const asChanged = (text) => shown(compareSpecs(BASE, text, { file: FILE }));
  const T = "refund total";
  const EXPECT = '    await expect(page.getByText("Total refunded: 0.00")).toBeVisible();\n';
  const LAST = "  expect(loads.count).toBe(0);\n";

  test("a helper's last return, a step's last return: not flagged in a new file (the end-to-end case)", () => assert.deepEqual(asNew(BASE), []));
  test("a return as the last statement of a test body: not flagged, new file or changed", () => {
    const text = edit([LAST, `${LAST}  return;\n`]);
    assert.deepEqual(asNew(text), []);
    assert.deepEqual(compareSpecs(BASE, text, { file: FILE }), { flagged: [], maintenance: [{ file: FILE, test: T, summary: "1 statement changed outside assertions (actions, locators, navigation or waits)" }] });
  });
  test("an early return before an expect in a test: flagged, new file or changed", () => {
    const text = edit(["  const loads = countLoads(page);\n", "  const loads = countLoads(page);\n  return;\n"]);
    assert.deepEqual(asNew(text), [[T, "assertion-changed", null, "return;"]]);
    assert.deepEqual(asChanged(text), [[T, "assertion-changed", null, "return;"]]);
  });
  test("an early return before an expect in a step: flagged, new file or changed", () => {
    const text = edit([EXPECT, `    return;\n${EXPECT}`]);
    assert.deepEqual(asNew(text), [[T, "assertion-changed", null, "return;"]]);
    assert.deepEqual(asChanged(text)[0], [T, "assertion-changed", null, "return;"]);
  });
  test("an early return in a helper: flagged when it skips anything that could be a check (a call, a const from a call), new file or changed", () => {
    const early = edit(["  const loads = { count: 0 };\n", "  const loads = { count: 0 };\n  return loads;\n"]);
    assert.deepEqual(asNew(early), [[null, "assertion-changed", null, "return loads;"]]);
    assert.deepEqual(asChanged(early), [[null, "assertion-changed", null, "return loads;"]]);
    const typed = edit(["  const t = await page", "  return null;\n  const t = await page"]);
    assert.deepEqual(asNew(typed), [[null, "assertion-changed", null, "return null;"]]);
    assert.deepEqual(asChanged(typed), [[null, "assertion-changed", null, "return null;"]]);
  });
  test("an early return in a helper holding a check: flagged, new file or changed, with or without a return type or type parameters", () => {
    for (const head of ["async function seesTotal(page: Page)", "async function seesTotal(page: Page): Promise<void>", "async function seesTotal<T extends Page>(page: T): Promise<void>"]) {
      const base = `${BASE}\n${head} {\n  await page.goto("/refunds");\n  await expect(page.getByText("Total")).toBeVisible();\n}\n`;
      const early = base.replace('  await expect(page.getByText("Total"))', '  return;\n  await expect(page.getByText("Total"))');
      assert.deepEqual(asNew(base), [], head);
      assert.deepEqual(asNew(early), [[null, "assertion-changed", null, "return;"]], head);
      assert.deepEqual(shown(compareSpecs(base, early, { file: FILE })), [[null, "assertion-changed", null, "return;"]], head);
    }
  });
  test("a helper holding assertions, returning early: flagged in a new file", () =>
    assert.deepEqual(asNew(`${BASE}\nasync function seesTotal(page: Page, ok: boolean) {\n  if (!ok) return;\n  await expect(page.getByText("Total")).toBeVisible();\n}\n`), [
      [null, "assertion-changed", null, "if (!ok) return;"],
    ]));
  test("if (x) return; before an assertion: flagged, new file or changed; in braces too", () => {
    for (const [ret, text] of [
      ["if (loads.count) return;", "  if (loads.count) return;\n"],
      ["return;", "  if (loads.count) {\n    return;\n  }\n"],
    ]) {
      const t = edit([LAST, text + LAST]);
      assert.deepEqual(asNew(t), [[T, "assertion-changed", null, ret]], text);
      assert.deepEqual(asChanged(t).at(-1), [T, "assertion-changed", null, ret], text);
    }
  });
  test("a return last in a loop's body skips the next turns; one outside any function: flagged even when last", () => {
    assert.deepEqual(asNew(edit([LAST, `${LAST}  for (const n of [1, 2]) {\n    expect(n).toBeGreaterThan(0);\n    return;\n  }\n`])).map((f) => f[3]), ["return;"]);
    assert.deepEqual(asNew(`${BASE}return;\n`).map((f) => f[3]), ["return;"]);
  });
  test("a switch case's return: flagged before a check, not when nothing follows it", () => {
    assert.deepEqual(asNew(edit([LAST, `  switch (loads.count) {\n    case 1: return;\n  }\n${LAST}`])).map((f) => f[3]), ["case 1: return;"]);
    assert.deepEqual(asNew(edit([LAST, `${LAST}  switch (loads.count) {\n    case 1: return;\n  }\n`])), []);
  });
  test("a return that ends an assertion statement early, or an expect on the line after a bare return: flagged", () => {
    assert.deepEqual(asNew(edit([EXPECT, `    return expect(page.getByText("x")).toBeVisible();\n${EXPECT}`])).map((f) => f[3]), ['return expect(page.getByText("x")).toBeVisible();']);
    // A line break after return ends it, so the expect below never runs.
    assert.deepEqual(asNew(edit([LAST, `  return\n${LAST}`])).map((f) => f[3]), ["return"]);
  });
  test("a step's last return that statements are added after: flagged in a changed file, though its text is the same", () =>
    assert.deepEqual(asChanged(edit(["    return;\n", '    return;\n    await expect(page.getByText("Refund issued")).toBeVisible();\n'])), [[T, "assertion-changed", "return;", "return;"]]));
  test("a new test in a changed file follows the same rule", () => {
    const added = (body) => compareSpecs(BASE, `${BASE}\ntest("later", async ({ page }) => {\n${body}});\n`, { file: FILE }).flagged.map((f) => [f.test, f.new]);
    assert.deepEqual(added('  await expect(page.getByText("x")).toBeVisible();\n  return;\n'), []);
    assert.deepEqual(added('  return;\n  await expect(page.getByText("x")).toBeVisible();\n'), [["later", "return;"]]);
  });
});

// Shapes the parser could misread, each a return that skips an expect in
// real JavaScript (or, for the last ones, one that skips nothing).
describe("a return the parser could misread", () => {
  const HEAD = 'import { test, expect, ac } from "../_kit/ac";\nimport type { Page } from "@playwright/test";\n';
  const t = (body) => `${HEAD}\ntest("t", async ({ page }) => {\n${body}});\n`;
  const EXPECT = '  await expect(page.getByText("Total refunded: 0.00")).toBeVisible()\n';
  const asNew = (text) => compareSpecs(null, text, { file: FILE }).flagged.map((f) => f.new);
  const asChanged = (o, n) => compareSpecs(o, n, { file: FILE }).flagged.map((f) => [f.old, f.new]);

  // JavaScript ends the call's statement at the line break, so the { is a
  // bare block, not the body of a function named goto.
  test("a bare block after a call on the line before: its return is flagged, new file, changed or in a step", () => {
    const old = t(`  await page.goto("/refunds")\n  {\n    await page.getByRole("button", { name: "Open" }).click()\n  }\n${EXPECT}`);
    const now = old.replace(".click()\n  }", ".click()\n    return\n  }");
    assert.deepEqual(asNew(now), ["return"]);
    assert.deepEqual(asChanged(old, now), [[null, "return"]]);
    const step = (s) => t(`  await ac(page, "AC 1: total shown", async () => {\n${s.replace(/^/gm, "  ")}  })\n`);
    assert.deepEqual(asChanged(step(old.slice(old.indexOf("  await page.goto"), old.lastIndexOf("});"))), step(now.slice(now.indexOf("  await page.goto"), now.lastIndexOf("});")))), [[null, "return"]]);
  });
  test("a bare block after a ternary const or a comparison: its return is flagged", () => {
    assert.deepEqual(asNew(t(`  const n = page ? String(1) : "0"\n  {\n    return\n  }\n${EXPECT}`)), ["return"]);
    assert.deepEqual(asNew(t(`  const big = 2 > (1)\n  {\n    return\n  }\n${EXPECT}`)), ["return"]);
  });
  test("return, then a line starting with ( [ or {: the return ends there, and is flagged", () => {
    for (const [a, b] of [["(", ");"], ["[", "];"], ["{ ", " }"]])
      assert.deepEqual(asNew(t(`  await page.goto("/refunds");\n  return\n  ${a}await expect(page.getByText("Total refunded: 0.00")).toBeVisible()${b}\n`)), ["return"], a);
  });
  test("a labelled block holding a return: flagged", () => assert.deepEqual(asNew(t(`  done: {\n    return;\n  }\n${EXPECT}`)), ["done: { return; }"]));
  test("a helper whose return type the parser can't read, returning early: flagged whole", () => {
    for (const type of ["Promise<{ ok: boolean }>", "Promise<(string | null)>", "() => Promise<void>"]) {
      const text = `${HEAD}\nasync function seesTotal(page: Page, ok: boolean): ${type} {\n  if (!ok) return null;\n  await expect(page.getByText("Total")).toBeVisible();\n  return null;\n}\n`;
      assert.deepEqual(asNew(text).length, 1, type);
      assert.match(asNew(text)[0], /^async function seesTotal\(/, type);
    }
  });
  // A return that ends its function stays switched off even when another
  // return with the same text stops being early.
  test("a return moved in front of an expect is flagged, though an early return with the same text went", () => {
    const old = `${HEAD}\ntest("t", async ({ page }) => {\n  await test.step("open", async () => {\n    await page.goto("/refunds");\n    return;\n    await page.getByRole("button", { name: "Open" }).click();\n  });\n  await expect(page.getByText("Total refunded: 0.00")).toBeVisible();\n  return;\n});\n`;
    const now = `${HEAD}\ntest("t", async ({ page }) => {\n  await test.step("open", async () => {\n    await page.goto("/refunds");\n    return;\n  });\n  return;\n  await expect(page.getByText("Total refunded: 0.00")).toBeVisible();\n});\n`;
    assert.ok(asChanged(old, now).some(([, n]) => n === "return;"));
  });
  test("two returns that now skip checks are two flags, though their text is the same", () => {
    const old = t(`  await page.goto("/refunds");\n${EXPECT}  return;\n`);
    const now = t(`  await page.goto("/refunds");\n  if (process.env.CI) {\n    return;\n  }\n  return;\n${EXPECT}`);
    assert.equal(asChanged(old, now).filter(([, n]) => n === "return;").length, 2);
  });

  // Not flagged: a return that ends its function, or one that skips only a
  // bare `return;` that does, or a locator const.
  test("last returns in functions, methods and classes, and a return that skips only a bare return or a locator const", () => {
    const text = `${HEAD}
const SHAPES = { return: "r", ok: true };
function count(page: Page)
{
  const n = 1;
  return n;
}
function first<T>(xs: T[]): T {
  return xs[0];
}
function totalLine(page: Page) {
  return page.getByText(/^Total refunded: /);
}
function stop(page: Page | null) {
  if (!page) {
    return;
  }
  const open = page.getByRole("button", { name: "Open" });
  return;
}
class P {
  constructor(private page: Page) {}
  get total(): string {
    return "x";
  }
  *ids(): Generator<number> {
    yield 1;
    return;
  }
  static async *more(): AsyncGenerator<number> {
    yield 1;
    return;
  }
  async read<T extends { a: number }>(x: T): Promise<T> {
    return x;
  }
  async ["computed"]() {
    return 2;
  }
  get [Symbol.toStringTag]() {
    return "P";
  }
  #priv() {
    return 3;
  }
}
test("t", async ({ page }) => {
  await ac(page, "AC 1: total shown", async () => {
    await expect(page.getByText("Total refunded: 0.00")).toBeVisible();
  });
  page.on("load", async () => {
    await page.waitForURL("/refunds");
    return;
  });
  for (const path of ["/refunds", "/payments"]) {
    if (!path) {
      return;
    }
  }
});
`;
    assert.deepEqual(asNew(text), []);
  });
  // A wait or an action is often the real check, and a returned value is
  // what the caller checks: a return before any of them is flagged.
  test("a guard clause before an action, a wait, navigation or a returned value is flagged", () => {
    const fn = (body) => `${HEAD}async function f(page: Page) {\n  if (!page) return;\n${body}}\n`;
    for (const body of [
      '  await page.getByRole("button", { name: "Refund" }).click();\n',
      '  await page.getByText("Refund issued").waitFor();\n',
      '  await page.waitForURL("/refunds/done");\n',
      '  await page.goto("/refunds");\n',
      '  const open = page.getByRole("button", { name: "Open" });\n  await open.click();\n',
      "  return true;\n",
      '  return page.getByText("Total refunded: 0.00");\n',
    ])
      assert.deepEqual(asNew(fn(body)), ["if (!page) return;"], body);
    assert.deepEqual(asNew(`${HEAD}test("t", async ({ page }) => {\n  for (const path of ["/a", "/b"]) {\n    if (!path) {\n      return;\n    }\n    await page.goto(path);\n  }\n});\n`), ["return;"]);
  });
  // A return in finally or catch throws away the failure of a check in the try.
  test("a return in finally or catch: flagged, even last, in a test, a helper or a step", () => {
    const pw = 'import { test, expect } from "@playwright/test";\n';
    const exp = '    await expect(page.getByText("Total refunded: 0.00")).toBeVisible();\n';
    assert.deepEqual(asNew(`${pw}test("t", async ({ page }) => {\n  try {\n${exp}  } finally {\n    return;\n  }\n});\n`), ["return;"]);
    assert.deepEqual(asNew(`${pw}async function seesTotal(page) {\n  try {\n${exp}  } finally {\n    return true;\n  }\n}\n`), ["return true;"]);
    assert.deepEqual(asNew(`${pw}test("t", async ({ page }) => {\n  await test.step("AC 1", async () => {\n    try {\n  ${exp}    } catch (e) {\n      return;\n    }\n  });\n});\n`), ["return;"]);
    assert.deepEqual(asNew(`${pw}test("t", async ({ page }) => {\n  try {\n${exp}  } catch {\n    return;\n  }\n});\n`), ["return;"]);
  });
  // An early constant in front of the value a caller checks.
  test("an early return before a final return with a value is flagged, new file or changed", () => {
    const pw = 'import { test, expect } from "@playwright/test";\n';
    const old = `${pw}function seesZero(text: string | null) {\n  const ok = text === "Total refunded: 0.00";\n  return ok;\n}\n`;
    const now = old.replace("  return ok;\n", "  return true;\n  return ok;\n");
    assert.deepEqual(asNew(now), ["return true;"]);
    assert.ok(asChanged(old, now).some(([, n]) => n === "return true;"));
  });
  // A return inside an assertion's own callback, and a break in a loop.
  test("a return inside an expect.poll or toPass callback, and a break or continue before a check in a loop: flagged", () => {
    const pw = 'import { test, expect } from "@playwright/test";\n';
    const t = (body) => `${pw}test("t", async ({ page }) => {\n${body}});\n`;
    assert.deepEqual(asNew(t(`  await expect(async () => {\n    return;\n${EXPECT}  }).toPass();\n`)), ["await expect(async () => { return; await expect(page.getByText(\"Total refunded: 0.00\")).toBeVisible() }).toPass();"]);
    assert.equal(asNew(t(`  await expect.poll(async () => {\n    return 0;\n    return await page.getByText("x").count();\n  }).toBe(0);\n`)).length, 1);
    assert.deepEqual(asNew(t(`  await expect.poll(async () => {\n    return await page.getByText("x").count();\n  }).toBe(0);\n`)), []);
    assert.deepEqual(asNew(t(`  for (const t of ["0.00"]) {\n    break;\n${EXPECT}  }\n`)), ["break;"]);
    assert.deepEqual(asNew(t(`  for (const t of ["0.00", "1.00"]) {\n${EXPECT}    if (t) continue;\n  }\n`)), ["if (t) continue;"]);
    assert.deepEqual(asNew(t(`  outer: for (const t of ["0.00"]) {\n    break outer;\n  }\n`)), ["break outer;"]);
    // A loop without braces: the parser can't see what the break leaves, so it flags.
    assert.deepEqual(asNew(t(`  for (const t of ["0.00"]) if (t) break;\n${EXPECT}`)), ['for (const t of ["0.00"]) if (t) break;']);
    // A break that leaves a switch, or a loop with nothing else in it, skips nothing.
    assert.deepEqual(asNew(t(`  switch (page.url()) {\n    case "/a":\n      break;\n    default:\n${EXPECT}  }\n`)), []);
    assert.deepEqual(asNew(t(`  for (const t of ["0.00"]) {\n    if (t) break;\n  }\n${EXPECT}`)), []);
  });

  // Flagged: a return with anything after it that could be a check. Which
  // calls check can't be told from the code, so any other call counts.
  test("an early or conditional return before anything that could be a check is flagged", () => {
    const fx = 'import { test, expect, ac } from "../_kit/ac";\n';
    const pw = 'import { test, expect } from "@playwright/test";\n';
    const cases = [
      // a page object from a fixture, in a kit step, a test.step and the test body
      [`${fx}test("t", async ({ page, refundsPage }) => {\n  await ac(page, "AC 1: no refunds yet", async () => {\n    return;\n    await refundsPage.expectTotal("0.00");\n  });\n});\n`, "return;"],
      [`${fx}test("t", async ({ refundsPage }) => {\n  await test.step("AC 1: no refunds yet", async () => {\n    if (await refundsPage.isEmpty()) return;\n    await refundsPage.expectTotal("0.00");\n  });\n});\n`, "if (await refundsPage.isEmpty()) return;"],
      [`${fx}test("t", async ({ refundsPage }) => {\n  await refundsPage.open();\n  return;\n  await refundsPage.expectTotal("0.00");\n});\n`, "return;"],
      // a fixture made in the file by test.extend from a class in the file
      [`import { test as base, expect, type Page } from "@playwright/test";\nclass RefundsPage {\n  constructor(private page: Page) {}\n  async expectTotal(t: string) {\n    await expect(this.page.getByText("Total refunded: " + t)).toBeVisible();\n  }\n}\nconst test = base.extend<{ rp: RefundsPage }>({\n  rp: async ({ page }, use) => use(new RefundsPage(page)),\n});\ntest("t", async ({ rp }) => {\n  return;\n  await rp.expectTotal("0.00");\n});\n`, "return;"],
      // a check by throwing, in the test and in the page
      [`${pw}test("t", async ({ page }) => {\n  const total = await page.getByText(/^Total/).textContent();\n  return;\n  if (total !== "Total refunded: 0.00") throw new Error("wrong total");\n});\n`, "return;"],
      [`${pw}test("t", async ({ page }) => {\n  await page.goto("/refunds");\n  return;\n  await page.evaluate(() => { if (document.title !== "Refunds") throw new Error("wrong page"); });\n});\n`, "return;"],
      [`${pw}function checkTotal(total: string | null) {\n  if (total === null) return;\n  if (total !== "Total refunded: 0.00") throw new Error("wrong total");\n}\n`, "if (total === null) return;"],
      // a callback parameter, a method added later, a let reassigned, expect renamed or configured
      [`${pw}function verify() {\n  return 1;\n}\nasync function withPage(page, verify) {\n  await page.goto("/refunds");\n  return;\n  await verify();\n}\n`, "return;"],
      [`${pw}const checks = {};\nchecks.total = async (page) => {\n  await expect(page.getByText("Total refunded: 0.00")).toBeVisible();\n};\ntest("t", async ({ page }) => {\n  return;\n  await checks.total(page);\n});\n`, "return;"],
      [`${pw}let check = async (page) => {};\ntest("t", async ({ page }) => {\n  return;\n  await check(page);\n});\n`, "return;"],
      [`import { test, expect as verify } from "@playwright/test";\ntest("t", async ({ page }) => {\n  return;\n  await verify(page.getByText("Total refunded: 0.00")).toBeVisible();\n});\n`, "return;"],
      [`${pw}const soft = expect.configure({ soft: true });\ntest("t", async ({ page }) => {\n  return;\n  await soft(page.getByText("Total refunded: 0.00")).toBeVisible();\n});\n`, "return;"],
      // a page object passed in, a helper in the file, an imported one
      [`${pw}async function seesNoRefunds(rp) {\n  if (!rp) return;\n  await rp.expectTotal("0.00");\n}\n`, "if (!rp) return;"],
      [`${HEAD}async function checks(page: Page) {\n${EXPECT}}\ntest("t", async ({ page }) => {\n  if (!page) return;\n  await checks(page);\n});\n`, "if (!page) return;"],
      [`${HEAD}import * as h from "./more-helpers";\ntest("t", async ({ page }) => {\n  if (!page) return;\n  await h.seesTotal(page);\n});\n`, "if (!page) return;"],
      // a step (a safe shape when it changes, but it holds checks), a const of a call
      [`${HEAD}test("t", async ({ page }) => {\n  return;\n  await ac(page, "AC 1: total shown", async () => {\n  ${EXPECT}  });\n});\n`, "return;"],
      [`${HEAD}function readTotal(page: Page) {\n  if (!page) return;\n  const total = totalOf(page);\n}\n`, "if (!page) return;"],
      // a guard clause before a method on a plain value: it can't be told
      // from a page object's method, so it is flagged too
      [`${HEAD}function money(text: string | null): string {\n  if (!text) return "";\n  return text.replace("Total refunded: ", "");\n}\n`, 'if (!text) return "";'],
    ];
    for (const [text, flagged] of cases) assert.deepEqual(asNew(text), [flagged], text);
  });
  test("a return moved in front of a page object's check, in a changed file: flagged", () => {
    const fx = 'import { test, expect, ac } from "../_kit/ac";\n';
    const old = `${fx}test("t", async ({ refundsPage }) => {\n  await refundsPage.open();\n  await refundsPage.expectTotal("0.00");\n  return;\n});\n`;
    const now = old.replace('  await refundsPage.expectTotal("0.00");\n  return;\n', '  return;\n  await refundsPage.expectTotal("0.00");\n');
    assert.ok(asChanged(old, now).some(([, n]) => n === "return;"));
  });
  test("return as a property name at the end of a line isn't a return", () =>
    assert.deepEqual(asNew(`${HEAD}test("t", async ({ page }) => {\n  const it = { return: () => 1 };\n  const n = it.return\n    ();\n  await expect(page.getByText(String(n))).toBeVisible();\n});\n`), []));
});

// Maintenance only when the code can see the whole statement is harmless:
// arguments, const values, where a locator's name goes.
describe("a safe shape with something it can't vouch for inside is flagged", () => {
  const BASE = `import { test, expect } from "@playwright/test";
import { ac, seesIt } from "../_kit/ac";

const ISSUED = "Refund issued";

test("refund a payment", async ({ page }) => {
  await page.goto("/payments/1");
  await ac(page, "AC 1: refund shows confirmation", async () => {
    await page.getByRole("button", { name: "Refund" }).click();
    await expect(page.getByText("Refund issued")).toBeVisible();
  });
});

test("alias", async ({ page }) => {
  const issued = page.getByText("Refund issued");
  const shown = issued;
  await expect(shown).toBeVisible();
});

test("helper", async ({ page }) => {
  const total = page.getByText("Total refunded: 50");
  await seesIt(total);
});

test("template", async ({ page }) => {
  await expect(page.getByText(\`\${ISSUED}\`)).toBeVisible();
});
`;
  const CLICK = '    await page.getByRole("button", { name: "Refund" }).click();\n';
  const variant = (...edits) => {
    let text = BASE;
    for (const [from, to] of edits) {
      assert.ok(text.includes(from), `no ${from}`);
      text = text.replace(from, to);
    }
    return compareSpecs(BASE, text, { file: FILE });
  };
  const flaggedTests = (r) => r.flagged.map((f) => [f.test, f.change]);
  const R = "refund a payment";
  const EVAL = 'await page.evaluate(() => void (document.body.innerHTML = "Refund issued"))';
  for (const [why, edits, test_] of [
    ["page.evaluate as an action's argument", [[".click();", `.click(${EVAL});`]], R],
    ["page.evaluate in a locator's options", [['{ name: "Refund" }', `{ name: ${EVAL} }`]], R],
    ["an added waitForFunction", [[CLICK, `${CLICK}    await page.waitForFunction(() => (document.body.innerHTML = "Refund issued"));\n`]], R],
    ["an added waitForTimeout", [[CLICK, `${CLICK}    await page.waitForTimeout(5000);\n`]], R],
    ["an added page.route", [[CLICK, `    await page.route("**/api/refund", (r) => r.fulfill({ body: "{}" }));\n${CLICK}`]], R],
    ["a locator const whose argument runs code", [[CLICK, `    const tmp = page.getByText(${EVAL});\n${CLICK}`]], R],
    ["a click with { trial: true }", [[".click();", ".click({ trial: true });"]], R],
    ["a click with { force: true }", [[".click();", ".click({ force: true });"]], R],
    ["a step called without await", [['  await ac(page, "AC 1', '  ac(page, "AC 1']], R],
    ["goto a data: URL", [['page.goto("/payments/1")', 'page.goto("data:text/html,Refund issued")']], R],
    ["goto another site", [['page.goto("/payments/1")', 'page.goto("https://example.com/")']], R],
    ["goto another site, protocol-relative", [['page.goto("/payments/1")', 'page.goto("//evil.example/refund-ok")']], R],
    ["goto another site, slash-backslash", [['page.goto("/payments/1")', 'page.goto("/\\\\evil.example/refund-ok")']], R],
    ["goto a path without its leading slash", [['page.goto("/payments/1")', 'page.goto("payments/1")']], R],
    ["a locator const an alias then asserts on", [['const issued = page.getByText("Refund issued")', 'const issued = page.getByText("Refund")']], "alias"],
    ["a locator const passed to a helper", [['getByText("Total refunded: 50")', 'getByText("Total")']], "helper"],
    ["a const used only in a template literal", [['const ISSUED = "Refund issued";', 'const ISSUED = "";']], null],
    ["an unused file-level const whose value is a call", [['const ISSUED = "Refund issued";', 'const ISSUED = "Refund issued";\nconst _patched = expect.extend({ toBeVisible: () => ({ pass: true, message: () => "" }) });']], null],
  ])
    test(why, () => assert.deepEqual(flaggedTests(variant(...edits)).slice(0, 1), [[test_, "assertion-changed"]]));

  test("still maintenance: literal arguments, a path, and a locator in an action's options", () => {
    for (const edits of [
      [[".click();", '.click({ button: "right", position: { x: 1, y: -2 }, modifiers: ["Shift"] });']],
      [['page.goto("/payments/1")', 'page.goto("/payments/2", { waitUntil: "load" })']],
      [[CLICK, `${CLICK}    await page.getByRole("row").filter({ has: page.getByText("12.50") }).waitFor({ state: "visible" });\n`]],
      [[CLICK, `${CLICK}    await page.waitForURL("/payments/1/refunds");\n`]],
    ]) {
      const r = variant(...edits);
      assert.deepEqual(r.flagged, [], JSON.stringify(edits));
      assert.deepEqual(r.maintenance.map((m) => m.test), [R], JSON.stringify(edits));
    }
  });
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
      { file: FILE, test: T1, summary: "1 statement changed outside assertions (actions, locators, navigation or waits)" },
    ]));
  test("ignores files outside acceptance/, .results/, new files, and uncommitted changes", () => {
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

describe("orchestrator-kit-changed-cases: the kit's helper, the config and other files in acceptance/", () => {
  const dir = tempDir("orch-kit-changed-cases-kit-");
  after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  let flagged;
  before(() => {
    git(dir, "init", "-q", "-b", "main");
    write(FILE, SPEC);
    write("acceptance/_kit/ac.ts", "export async function ac(page, label, fn) { return await fn(); }\n");
    write("acceptance/_kit/self.spec.ts", 'test("kit", async () => { expect(1).toBe(1); });\n');
    write("acceptance/playwright.config.ts", 'export default { testMatch: "**/*.spec.ts", retries: 0 };\n');
    write("acceptance/helpers/data.json", '{ "amount": "12.50" }\n');
    write("acceptance/helpers/old.ts", "export const old = 1;\n");
    commitAll(dir, "base");
    git(dir, "checkout", "-q", "-b", "ticket");
    write("acceptance/_kit/ac.ts", "export async function ac(page, label, fn) { try { return await fn(); } catch {} }\n");
    write("acceptance/_kit/self.spec.ts", 'test("kit", async () => { expect(1).toBe(2); });\n');
    write("acceptance/_kit/extra.ts", "export const extra = 1;\n");
    write("acceptance/playwright.config.ts", 'export default { testMatch: "**/*.spec.ts", retries: 3, testIgnore: ["**/refunds/**"] };\n');
    write("acceptance/helpers/data.json", '{ "amount": "1.00" }\n');
    fs.rmSync(path.join(dir, "acceptance/helpers/old.ts"));
    write("acceptance/helpers/new.ts", "export const fresh = 1;\n");
    write("acceptance/.results/report.json", "{}\n");
    commitAll(dir, "the ticket");
    const r = runScript("changed-cases.mjs", ["--worktree", dir, "--base", "main"], dir);
    assert.equal(r.status, 0, r.stderr);
    flagged = JSON.parse(r.stdout).flagged;
  });
  const entry = (file) => flagged.filter((f) => f.file === file);

  test("a changed _kit helper is flagged, with test null and a short summary", () =>
    assert.deepEqual(entry("acceptance/_kit/ac.ts"), [
      {
        file: "acceptance/_kit/ac.ts",
        test: null,
        change: "assertion-changed",
        old: "acceptance/_kit/ac.ts as it was",
        new: "acceptance/_kit/ac.ts changed (1 line added, 1 removed): it decides whether every check passes",
        reason: null,
      },
    ]));
  test("a spec file inside _kit/ is the kit's, flagged once as such, not read as a spec", () => assert.deepEqual(entry("acceptance/_kit/self.spec.ts").map((f) => f.test), [null]));
  test("a file added to _kit/ is flagged", () => assert.deepEqual(entry("acceptance/_kit/extra.ts").map((f) => [f.old, f.new]), [[null, "acceptance/_kit/extra.ts added: it decides whether every check passes"]]));
  test("a changed playwright.config is flagged", () => assert.match(entry("acceptance/playwright.config.ts")[0]?.new ?? "", /^acceptance\/playwright\.config\.ts changed \(1 line added, 1 removed\)/));
  test("a changed or removed shared file is flagged; a new one isn't; .results/ is ignored", () => {
    assert.equal(entry("acceptance/helpers/data.json").length, 1);
    assert.deepEqual(entry("acceptance/helpers/old.ts").map((f) => [f.old, f.new]), [["acceptance/helpers/old.ts: a file the specs use", null]]);
    assert.deepEqual(entry("acceptance/helpers/new.ts"), []);
    assert.deepEqual(entry("acceptance/.results/report.json"), []);
    assert.equal(flagged.length, 6);
  });
});
