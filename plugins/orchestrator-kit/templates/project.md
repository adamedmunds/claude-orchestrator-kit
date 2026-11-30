# Orchestrator kit: project facts

The workflow facts the orchestrator kit's agents need for this repo. Only the kit's agents read this file; architecture and code conventions stay in CLAUDE.md, which the kit never edits. The verification facts (how to start the local stack and a dev server, the ports, the test account env var names, the read-only database command, the single-test command) are in the repo's verification guide, `.claude/skills/verify-app/SKILL.md`, not here. Replace each placeholder line with this repo's answer (or "none"); the examples under them can go. Keep each fact in one place.

## Tracker

<fill in>

Where tickets live, and the tool or command that reads a ticket, comments on one and creates one. The orchestrator reads tickets, and `/refine` also comments and creates. Example: Jira project ABC at example.atlassian.net, through the Atlassian MCP server: `getJiraIssue` to read, `addCommentToJiraIssue` to comment, `createJiraIssue` to create. Or: none.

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

