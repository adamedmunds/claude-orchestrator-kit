// Shared by the tests that need a real browser: where @playwright/test is,
// and whether its Chromium is installed. This repo doesn't install
// Playwright; it is used when it resolves from the repo, or from the folder
// named by ORCH_KIT_PLAYWRIGHT_DIR (one with node_modules/@playwright/test
// and its Chromium installed, e.g. a scratch folder after
// `npm i -D @playwright/test` and `npx playwright install chromium`).
// Otherwise the tests that need it are skipped, saying why.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { kit } from "./setup-helpers.mjs";

// Where @playwright/test is, and whether its Chromium is installed: { cli } or { skip }.
export function findPlaywright() {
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
    return { cli: path.join(pkgDir, "cli.js"), nodeModules: path.dirname(path.dirname(pkgDir)), entry };
  }
  return {
    skip: "needs @playwright/test, which this repo doesn't install: set ORCH_KIT_PLAYWRIGHT_DIR to a folder that has it (and its Chromium) to run it",
  };
}

// Playwright's chromium launcher, loaded from what findPlaywright found
// ({ entry }); only call it when findPlaywright didn't say skip.
export function chromiumFrom(pw) {
  const playwright = createRequire(pw.entry).resolve("playwright");
  return createRequire(playwright)("playwright-core").chromium;
}
