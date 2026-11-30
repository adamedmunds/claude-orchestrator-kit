// Shared by the tests that drive a real browser themselves (not through the
// Playwright test runner): findPlaywright (in setup-helpers.mjs, re-exported
// here) says where @playwright/test is or why the test is skipped, and
// chromiumFrom loads its Chromium launcher.
import { createRequire } from "node:module";

export { findPlaywright } from "./setup-helpers.mjs";

// Playwright's chromium launcher, loaded from what findPlaywright found
// ({ entry }); only call it when findPlaywright didn't say skip.
export function chromiumFrom(pw) {
  const playwright = createRequire(pw.entry).resolve("playwright");
  return createRequire(playwright)("playwright-core").chromium;
}
