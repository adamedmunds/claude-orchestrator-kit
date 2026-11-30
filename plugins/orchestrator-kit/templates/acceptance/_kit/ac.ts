// The acceptance library's helper (added by the orchestrator kit; the kit
// may update it). Specs import everything from here:
//
//   import { test, expect, ac } from "../_kit/ac";
//
//   test("refund a payment", { tag: "@ABC-123" }, async ({ page }) => {
//     await page.goto("/");
//     await ac(page, "AC 1: the form asks for an amount", async () => {
//       await expect(page.getByLabel("Amount")).toBeVisible();
//     });
//   });
//
// ac(page, label, fn) runs fn as a test.step named `label` (one step per
// checklist item, named in plain words), and while it runs:
//   - shows `label` in a banner along the bottom of the page, so the
//     recording says which item is being checked. The banner ignores the
//     mouse (pointer-events: none), sits outside the page's layout (position:
//     fixed), and lives in a closed shadow root on its own element
//     (<orchestrator-kit-ac-banner>), so the page's own locators and text
//     never see it. It comes back after a navigation, goes when the
//     step passes, and turns red (and stays) when it fails;
//   - records the step's start and end, in ms from the start of the page's
//     video, and whether it passed. A step fails when fn throws or when an
//     expect.soft inside it fails (the test goes on, the step is marked
//     failed with that error).
// After each test, `acceptance-results.json` is written next to its video in
// the test's output folder (acceptance/.results/test-output/<test>/):
//   { title, titlePath, file, tags, status, error?, retry, startedAt,
//     videoStartedAt, video,          // video: relative to this file; null if there's no video file
//     commit, dirty,                  // the repo's HEAD, and whether it had uncommitted changes
//     app: { baseURL, servers: [{ address, port, seen }] },
//     steps: [{ label, startMs, endMs, status: "passed" | "failed" | "interrupted", error? }] }
// `commit` and `dirty` pin the result to the code it checked: the kit's
// evidence build only takes results run at the commit it covers, with
// nothing uncommitted (acceptance/.results/ aside). Both are null outside a
// git repo. They're read once per worker.
// `app` says which app the test checked: the base URL it ran against, and
// the address and port of the server that answered. `seen: "page"` is the
// server of a page response from the base URL's origin (the browser's own
// connection); when the test had none (a test of the API alone), one
// connection to the base URL's host and port is made when the test ends,
// and that server is recorded with `seen: "connection"`. The evidence build
// compares them with the process listening on the app's port.
// Times are from when the page was opened, which is when its video starts
// (to within a few tens of ms).
//
// ACCEPTANCE_BANNER_MS (default 600) holds each banner on screen that long
// before the step's actions, so even a quick step is readable on video.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";

export { expect };

type Step = { label: string; startMs: number; endMs: number | null; status: string; error?: string };
type Server = { address: string; port: number; seen: "page" | "connection" };
type Record = { steps: Step[]; firstPage: Page | null; startedAt: number; servers: Promise<Server | null>[] };
type PageState = { videoStart: number; label: string | null };

const HOLD_MS = Math.max(0, Number(process.env.ACCEPTANCE_BANNER_MS ?? 600) || 0);
// The banner host's own element name, so no div, id or class selector of the
// page's can match it.
const HOST_TAG = "orchestrator-kit-ac-banner";
const RESULTS = "acceptance-results.json";

const records = new WeakMap<TestInfo, Record>();
const pages = new WeakMap<Page, PageState>();

export const test = base.extend<{ acResults: Record }>({
  // Always on: collects the steps and writes the results file when the test
  // ends (torn down last, after the page and its video are closed).
  acResults: [
    async ({}, use, testInfo) => {
      const record: Record = { steps: [], firstPage: null, startedAt: Date.now(), servers: [] };
      records.set(testInfo, record);
      await use(record);
      writeResults(testInfo, record, await appRecord(testInfo, record));
    },
    { auto: true },
  ],
  // The page's video starts when the page is opened, just before this runs.
  // The server of each response from the app's origin is asked for at once,
  // while the page is open.
  page: async ({ page, acResults }, use, testInfo) => {
    watch(page);
    acResults.firstPage ??= page;
    const app = originOf(testInfo.project.use.baseURL);
    page.on("response", (response) => {
      if (app === null || originOf(response.url()) !== app) return;
      acResults.servers.push(
        response
          .serverAddr()
          .then((a): Server | null => (a ? { address: a.ipAddress, port: a.port, seen: "page" } : null))
          .catch(() => null),
      );
    });
    await use(page);
  },
});

// A URL's origin, or null.
function originOf(url: string | undefined): string | null {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

// The app the test checked: its base URL and the servers that answered
// (see `app` above).
async function appRecord(testInfo: TestInfo, record: Record): Promise<{ baseURL: string | null; servers: Server[] }> {
  const baseURL = testInfo.project.use.baseURL ?? null;
  const servers: Server[] = [];
  for (const s of await Promise.all(record.servers))
    if (s && !servers.some((x) => x.address === s.address && x.port === s.port)) servers.push(s);
  if (!servers.length && baseURL) {
    const s = await connectTo(baseURL);
    if (s) servers.push(s);
  }
  return { baseURL, servers };
}

// The server one connection to `url`'s host and port reaches, or null.
function connectTo(url: string): Promise<Server | null> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return resolve(null);
    }
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    const socket = net.connect({ host: u.hostname.replace(/^\[|\]$/g, ""), port });
    const done = (s: Server | null) => {
      socket.destroy();
      resolve(s);
    };
    socket.setTimeout(5000, () => done(null));
    socket.once("connect", () => done({ address: socket.remoteAddress ?? "", port: socket.remotePort ?? port, seen: "connection" }));
    socket.once("error", () => done(null));
  });
}

