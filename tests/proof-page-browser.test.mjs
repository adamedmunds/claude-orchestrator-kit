// node --test tests/
// The proof page in a real browser (Chromium through Playwright): three
// pages (a passing ticket with a real recorded video, a ticket with a
// flagged change and no reason, a test-only ticket) have no sideways scroll
// at phone width (390 px) or desktop width, in light and dark, and a video
// chapter link seeks the video to its step.
//
// Needs @playwright/test and its Chromium (see playwright-helper.mjs);
// skipped, saying why, without them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { flaggedNoReason, full, testOnly, writeEvidence } from "./evidence-variants.mjs";
import { chromiumFrom, findPlaywright } from "./playwright-helper.mjs";
import { script, tempDir } from "./setup-helpers.mjs";

const pw = findPlaywright();

describe("the proof page in Chromium", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-proof-browser-");
  let browser;
  const pages = {};

  before(async () => {
    browser = await chromiumFrom(pw).launch();
    // A real .webm, about 6 seconds long, and a small PNG.
    const media = path.join(tmp, "media");
    const ctx = await browser.newContext({ viewport: { width: 320, height: 180 }, recordVideo: { dir: media, size: { width: 320, height: 180 } } });
    try {
      const page = await ctx.newPage();
      for (const label of ["Start", "AC 1", "AC 2"]) {
        await page.setContent(`<h1 style="font:24px system-ui">${label}</h1>`);
        await page.waitForTimeout(2000);
      }
      await page.screenshot({ path: path.join(media, "shot.png") });
    } finally {
      await ctx.close();
    }
    const webm = fs.readdirSync(media).find((f) => f.endsWith(".webm"));

    const make = (name, data, withMedia) => {
      const file = writeEvidence(tmp, data, name);
      const dir = path.dirname(file);
      if (withMedia) {
        fs.mkdirSync(path.join(dir, "videos"));
        fs.copyFileSync(path.join(media, webm), path.join(dir, "videos", "refund-reason.webm"));
        fs.mkdirSync(path.join(dir, "screenshots"));
        fs.copyFileSync(path.join(media, "shot.png"), path.join(dir, "screenshots", "ac1-list.png"));
      }
      const r = spawnSync(process.execPath, [script("proof-page.mjs"), file], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      pages[name] = pathToFileURL(path.join(dir, "index.html")).href;
    };
    make("passing", full(), true);
    make("flagged", flaggedNoReason(), true);
    make("test-only", testOnly(), false);
  });
  after(async () => {
    await browser?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });

  for (const name of ["passing", "flagged", "test-only"])
    for (const width of [390, 1280])
      for (const colorScheme of ["light", "dark"])
        test(`${name}: no sideways scroll at ${width} px, ${colorScheme}, with every folded section open`, async () => {
          const ctx = await browser.newContext({ viewport: { width, height: 800 }, colorScheme });
          try {
            const page = await ctx.newPage();
            await page.goto(pages[name]);
            await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
            const { scroll, inner, bg } = await page.evaluate(() => ({
              scroll: document.documentElement.scrollWidth,
              inner: window.innerWidth,
              bg: getComputedStyle(document.body).backgroundColor,
            }));
            assert.ok(scroll <= inner, `the page is ${scroll} px wide in a ${inner} px window`);
            assert.equal(bg, colorScheme === "dark" ? "rgb(15, 18, 22)" : "rgb(255, 255, 255)");
          } finally {
            await ctx.close();
          }
        });

  test("a chapter link seeks the video to its step", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
    try {
      const page = await ctx.newPage();
      await page.goto(pages.passing);
      await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
      await page.locator("#video a.chapter, .chapters a.chapter").filter({ hasText: "0:04" }).click();
      await page.waitForFunction(() => document.querySelector("video").currentTime >= 4.4);
      const t = await page.evaluate(() => document.querySelector("video").currentTime);
      assert.ok(t >= 4.4 && t < 5.5, `currentTime ${t}`);
    } finally {
      await ctx.close();
    }
  });
});
