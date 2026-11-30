// node --test tests/
// The acceptance library's helper (templates/acceptance/_kit/ac.ts), run for
// real with Playwright against a tiny page: a passing step, a failing step
// and a step whose expect.soft fails, each checked in acceptance-results.json.
//
// This repo doesn't install Playwright. The test uses @playwright/test when
// it resolves from the repo, or from the folder named by
// ORCH_KIT_PLAYWRIGHT_DIR (one with node_modules/@playwright/test and its
// Chromium installed, e.g. a scratch folder after `npm i -D @playwright/test`
// and `npx playwright install chromium`); otherwise it's skipped, saying so.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { kit, plugin, tempDir } from "./setup-helpers.mjs";

// Where @playwright/test is, and whether its Chromium is installed: { cli } or { skip }.
function findPlaywright() {
  const from = [kit, process.env.ORCH_KIT_PLAYWRIGHT_DIR].filter(Boolean);
  for (const dir of from) {
    let entry;
    try {
      entry = createRequire(path.join(path.resolve(dir), "package.json")).resolve("@playwright/test");
    } catch {
      continue;
    }
    const pkgDir = path.dirname(entry);
    // The browser Playwright would launch, asked in a child so this process
    // doesn't load Playwright.
    const probe = spawnSync(
      process.execPath,
      [
        "-e",
        `const { createRequire } = require("module");
         const pw = createRequire(${JSON.stringify(entry)}).resolve("playwright");
         const { chromium } = createRequire(pw)("playwright-core");
         process.stdout.write(chromium.executablePath());`,
      ],
      { encoding: "utf8" },
    );
    const exe = probe.status === 0 ? probe.stdout.trim() : "";
    if (!exe || !fs.existsSync(exe)) return { skip: `@playwright/test is in ${dir}, but its Chromium isn't installed (npx playwright install chromium)` };
    return { cli: path.join(pkgDir, "cli.js"), nodeModules: path.dirname(path.dirname(pkgDir)) };
  }
  return {
    skip: "needs @playwright/test, which this repo doesn't install: set ORCH_KIT_PLAYWRIGHT_DIR to a folder that has it (and its Chromium) to run it",
  };
}

const pw = findPlaywright();

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Helper check</title></head>
<body style="margin:0;font:16px system-ui">
<h1>Helper check</h1>
<p id="status" role="status"></p>
<button style="position:fixed;bottom:4px;left:4px" onclick="document.getElementById('status').textContent='Bottom clicked'">Bottom</button>
</body></html>`;

const SPEC = `import { test, expect, ac } from "../_kit/ac";

test("passing", { tag: "@KIT-1" }, async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 1: a button under the banner still clicks", async () => {
    await expect(page.locator("orchestrator-kit-ac-banner")).toHaveCount(1);
    await expect(page.getByText("AC 1: a button under")).toHaveCount(0);
    await expect(page.locator("div")).toHaveCount(0);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    expect(height).toBeLessThanOrEqual(720);
    await page.getByRole("button", { name: "Bottom" }).click({ timeout: 3000 });
    await expect(page.getByRole("status")).toHaveText("Bottom clicked");
  });
  await expect(page.locator("orchestrator-kit-ac-banner")).toHaveCount(0);
});

test("failing", async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 2: fails", async () => {
    await expect(page.getByRole("status")).toHaveText("never shown", { timeout: 300 });
  });
});

test("soft", async ({ page }) => {
  await page.goto("/");
  await ac(page, "AC 3: soft check", async () => {
    expect.soft(1).toBe(2);
  });
  await ac(page, "AC 4: after the soft failure", async () => {
    await expect(page.getByRole("heading", { name: "Helper check" })).toBeVisible();
  });
});
`;

describe("acceptance helper, run with Playwright", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-acc-");
  let server;
  const results = {};
  let run;
  before(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const proj = path.join(tmp, "proj");
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "helper-check", private: true }));
    fs.cpSync(path.join(plugin, "templates", "acceptance"), path.join(proj, "acceptance"), { recursive: true });
    fs.mkdirSync(path.join(proj, "acceptance", "kit"));
    fs.writeFileSync(path.join(proj, "acceptance", "kit", "helper.spec.ts"), SPEC);
    fs.symlinkSync(pw.nodeModules, path.join(proj, "node_modules"), "junction");
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    run = await new Promise((resolve) => {
      const child = spawn(process.execPath, [pw.cli, "test", "--config", "acceptance/playwright.config.ts"], {
        cwd: proj,
        env: { ...env, ACCEPTANCE_BASE_URL: `http://127.0.0.1:${server.address().port}`, ACCEPTANCE_BANNER_MS: "100", CI: "1" },
      });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      child.on("close", (code) => resolve({ code, out }));
    });
    const outDir = path.join(proj, "acceptance", ".results", "test-output");
    for (const d of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
      const f = path.join(outDir, d, "acceptance-results.json");
      if (fs.existsSync(f)) {
        const r = JSON.parse(fs.readFileSync(f, "utf8"));
        results[r.title] = { ...r, dir: path.join(outDir, d) };
      }
    }
  });
  after(() => {
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });

  test("the run ends failed (two tests fail on purpose) and writes a results file per test", () => {
    assert.equal(run.code, 1, run.out);
    assert.deepEqual(Object.keys(results).sort(), ["failing", "passing", "soft"], run.out);
  });

  test("a passing step: passed, timed against the video, which exists; the banner kept out of the page's way", () => {
    const r = results.passing;
    assert.equal(r.status, "passed", run.out);
    assert.deepEqual(r.tags, ["@KIT-1"]);
    assert.equal(r.file, "kit/helper.spec.ts");
    assert.equal(r.steps.length, 1);
    const [s] = r.steps;
    assert.equal(s.label, "AC 1: a button under the banner still clicks");
    assert.equal(s.status, "passed");
    assert.ok(Number.isInteger(s.startMs) && s.startMs >= 0 && s.endMs > s.startMs, JSON.stringify(s));
    assert.equal(r.video, "video.webm");
    assert.ok(fs.statSync(path.join(r.dir, r.video)).size > 0);
    assert.ok(!Number.isNaN(Date.parse(r.videoStartedAt)));
  });

  test("a failing step: failed, with the error", () => {
    const r = results.failing;
    assert.equal(r.status, "failed");
    assert.equal(r.steps[0].status, "failed");
    assert.match(r.steps[0].error, /toHaveText/);
    assert.match(r.error, /toHaveText/);
  });

  test("an expect.soft failing inside a step fails that step, not the next", () => {
    const r = results.soft;
    assert.equal(r.status, "failed");
    assert.deepEqual(
      r.steps.map((s) => [s.label, s.status]),
      [
        ["AC 3: soft check", "failed"],
        ["AC 4: after the soft failure", "passed"],
      ],
    );
    assert.match(r.steps[0].error, /toBe/);
  });
});
