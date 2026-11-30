// The acceptance library's Playwright config (added by the orchestrator kit).
//
//   ACCEPTANCE_BASE_URL=http://localhost:3000 npm run acceptance
//   ACCEPTANCE_BASE_URL=... npm run acceptance -- --grep @ABC-123
//   ACCEPTANCE_BASE_URL=... npm run acceptance -- acceptance/refunds
//
// Every test is recorded on video. Output (videos, screenshots, traces, and
// each test's acceptance-results.json from _kit/ac.ts) goes under
// acceptance/.results/, which acceptance/.gitignore keeps out of git; it's
// emptied at the start of each run. Specs live in acceptance/<feature>/<name>.spec.ts (or .spec.mjs).
// Playwright reads TypeScript itself: the repo needs no tsconfig or build.
// Relative paths here are from this folder.
import { defineConfig, devices } from "@playwright/test";

// The app under test. No default: each ticket's dev server has its own port,
// and checking the wrong app would be worse than not running at all.
const baseURL = process.env.ACCEPTANCE_BASE_URL;
if (!baseURL)
  throw new Error(
    "Set ACCEPTANCE_BASE_URL to the app under test (for example http://localhost:3000) before running the acceptance library.",
  );

const viewport = { width: 1280, height: 720 };

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.{ts,mts,mjs,js}",
  testIgnore: ["**/_kit/**", "**/.results/**"],
  outputDir: "./.results/test-output",
  reporter: [["list"], ["json", { outputFile: "./.results/report.json" }]],
  forbidOnly: true, // a stray .only would quietly skip the rest of the library
  retries: 0, // flaky checks are found and tagged by the kit, not hidden by retries
  use: {
    baseURL,
    video: { mode: "on", size: viewport },
    screenshot: "on",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport } }],
});
