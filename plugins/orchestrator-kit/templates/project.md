# Orchestrator kit: project facts

The workflow facts the orchestrator kit's agents need for this repo. Only the kit's agents read this file; architecture and code conventions stay in CLAUDE.md, which the kit never edits. Replace each placeholder line with this repo's answer (or "none"); the examples under them can go. Keep each fact in one place.

## Tracker

<fill in>

Where tickets live and how the orchestrator reads them. Example: Jira project ABC at example.atlassian.net, read through the Atlassian MCP server.

## Notes folder

<fill in>

The `notesDir` from `.claude/orchestrator-kit.json`, in the main checkout and gitignored: briefs and ledgers in `runs/<ticket>-<slug>/`, the board in `runs/board.md`, mockups in `mockups/`. Example: `docs/agents/`.

## Shared local database

<fill in>

The local database every ticket shares, how migrations are applied, and the migration slot rule: only the ticket holding the slot applies migrations, from its worktree. Example: one local Postgres; `npm run db:migrate`, run in the worktree, only while the ticket holds the migration slot. Or: none.

## Owner-only checks

<fill in>

What the verifier can't drive, so the owner checks it by hand. Example: the phone app on a real device.

## PR release notes must cover

<fill in>

Example: migrations to apply before deploy, and whether the app needs a new build.

## Merge style

<fill in>

Example: `gh pr merge <n> --merge --delete-branch`, never `--squash`.

## Never run

<fill in>

Commands no agent may run; the enforced ones are `blockedCommands` in `.claude/orchestrator-kit.json`. Example: `supabase db push` (production), `supabase db reset` (wipes local data).

## Verification facts (moving to the verification guide)

These move to the repo's verification guide when the kit adds it; until then they live here.

### Local stack start

<fill in>

How to start the shared services, from the main checkout. Example: `docker compose up -d`.

### Dev server per port

<fill in>

How to start one ticket's dev server in its worktree on a given port. Example: `npm --prefix <worktree> run dev -- -p <port>`.

### Default port and other ports

<fill in>

The default port (what only works there; one ticket at a time) and the other ports (one per ticket, for plain page and API checks). Example: 3000 for OAuth redirects and payment return links; 3001-3003 for everything else.

### Test account env var names

<fill in>

The names only: the values are set in the OS, never in a file. Example: `APP_TEST_EMAIL` and `APP_TEST_PASSWORD`.

### Read-only DB command

<fill in>

Example: `docker exec my_db psql -U postgres -d postgres -c "<query>"`.

### Single-test command

<fill in>

How to run one test file. Example: `npx vitest run path/to/file.test.ts`.