// Runs `fn` as the step `label`, with the banner shown on `page`.
export async function ac<T>(page: Page, label: string, fn: () => Promise<T> | T): Promise<T> {
  const info = test.info();
  const record = records.get(info);
  if (!record) throw new Error('ac() needs the kit\'s test: import { test, expect, ac } from "../_kit/ac" instead of "@playwright/test".');
  const state = watch(page);
  record.firstPage ??= page;
  return test.step(label, async () => {
    const step: Step = { label, startMs: Date.now() - state.videoStart, endMs: null, status: "running" };
    record.steps.push(step);
    state.label = label;
    await banner(page, label, false);
    if (HOLD_MS) await page.waitForTimeout(HOLD_MS);
    // An expect.soft that fails doesn't throw: it adds to the test's errors.
    const errorsBefore = info.errors.length;
    try {
      const out = await fn();
      const soft = info.errors.slice(errorsBefore);
      if (soft.length) {
        step.status = "failed";
        step.error = soft.map(firstLine).join("; ");
        await banner(page, `FAILED  ${label}`, true);
      } else step.status = "passed";
      return out;
    } catch (e) {
      step.status = "failed";
      step.error = [...info.errors.slice(errorsBefore).map(firstLine), firstLine(e)].join("; ");
      await banner(page, `FAILED  ${label}`, true);
      throw e;
    } finally {
      step.endMs = Date.now() - state.videoStart;
      state.label = null;
      if (step.status === "passed") await banner(page, null, false);
    }
  });
}

// The page's state, set up the first time it's seen: when its video started,
// and the banner to put back after each navigation.
function watch(page: Page): PageState {
  let state = pages.get(page);
  if (!state) {
    const s: PageState = { videoStart: Date.now(), label: null };
    pages.set(page, s);
    page.on("domcontentloaded", () => {
      if (s.label) void banner(page, s.label, false);
    });
    state = s;
  }
  return state;
}

// Shows `text` in the banner (red when `failed`), or removes it when `text`
// is null. Never throws: a page that's closing or navigating just has no
// banner for that moment.
async function banner(page: Page, text: string | null, failed: boolean): Promise<void> {
  try {
    await page.evaluate(
      async ([tag, text, failed]) => {
        for (const old of Array.from(document.getElementsByTagName(tag))) old.remove();
        if (text === null) return;
        const host = document.createElement(tag);
        host.setAttribute("aria-hidden", "true");
        // Styles through the CSSOM, which a page's CSP doesn't block.
        host.style.cssText =
          "all: initial; position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483647; pointer-events: none; display: block;";
        const root = host.attachShadow({ mode: "closed" });
        const bar = document.createElement("div");
        bar.textContent = text;
        bar.style.cssText = [
          "pointer-events: none",
          "box-sizing: border-box",
          "width: 100%",
          "padding: 10px 16px",
          "font: 600 18px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif",
          "color: #fff",
          `background: ${failed ? "rgba(179, 38, 30, 0.92)" : "rgba(20, 20, 28, 0.85)"}`,
          `border-top: 4px solid ${failed ? "#ff8a80" : "#7cb7ff"}`,
          "white-space: nowrap",
          "overflow: hidden",
          "text-overflow: ellipsis",
        ].join(";");
        root.append(bar);
        document.documentElement.append(host);
        // Wait for it to be painted, so the recording has it.
        await new Promise<void>((r) => {
          requestAnimationFrame(() => requestAnimationFrame(() => r()));
          setTimeout(r, 100);
        });
      },
      [HOST_TAG, text, failed] as const,
    );
  } catch {}
}

// The commit the repo's checkout is at, and whether it has uncommitted
// changes (the library's own output aside): { commit: null, dirty: null }
// outside a git repo.
let checkout: { commit: string | null; dirty: boolean | null } | undefined;
function readCheckout(dir: string): { commit: string | null; dirty: boolean | null } {
  if (checkout) return checkout;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const top = git("rev-parse", "--show-toplevel");
    const commit = git("-C", top, "rev-parse", "HEAD");
    const status = git("-C", top, "status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude)acceptance/.results");
    checkout = { commit, dirty: status !== "" };
  } catch {
    checkout = { commit: null, dirty: null };
  }
  return checkout;
}

const firstLine = (e: unknown): string =>
  String((e as { message?: unknown })?.message ?? e)
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .find((l) => l.trim()) ?? "";

function writeResults(testInfo: TestInfo, record: Record, app: { baseURL: string | null; servers: Server[] }): void {
  const file = testInfo.outputPath(RESULTS);
  const dir = path.dirname(file);
  const posix = (p: string) => p.split(path.sep).join("/");
  const videos = testInfo.attachments.filter((a) => a.name === "video" && a.path).map((a) => a.path as string);
  // The first page's video, as the runner saved it; null when there's no
  // such file (no page, or video off).
  const video = [...videos, path.join(dir, "video.webm")].find((v) => fs.existsSync(v)) ?? null;
  const state = record.firstPage ? pages.get(record.firstPage) : undefined;
  const result = {
    title: testInfo.title,
    titlePath: testInfo.titlePath,
    file: posix(path.relative(testInfo.config.rootDir, testInfo.file)),
    tags: testInfo.tags,
    status: testInfo.status,
    ...(testInfo.error ? { error: firstLine(testInfo.error) } : {}),
    retry: testInfo.retry,
    startedAt: new Date(record.startedAt).toISOString(),
    videoStartedAt: state ? new Date(state.videoStart).toISOString() : null,
    video: video ? posix(path.relative(dir, video)) : null,
    ...readCheckout(testInfo.config.rootDir),
    app,
    steps: record.steps.map((s) => ({ ...s, status: s.status === "running" ? "interrupted" : s.status })),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
}
