---
name: verify-app
description: This repo's verification guide. How to launch the app locally, check it is healthy, drive it the way a user does (sign-in, test data, ports, data-testids), capture evidence and clean up, plus a file per main feature in features/. The only place the repo's verification facts are kept: local stack start, dev server per port, ports, test account env var names, read-only DB command, single-test command in JSON mode. Use before checking a change against the running app, writing or running an acceptance case, or running one test file.
---

# Verify the app

How to prove a change works by using the real app. It is written for an agent reading it cold, mid-task, with no memory of the app. Every command here was run, and every fact is kept here and nowhere else (the kit's project file holds the workflow facts: tracker, notes folder, migration slot, merge style).

`/kit-verify-guide` writes this guide from the repo and proves it with a real run; `/kit-maintain-guide` re-checks it against the live app and fixes drift. Replace each placeholder line with this repo's answer (or "none"); the examples under them can go.

## Launch

From nothing running to a usable app: shared services first, then one dev server. Usable means a person could use it, not only that a process answers: sign-in working, the data a drive needs there.

**The local database is shared by every ticket in flight.** Read and obey the kit's project file (`.claude/orchestrator-kit/project.md` in the main checkout) if you have it; otherwise ask the repo's kit user. Obey its never-run list, and its "Shared local database" section, which says how migrations are applied and holds the migration-slot rule (that is their one home; this guide doesn't restate them).

- **Verifying a ticket:** follow the migration-slot rule: only the ticket holding the slot applies its migrations, in its own worktree.
- **A run with no ticket** (writing or maintaining this guide): never apply migrations.
- **Always:** never reset, drop or re-seed the shared local database. If launching would need any of that, stop and say why instead of launching.

### Local stack start

<fill in>

How to start the shared services (database, queues, mail catcher) from the main checkout, and how to tell they're ready. Example: `docker compose up -d`, ready when `docker compose ps` shows every service `healthy`. Or: none (the app needs no services).

### Dev server per port

<fill in>

How to start one dev server on a given port in a given checkout or worktree, in the background, and the log line that means it's ready. Example: `npm --prefix <worktree> run dev -- -p <port>`, ready when it prints `Ready in`.

## Health check

<fill in>

One read-only check that answers "is this instance worth driving?": a command or URL and what a healthy answer looks like, including that the port is ours (the dev server we started, not another app). Run it before the first drive, and again after anything surprising. Example: `curl -fsS http://localhost:<port>/api/health` returns `{"ok":true}`.

## Drive

Use the app the way a person does. Find things by role, label or visible text first (`getByRole`, `getByLabel`, `getByText`); use `data-testid` only where there is nothing visible to go by. Check the result on screen, and the side effect too (the row written, the email sent) where there is one. Never drive an instance this run didn't start or health-check.

To look around by hand, use `playwright-cli` with a session name of your own: `cd '<evidence-folder>' && playwright-cli -s=<session> open http://localhost:<port>`. Run every command for it from that folder, `close`, `list` and `screenshot` included: it leaves page snapshots in `.playwright-cli/` where it runs, and from another folder `close` and `list` can miss the browser and still look fine. The name is the ticket's (`abc-123`), or `guide-` and the evidence folder's name for a run without a ticket. Names must differ between tickets, and never use `close-all` or `kill-all`, which stop other tickets' browsers. Type a password with `--raw fill` and `--submit`: without `--raw` it prints what it typed. Don't use the Playwright MCP browser tools: all agents share that one browser.

The same rules hold in the acceptance library (`acceptance/`, run with `npm run acceptance` against the URL in `ACCEPTANCE_BASE_URL`): locators by role, label and visible text, assertions that compare the words on screen (`toHaveText('Refund issued: 12.50')`), not classes, ids or internal state, and `data-testid` only where this guide lists one.

### Default port and other ports

<fill in>

The default port (what only works there, such as sign-in redirects or payment return links: one ticket at a time) and the other ports (one per ticket, for plain page and API checks). Example: 3000 for OAuth redirects and payment return links; 3001-3003 for everything else.

### Sign-in

<fill in>

The test account's env var names (names only: the values are set in the OS, never in a file or a command's output) and how to sign in with them. Example: `APP_TEST_EMAIL` and `APP_TEST_PASSWORD`; sign in at `/login` with the "Email" and "Password" fields, then the "Sign in" button. Or: none (no sign-in).

### Test data

<fill in>

What data a drive needs, how to get it, and how a drive names what it creates so cleanup can find it. Example: `npm run db:seed` loads two made-up customers; anything a drive creates starts with `verify-`.

### Where data-testids exist

<fill in>

Only where the app has nothing visible to go by (table rows, icons, charts). Example: `data-testid="invoice-row-<id>"` on invoice table rows. Or: none.

### Read-only DB command

<fill in>

How to run a read-only query against the local database. Example: `docker exec my_db psql -U postgres -d postgres -c "<query>"`. Or: none (no database).

## Evidence

Capture the action and the resulting state, not only the final screen: what you did, what you saw, and the side effect where there is one. Use the real user path, not internal setters or test-only endpoints. Evidence goes outside the folders cleanup removes, and survives it. Save screenshots straight into the evidence folder: `cd '<evidence-folder>' && playwright-cli -s=<session> screenshot --filename=<path>`, with the full path. Each run without a ticket (a proof run, a maintenance pass) gets a new folder named `<yyyy-mm-dd-hhmm>` (24-hour, local time); if that folder already exists, add `-2`, `-3` and so on, and never write into an existing run's folder.

### Where evidence goes

<fill in>

The folder for screenshots, videos, request and response logs, and query results. Gitignored. Example: a ticket's evidence in `<notesDir>/runs/<ticket>-<slug>/evidence/` in the main checkout; runs without a ticket (this guide's proof run, maintenance passes) in `<notesDir>/verify-app/<yyyy-mm-dd-hhmm>/`.

### Video settings

<fill in>

How recordings are made. Example: Playwright `video: "on"` at 1280x720 (webm) in `acceptance/playwright.config.ts`; screenshots at 390 px wide first, then desktop when the item is about layout.

### Single-test command (JSON report)

<fill in>

How to run one test file, plain and with a JSON report. The kit's tests-fail-before check (`orchestrator-kit-prove-tests`) runs each new or changed test file with the report form: `{file}` stands for the test file and `{report}` for where the JSON report goes, and the check fills both in, quoted itself: the command can have no quote marks or carets in it. Example: vitest, `npx vitest run <file>`; with a report: `npx vitest run {file} --reporter=json --outputFile={report}`. Jest: `npx jest <file>`; with a report: `npx jest {file} --json --outputFile={report}`. Node's own runner (`node --test <file>`) has no JSON reporter: write `--runner node-test` as the report form, and the check uses the kit's.

## Cleanup

Every run ends with these, whatever happened: close the browser (`cd '<evidence-folder>' && playwright-cli -s=<session> close`), and check with `playwright-cli list`, run from that same folder, that it's gone; stop each process this run started; check its port is free; then list the evidence folder to confirm the evidence is still there.

<fill in>

How to stop what a run started and remove the data it made, leaving the evidence. Stop only what this run started, by the process id or the port it owns, never by process name; leave shared services up if they were already running. Then check the port is free and the evidence is still there. Example: stop the dev server by the PID saved at launch (`kill <pid>`, or on Windows `taskkill /PID <pid> /T /F`); delete rows starting with `verify-`; `docker compose down` only if this run started the stack.

## Features

`features/README.md` lists the main features, one file each, with how a user reaches it, how to drive it and what proves it works. Read the feature's file before driving it.
