<!-- Paste this into the project's CLAUDE.md and fill in every <angle-bracket> value. -->

## Agent workflow

Ticket work runs through one orchestrator session: `claude --agent orchestrator` (Fable), started in the main checkout. The owner hands it tickets; for each it decides, writes a brief with a done-checklist, and delegates everything else to agents in `.claude/agents/`:

- `implementer` (Opus) builds one slice in the ticket's worktree and commits it. It ends its report with `WORKTREE: <path>`; a hook runs the verify command in that folder when it stops and sends it back (up to twice) while it fails.
- `reviewer` (Opus, read-only) gives a fresh review of the diff against the brief and this file.
- `verifier` (Opus, read-only) checks the done-checklist on the local stack.

The orchestrator never edits code (a hook blocks it outside the notes folder). Human gates: product/UX calls and mockup approval, owner checks (one at a time), and merging.

Up to `maxTickets` tickets (`.claude/hooks/guard-config.json`, default 3) run at once, each in its own git worktree. The main checkout stays on <main branch> and holds the notes, the shared local stack and the orchestrator:

- `npm run wt -- add <ticket> <slug>` creates `.claude/worktrees/<ticket>` on `feat/<ticket>-<slug>` (`worktreesDir`, `branchPrefix`) from `origin/<main branch>`, copies the gitignored files in `worktreeCopy` and runs `worktreeSetup`. `npm run wt -- list` shows every worktree; `npm run wt -- remove <ticket>` removes one once its work is pushed.
- Each ticket has one implementer at a time, and its own dev server port. Device tests and redirect checks use the default port, one ticket at a time.
- One at a time across all tickets: the verifier (one shared Playwright browser), an unmerged database migration (one local database), the default port and the owner.
- Ticket branches are brought up to date with `origin/<main branch>` after each merge, before taking the migration slot, and before the PR.
- While worktrees exist, a hook stops implementers from editing the main checkout outside the notes folder. Commits on a protected branch are blocked for everyone.

### Agent workflow facts

- **Tickets:** <where tickets live and how the orchestrator reads them, e.g. "Jira project ABC at example.atlassian.net, via the Atlassian MCP server" or "GitHub Issues on this repo, via `gh issue`">
- **Notes folder:** `docs/agents/` in the main checkout (gitignored): briefs and ledgers in `runs/<ticket>-<slug>/`, the board of tickets in flight in `runs/board.md`, mockups in `mockups/`
- **Verify:** `npm run verify` (fast: tests, types, lint). `npm run verify:full` adds the slow steps and must pass before any PR. One test file: <command, e.g. `npx vitest run path/to/file.test.ts`>
- **Local stack:** <how to start the shared services, from the main checkout, e.g. "`docker compose up -d`">
- **Dev server:** <how to start one in a worktree on a given port, e.g. "`npm --prefix <worktree> run dev -- -p <port>`">
- **Default port:** <e.g. 3000>: <what only works there, e.g. "the phone app, OAuth and password-reset redirects, payment return links">. One ticket at a time.
- **Other ports:** <e.g. 3001–3003>, one per ticket, for plain page and API checks.
- **Shared local database:** <e.g. "one local Postgres; apply migrations with `npm run db:migrate`, run in the worktree, only while the ticket holds the migration slot" or "none">
- **Test account:** env vars `<APP>_TEST_EMAIL` / `<APP>_TEST_PASSWORD` (set in the OS, never in a file)
- **Read-only database command:** <e.g. `docker exec my_db psql -U postgres -d postgres -c "..."`>
- **Owner-only checks:** <what the verifier can't drive, e.g. "the phone app on a real device">
- **PR release notes must cover:** <e.g. migrations to apply before deploy, whether the app needs a new build>
- **Merge style:** <e.g. "`gh pr merge <n> --merge --delete-branch`, never `--squash`">
- **Never run:** <commands, e.g. "`supabase db push` (prod), `supabase db reset`">. Blocked commands and protected branches are enforced in `.claude/hooks/guard-config.json`; the command guard also blocks commits on a protected branch, following literal `cd <dir>`, `pushd`/`popd`, subshells and `git -C <dir>` to the branch actually touched (an unknown folder is judged by the session's folder).
- The orchestrator session's effort comes from `modelSettings` → `claude-fable-5-2` in `.claude/settings.json` (an agent's `effort:` line only applies when it runs as a subagent). Update that key when Fable changes version.
