// node --test tests/
// The factory page in a real browser (Chromium through Playwright), served
// by the real server: changes show in every view by themselves, what a
// ticket says is shown as text, and it can be read and used at phone width,
// in light and dark, by keyboard and with reduced motion.
//
// Needs @playwright/test and its Chromium (see playwright-helper.mjs);
// skipped, saying why, without them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { busyDay, kitRepoAt, record } from "./factory-helpers.mjs";
import { chromiumFrom, findPlaywright } from "./playwright-helper.mjs";
import { script, tempDir } from "./setup-helpers.mjs";

const pw = findPlaywright();
const VIEWS = { shop: "Workshop", board: "Board", line: "Timeline" };

describe("the factory page in Chromium", { skip: pw.skip ?? false }, () => {
  const tmp = tempDir("orch-kit-factory-page-");
  const config = path.join(tmp, "config");
  const factory = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [script("factory.mjs"), ...args, "--no-open"], { cwd, encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: config } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  let browser;
  let address;
  let day;
  let odd;

  before(async () => {
    fs.mkdirSync(config);
    const session = "00000000-0000-0000-0000-000000000001";
    const file = path.join(config, "projects", "C--mapmaker", `${session}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}\n");
    const old = new Date(Date.now() - 35 * 60_000);
    fs.utimesSync(file, old, old);
    day = busyDay(path.join(tmp, "day"), { session });
    // Another with what a real day can throw at it: many tickets, many
    // parts, long words, and text that looks like HTML.
    odd = kitRepoAt(path.join(tmp, "day", "a-repo-with-quite-a-long-name"));
    const html = (what) => `<img src=x onerror="window.ran='${what}'">`;
    const dir = record(odd, "odd-1", [
      [50, { title: `${html("title")} & co`, step: "plan" }],
      [40, { step: "build", part: [9, 30], branch: `feat/odd-1-${html("branch")}` }],
      [20, { ask: html("ask"), todo: [html("todo")], detail: html("detail") }],
    ]);
    fs.writeFileSync(path.join(dir, "decisions.tsv"), `ts\tphase\tdecision\twhy\tprinciple\tevidence\tresult\n2026-01-02T10:00:00Z\tbuild\t${html("decision")}\t${html("why")}\tnone\tbrief.md\topen\n`);
    for (let i = 2; i <= 12; i++) record(odd, `odd-${i}`, [[30 + i, { title: i % 2 ? `Ticket ${i}` : `Internationalisationalisation-of-everything number ${i}`, step: "build", part: [2, 13] }]]);
    record(odd, "odd-13", [[90, { title: html("queued"), step: "queued", note: html("note") }]]);
    record(odd, "odd-14", [[90, { title: html("merged"), step: "merged" }]]);
    for (const r of [day.shop, day.maps, day.game, odd]) address = /http:\/\/localhost:\d+/.exec(factory(r.main, "on"))[0];
    browser = await chromiumFrom(pw).launch();
  });
  after(async () => {
    await browser?.close();
    if (address) for (const r of [day.shop, day.maps, day.game, odd]) factory(tmp, "off", r.main);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  // A page on one view, with its errors kept; `fn` gets (page).
  async function on(view, options, fn) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", ...options });
    try {
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto(`${address}/#${view}`);
      await page.waitForSelector(`.view.${view}`);
      await page.evaluate(() => document.fonts.ready);
      await fn(page);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
  const ticket = (key) => `[data-pick*="/${key}-"]`;

  for (const [view, name] of Object.entries(VIEWS))
    test(`${name}: a new step, a question and its answer each show within 5 seconds, without a reload`, () =>
      on(view, {}, async (page) => {
        await page.evaluate(() => (window.same = true));
        const id = `new-${Object.keys(VIEWS).indexOf(view) + 1}`;
        const shows = (text) => page.waitForFunction(([sel, t]) => document.querySelector(sel)?.textContent.includes(t), [ticket(id), text], { timeout: 5000 });
        record(day.game, id, [[0, { title: "Brand new", step: "build", part: [1, 2] }]]);
        await shows("Building part 1 of 2");
        const before = await page.title();
        record(day.game, id, [[0, { ask: "Blue or green?" }]]);
        await shows("Blue or green?");
        assert.notEqual(await page.title(), before, "the tab's count of what needs you");
        assert.match(await page.title(), /^\(\d+\) Factory$/);
        record(day.game, id, [[0, { step: "test" }]]);
        await shows("Testing");
        assert.equal(await page.title(), before);
        record(day.game, id, [[0, { step: "dropped" }]]);
        await page.waitForFunction((sel) => !document.querySelector(sel), ticket(id), { timeout: 5000 });
        assert.equal(await page.evaluate(() => window.same), true, "the page was loaded again");
      }));

  for (const view of Object.keys(VIEWS))
    test(`${VIEWS[view]}: what a ticket says is shown as text, never run`, () =>
      on(view, {}, async (page) => {
        await page.click(ticket("odd-1"));
        const text = await page.evaluate(() => document.body.innerText);
        for (const what of ["title", "ask", "todo", "detail", "decision", "why", "branch", "queued", "merged"]) assert.ok(text.includes(`onerror="window.ran='${what}'"`), what);
        assert.deepEqual(await page.evaluate(() => [window.ran, document.images.length]), [undefined, 0]);
      }));

  for (const view of Object.keys(VIEWS))
    for (const width of [390, 1024])
      test(`${VIEWS[view]}: nothing scrolls sideways at ${width} px, with a ticket open too`, () =>
        on(view, { viewport: { width, height: 844 } }, async (page) => {
          // The board's columns are the one thing that may, inside the view.
          const wide = () =>
            page.evaluate(() =>
              [document.documentElement, ...document.querySelectorAll(".view, .drawer, .bar, #notes, #key")]
                .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth && !(el.matches(".board") && innerWidth > 390))
                .map((el) => `${el.className || el.tagName}: ${el.scrollWidth} in ${el.clientWidth}`),
            );
          assert.deepEqual(await wide(), []);
          await page.click(ticket("odd-1"));
          assert.deepEqual(await wide(), []);
          await page.click("[data-close]");
          await page.click(".ask-key");
          assert.deepEqual(await wide(), []);
        }));

  // Every piece of text against the pixels really behind it: a picture of
  // the page with the text hidden, and the text's own colour.
  async function contrast(page, within) {
    const texts = await page.evaluate((sel) => {
      const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const rgba = (colour) => {
        paint.clearRect(0, 0, 1, 1);
        paint.fillStyle = colour;
        paint.fillRect(0, 0, 1, 1);
        return [...paint.getImageData(0, 0, 1, 1).data];
      };
      const out = [];
      for (const root of document.querySelectorAll(sel)) {
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const el = walk.currentNode.parentElement;
          if (!walk.currentNode.data.trim() || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
          const range = document.createRange();
          range.selectNodeContents(walk.currentNode);
          let alpha = 1;
          for (let e = el; e; e = e.parentElement) alpha *= Number(getComputedStyle(e).opacity);
          for (const r of range.getClientRects()) {
            const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
            const top = document.elementFromPoint(x, y);
            if (!top || !(el.contains(top) || top.contains(el))) continue; // off the page, or under something
            out.push({ text: walk.currentNode.data.trim().slice(0, 40), colour: rgba(getComputedStyle(el).color), alpha, box: [r.x, r.y, r.width, r.height].map(Math.round) });
          }
        }
      }
      return out;
    }, within);
    const hide = await page.addStyleTag({ content: "*, *::before, *::after { color: transparent !important; text-shadow: none !important; }" }).catch(() => null);
    assert.ok(hide, "couldn't hide the text");
    const png = (await page.screenshot({ scale: "css" })).toString("base64");
    await hide.evaluate((el) => el.remove());
    const lab = await browser.newPage();
    try {
      return await lab.evaluate(
        async ([list, data]) => {
          const img = new Image();
          img.src = `data:image/png;base64,${data}`;
          await img.decode();
          const c = document.createElement("canvas");
          [c.width, c.height] = [img.width, img.height];
          const g = c.getContext("2d", { willReadFrequently: true });
          g.drawImage(img, 0, 0);
          const lum = (rgb) => {
            const [r, gr, b] = rgb.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
            return 0.2126 * r + 0.7152 * gr + 0.0722 * b;
          };
          return list.map(({ text, colour, alpha, box: [x, y, w, h] }) => {
            const px = g.getImageData(x, y, Math.max(1, w), Math.max(1, h)).data;
            const ratios = [];
            for (let i = 0; i < px.length; i += 4) {
              const back = [px[i], px[i + 1], px[i + 2]];
              const a = (colour[3] / 255) * alpha;
              const [l1, l2] = [lum(back.map((b, k) => colour[k] * a + b * (1 - a))), lum(back)].sort((p, q) => q - p);
              ratios.push((l1 + 0.05) / (l2 + 0.05));
            }
            // The worst tenth is the background's darkest or lightest part,
            // not a stray pixel of a border the box touches.
            ratios.sort((p, q) => p - q);
            return { text, ratio: ratios[Math.floor(ratios.length / 10)] };
          });
        },
        [texts, png],
      );
    } finally {
      await lab.close();
    }
  }
  for (const colorScheme of ["light", "dark"])
    for (const view of Object.keys(VIEWS))
      test(`${VIEWS[view]}, ${colorScheme}: all text is at least 4.5:1 against what's behind it, side panel and key too`, () =>
        on(view, { colorScheme, viewport: { width: 1440, height: 2200 }, bypassCSP: true }, async (page) => {
          const check = async (within, least) => {
            const all = await contrast(page, within);
            assert.ok(all.length >= least, `only ${all.length} pieces of text found in ${within}`);
            assert.deepEqual(all.filter((t) => t.ratio < 4.5).map((t) => `${t.text}: ${t.ratio.toFixed(2)}`), []);
          };
          await check(".bar, .view", 60);
          await page.click(ticket("shop-37"));
          await check(".drawer", 25);
          await page.keyboard.press("Escape");
          await page.click(".ask-key");
          await check("#key", 8);
        }));

  test("by keyboard: change view, open a ticket, read it, close it, and be back where you were", () =>
    on("shop", {}, async (page) => {
      const focused = () => page.evaluate(() => document.activeElement.dataset.view ?? document.activeElement.dataset.pick ?? document.activeElement.id);
      const tabTo = async (what) => {
        for (let i = 0; i < 40; i++) {
          if (what.test(await focused())) return;
          await page.keyboard.press("Tab");
        }
        assert.fail(`Tab never reached ${what}`);
      };
      await tabTo(/^board$/);
      await page.keyboard.press("Enter");
      await page.waitForSelector(".view.board");
      await tabTo(/shop-33/);
      await page.keyboard.press("Enter");
      await page.waitForSelector(".drawer.open");
      assert.equal(await focused(), "dt", "the panel's title");
      assert.equal(await page.textContent("#dt"), "Notes on an order");
      // The page is drawn again under the reader: focus stays.
      record(day.shop, "shop-33", [[0, { note: "Something else now" }]]);
      await page.waitForFunction(() => document.querySelector(".drawer").textContent.includes("Something else now"), null, { timeout: 5000 });
      assert.equal(await focused(), "dt");
      await page.keyboard.press("Escape");
      assert.match(await focused(), /shop-33/);
      assert.equal(await page.locator(".drawer.open").count(), 0);
      assert.equal(await page.locator(".drawer").isVisible(), false, "a closed panel can't be tabbed into");
    }));
  test("a ticket's panel is drawn again under you: what you opened stays open, and focus stays on it", () =>
    on("board", {}, async (page) => {
      await page.click(ticket("shop-37"));
      await page.click(".drawer summary");
      record(day.shop, "shop-37", [[0, { branch: "feat/shop-37-renamed" }]]);
      await page.waitForFunction(() => document.querySelector(".drawer").textContent.includes("shop-37-renamed"), null, { timeout: 5000 });
      assert.deepEqual(await page.evaluate(() => [document.querySelector(".drawer details").open, document.activeElement.tagName]), [true, "SUMMARY"]);
      await page.click("[data-close]");
      await page.click(ticket("shop-37"));
      assert.equal(await page.evaluate(() => document.querySelector(".drawer details").open), false, "opened again, it starts closed");
    }));
  test("the ? explains the view you are on, and Escape closes it before the ticket behind it", () =>
    on("shop", {}, async (page) => {
      await page.click(ticket("shop-37"));
      await page.click(".ask-key");
      assert.match(await page.innerText("#key"), /boxes beside a worker[\s\S]*Gone quiet/);
      await page.keyboard.press("Escape");
      assert.deepEqual([await page.locator("#key").isVisible(), await page.locator(".drawer.open").count()], [false, 1]);
      await page.click('[data-view="line"]');
      await page.click(".ask-key");
      assert.match(await page.innerText("#key"), /On a row/);
    }));
  test("reduced motion: nothing moves, changing view included; without it, things do", async () => {
    const moving = (page) => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
    await on("shop", { reducedMotion: "reduce" }, async (page) => {
      assert.equal(await moving(page), 0);
      await page.click('[data-view="board"]');
      assert.equal(await moving(page), 0);
      await page.click(ticket("shop-37"));
      assert.equal(await moving(page), 0);
    });
    await on("shop", { reducedMotion: "no-preference" }, async (page) => assert.ok((await moving(page)) > 0));
  });
  test("one repo at a time, and a dot on each repo that needs you", () =>
    on("board", {}, async (page) => {
      const button = (name) => page.locator("#projects button", { hasText: name });
      assert.equal(await button("mapmaker").locator("i").count(), 1);
      await button("mapmaker").click();
      const repos = await page.evaluate(() => [...new Set([...document.querySelectorAll(".view .tag")].map((t) => t.textContent))]);
      assert.deepEqual(repos, ["mapmaker"]);
      assert.match(await page.innerText("#sum"), /2 need you\s*1 working/);
    }));
  test("with one repo on the page there is no list of repos to choose from", () =>
    on("shop", {}, async (page) => {
      assert.equal(await page.locator("#projects").isVisible(), true);
      await page.route("**/api/state", async (r) => {
        const { repos } = await (await r.fetch({ headers: {} })).json();
        await r.fulfill({ json: { repos: repos.slice(0, 1) } });
      });
      await page.waitForFunction(() => document.querySelectorAll(".floor").length === 1, null, { timeout: 5000 });
      assert.equal(await page.locator("#projects").isVisible(), false);
    }));
  test("links: the app and the proof page, which opens", () =>
    on("board", {}, async (page) => {
      await page.click(ticket("shop-37"));
      assert.equal(await page.getAttribute(".facts a[href*=':3000']", "href"), "http://localhost:3000");
      const [proof] = await Promise.all([page.context().waitForEvent("page"), page.click("text=Open the proof page")]);
      await proof.waitForLoadState();
      assert.equal(await proof.title(), "SHOP-37 proof");
    }));
  test("when the server has stopped, the page says so and what to type", () =>
    on("shop", {}, async (page) => {
      await page.route("**/api/state", (r) => r.fulfill({ status: 500 }));
      await page.waitForFunction(() => /stopped updating\. Type \/factory/.test(document.getElementById("notes").textContent), null, { timeout: 10_000 });
      assert.ok(await page.locator(ticket("shop-37")).count(), "what it last knew is still there");
      await page.unroute("**/api/state");
      await page.waitForFunction(() => !document.getElementById("notes").textContent.includes("stopped"), null, { timeout: 5000 });
      page.removeAllListeners("console"); // the 500s are this test's own
    }).catch((e) => {
      if (!/status of 500/.test(e.message)) throw e;
    }));
});
