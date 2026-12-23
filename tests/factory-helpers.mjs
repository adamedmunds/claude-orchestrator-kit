// Shared by the factory view's tests: kit repos in a temp folder whose
// tickets have a history, as if the orchestrator had recorded it over a day.
// Every name here is made up.
import fs from "node:fs";
import path from "node:path";
import { applyChange, findRun, readStatus } from "../plugins/orchestrator-kit/scripts/status-lib.mjs";
import { git } from "./setup-helpers.mjs";

export const MIN = 60_000;

// A repo at `dir` that is set up for the kit: { main, config, runs }.
export function kitRepoAt(dir, config = {}) {
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, ".gitignore"), "notes/\n.claude/\n");
  fs.writeFileSync(path.join(dir, ".claude", "orchestrator-kit.json"), JSON.stringify({ notesDir: "notes/", ...config }));
  const runs = path.join(dir, "notes", "runs");
  fs.mkdirSync(runs, { recursive: true });
  return { main: dir, runs, config: { notesDir: "notes/", worktreesDir: ".claude/worktrees/", ticketPattern: "^[a-z][a-z0-9]*-\\d+$", ...config } };
}

// Records `changes`, each [minutes ago, change], in the ticket's status file.
// Returns its run folder.
export function record(repo, id, changes, { now = Date.now() } = {}) {
  let found;
  for (const [ago, change] of changes) {
    found = findRun(repo, id, change.title);
    const before = readStatus(found.dir).status ?? null;
    fs.mkdirSync(found.dir, { recursive: true });
    fs.writeFileSync(path.join(found.dir, "status.json"), JSON.stringify(applyChange(before, found.ticket, change, new Date(now - ago * MIN).toISOString())));
  }
  return found.dir;
}

// A brief with `total` checks and `owner` more for the owner, and the
// verifier's draft with the ones it has got to: `passed`, then `failed`.
export function draft(dir, { passed, failed = 0, total, owner = 0 }) {
  const item = (i, kind, status) => ({ id: `AC${i + 1}`, text: `Check ${i + 1}`, kind, status });
  const checklist = [...Array(passed + failed).keys()].map((i) => item(i, "unit", i < passed ? "PASS" : "FAIL"));
  for (let i = 0; i < owner; i++) checklist.push(item(total + i, "owner", "OWNER CHECK"));
  fs.mkdirSync(path.join(dir, "evidence"), { recursive: true });
  fs.writeFileSync(path.join(dir, "evidence", "draft.json"), JSON.stringify({ checklist }));
  const lines = [...Array(total + owner).keys()].map((i) => `- AC${i + 1} (${i < total ? "unit" : "owner"}): check ${i + 1}`);
  fs.writeFileSync(path.join(dir, "brief.md"), `# Brief\n\n## Done checklist\n\n${lines.join("\n")}\n`);
}

// Three repos on a busy afternoon. `session` is one whose files are old, so
// the ticket that has it has gone quiet. Returns the repos.
export function busyDay(dir, { session, now = Date.now() } = {}) {
  const at = { now };
  const [shop, maps, game] = ["shopfront", "mapmaker", "arcade"].map((n) => kitRepoAt(path.join(dir, n)));
  let run = record(shop, "shop-37", [
    [330, { title: "Gift cards in the phone app", step: "plan" }], [310, { step: "build", part: [1, 5] }], [280, { part: [3, 5] }], [245, { step: "test" }], [215, { step: "review" }],
    [180, { by: "builder" }], [160, { by: "reviewer" }], [130, { step: "check", ask: "Try 6 things on your phone", todo: ["The gift card screen looks like the mockup, in dark and in light", "Typing a code adds the card, and shows \"Card added\"", "Share sends a picture of the card in Messages", "A link in Messages opens the app on the card", "The same link still works after logging in", "The screen reader reads the card sensibly"] }],
  ], at);
  record(shop, "shop-37", [[130, { branch: "feat/shop-37-gift-cards-app", port: 3000 }]], at);
  draft(run, { passed: 14, total: 14, owner: 6 });
  fs.writeFileSync(
    path.join(run, "decisions.tsv"),
    [
      "ts\tphase\tdecision\twhy\tprinciple\tevidence\tresult",
      ...[
        ["The card's picture leaves out the balance", "Nobody else should see how much is on it"],
        ["Two small review findings are fixed now, not later", "One could crash the share sheet"],
        ["The card sits inside the pop-up", "Anything outside it would be cut off"],
        ["Opening links is for the store build only", "A test build can't be signed for it"],
        ["The words move to the shared package", "The app and the website must say the same thing"],
        ["\"See your cards\" leaves the basket", "The basket stays saved"],
      ].map(([d, w]) => `2026-01-02T10:00:00Z\tbuild\t${d}\t${w}\tnone\tbrief.md\topen`),
    ].join("\n"),
  );
  fs.writeFileSync(path.join(run, "evidence", "index.html"), "<!doctype html><title>SHOP-37 proof</title><h1>Proof</h1>");
  run = record(shop, "shop-33", [[155, { title: "Notes on an order", step: "plan" }], [115, { step: "build", part: [1, 4], branch: "feat/shop-33-order-notes" }], [47, { by: "reviewer" }], [12, { part: [2, 4] }]], at);
  record(shop, "shop-31", [[295, { title: "Spacing across the app", step: "plan" }], [265, { step: "build", part: [2, 2] }], [160, { step: "test" }], [101, { step: "review" }], [55, { by: "builder" }], [6, { by: "reviewer" }]], at);
  record(shop, "shop-34", [[400, { title: "Order notes on the website", step: "queued", note: "Needs refining" }]], at);
  for (const [n, title, ago] of [[36, "Gift cards on the website", 60], [35, "Warn about an empty basket", 1500], [32, "Rest of the share screen", 1600], [30, "Faster search, part 1", 1700], [29, "Screen reader fixes", 1800]])
    record(shop, `shop-${n}`, [[ago, { title, step: "merged", pr: 200 + n }]], at);

  run = record(maps, "map-41", [[65, { title: "Blend terrain", step: "agree" }], [25, { ask: "Should blending change tiles you placed by hand?", detail: "The other choice is that it only changes generated tiles. That's the suggested one, because hand-placed tiles can't be got back." }]], at);
  record(maps, "map-40", [[80, { title: "Import drawings", step: "plan", session }], [55, { step: "build", part: [1, 3], branch: "feat/map-40-import" }]], at);
  run = record(maps, "map-42", [[185, { title: "Select several at once", step: "plan" }], [155, { step: "build" }], [55, { by: "reviewer" }], [9, { step: "test" }]], at);
  draft(run, { passed: 2, total: 5 });
  record(maps, "map-43", [[90, { title: "Merge pieces", step: "queued", note: "Needs a mockup" }]], at);
  record(maps, "map-45", [[80, { title: "Export to the test server", step: "queued" }]], at);

  record(game, "bot-1", [[255, { title: "Automated playthrough", step: "build", part: [2, 2] }], [165, { step: "test" }], [110, { step: "review" }], [67, { by: "builder" }], [40, { by: "reviewer" }], [8, { step: "pr", pr: 7, ask: "Can pull request #7 be merged?", detail: "Everything passed. The proof page has a recording of each check." }]], at);
  record(game, "bot-2", [[35, { title: "Save slots", step: "plan" }], [20, { blocked: "BOT-1" }]], at);
  return { shop, maps, game };
}
