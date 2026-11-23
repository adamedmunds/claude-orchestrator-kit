<!-- Paste this into the project's CLAUDE.md and fill in every <angle-bracket> value. -->

## Agent workflow

Ticket work runs through an orchestrator session: `claude --agent orchestrator` (Fable). The owner hands it a ticket; it decides, writes a brief with a done-checklist, and delegates everything else to agents in `.claude/agents/`:

- `implementer` (Opus) builds one slice and commits it. A hook runs the verify command when it stops and sends it back (up to twice) while it fails.
- `reviewer` (Opus, read-only) gives a fresh review of the diff against the brief and this file.
- `verifier` (Opus, read-only) checks the done-checklist on the local stack.

The orchestrator never edits code (a hook blocks it outside the notes folder). One implementer runs at a time. Human gates: product/UX calls and mockup approval, owner checks (one at a time), and merging.

### Agent workflow facts

- **Tickets:** <where tickets live, e.g. "Jira project ABC at example.atlassian.net" or "GitHub Issues on this repo">
- **Notes folder:** `docs/agents/` (gitignored): briefs and ledgers in `runs/<ticket>/`, mockups in `mockups/`
- **Verify:** `npm run verify` (fast: tests, types, lint). `npm run verify:full` adds the slow steps and must pass before any PR. One test file: <command, e.g. `npx vitest run path/to/file.test.ts`>
- **Local stack:** <how to start it, e.g. "`docker compose up -d`, then `npm run dev` (http://localhost:3000)">
- **Test account:** env vars `<APP>_TEST_EMAIL` / `<APP>_TEST_PASSWORD` (set in the OS, never in a file)
- **Read-only database command:** <e.g. `docker exec my_db psql -U postgres -d postgres -c "..."`>
- **Owner-only checks:** <what the verifier can't drive, e.g. "the iPhone app via Expo Go">
- **PR release notes must cover:** <e.g. migrations to apply before deploy, whether the app needs a new build>
- **Never run:** <commands, e.g. "`supabase db push` (prod), `supabase db reset`">. Blocked commands and protected branches are enforced in `.claude/hooks/guard-config.json`.
- The orchestrator session's effort comes from `modelSettings` → `claude-fable-5-2` in `.claude/settings.json` (an agent's `effort:` line only applies when it runs as a subagent). Update that key when Fable changes version.
