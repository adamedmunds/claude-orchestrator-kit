# Claude Code orchestrator kit

A drop-in workflow for Claude Code: one **orchestrator** session (Fable) takes tickets, makes the decisions and delegates all the code to **Opus** agents, with automatic checks between every step. It can run several tickets at once, each in its own git worktree. You only come in for product calls, the checks only you can do, and merging.

> **In progress: the kit as a Claude Code plugin.** This repo is becoming a plugin marketplace, with the plugin in [`plugins/orchestrator-kit/`](plugins/orchestrator-kit/) (config in `.claude/orchestrator-kit.json`; its hooks do nothing in a repo without that file). **The plugin requires Node on PATH** (the hooks need Node 16.9 or later; `npm test` needs Node 21 or later): its guards fail closed, so without Node every Bash, PowerShell, Edit and Write call is blocked in every repo while the plugin is enabled, not only in kit repos. It isn't ready for use yet. Until it is, `template/` and `install.mjs`, described below, are the stable install.
>
> Setting up with the plugin: `/kit-machine-setup` once per device (the Fable effort level and `.env` deny rules in `~/.claude/settings.json`, shown before it writes), then `/kit-init` in each repo (just for you, the default, or the whole repo; it never edits CLAUDE.md, and puts the agents' workflow facts in `.claude/orchestrator-kit/project.md`). It also writes the repo's verification guide, `.claude/skills/verify-app/` (how to launch, health-check, drive and clean up the app, the ports, test account env var names and test commands, and a file per main feature), and proves it with a real run (`/kit-verify-guide`); the guide is committed in both modes, and `/kit-maintain-guide` re-checks it against the live app, reporting clean, changed or blocked. `orchestrator-kit-doctor` checks a repo's setup. The skills also answer to `/orchestrator-kit:kit-init` and `/orchestrator-kit:kit-machine-setup`.
>
> **Acceptance library.** `/kit-init` also adds `acceptance/`: a Playwright config (every test recorded on video, run against `ACCEPTANCE_BASE_URL`, output in the gitignored `acceptance/.results/`) and the `acceptance/_kit/ac.ts` helper, whose `ac(page, 'AC 2: …', async () => { … })` steps show their label as a banner in the recording and write each test's step timings to `acceptance-results.json`. Install its tools with `npm i -D @playwright/test` and `npx playwright install chromium`; run it with `npm run acceptance`. Only the verifier writes it. The plugin's `verifier-guard` hook lets the verifier's file tools write only `acceptance/` in a linked worktree (any of them: a file write doesn't say which ticket it's for) and the evidence folders (`<notesDir>/runs/<run>/evidence/`) in the main checkout; the implementer guard keeps the implementer's file tools out of both. Since Bash and PowerShell can write anything, the stop gates also check the result: a SubagentStart hook records each checkout as the agent starts, and the verifier is sent back if anything outside `acceptance/` changed in its ticket worktree (it ends its report with `WORKTREE: <path>`), the implementer if it changed `acceptance/` or its ticket's evidence (the main checkout is judged too). When a gate can't tell (no start record, files that already had uncommitted changes, the bounce budget used up), it lets the agent stop loudly: an entry in `<notesDir>/runs/scope-warnings.md`, which the orchestrator reads after every run, and a message to you. `npm test` runs the helper for real when `@playwright/test` resolves from the repo or from `ORCH_KIT_PLAYWRIGHT_DIR`.
>
> Skills for understanding code and writing about it: `/how`, `/why`, `/teach`, `/blast-radius`, `/technical-writing` and `/unslop`, plus `/principles`, an index of 24 engineering principles that the agents carry (each is also a `principle-*` skill). `orchestrator-kit-log-decision` appends a row to a ticket's decision log. These are adapted from Cursor's pstack plugin (MIT); see [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES).

```
you ──tickets──▶ orchestrator (Fable, never writes code; main checkout, stays on main)
                   │ board + one brief and done-checklist per ticket
                   │
                   ├── ticket A ── .claude/worktrees/abc-1 (feat/abc-1-...)
                   │     ├─▶ implementer (Opus)  builds a slice there ── hook: verify must pass in that worktree
                   │     ├─▶ reviewer   (Opus)  fresh, read-only review ── 🔴/🟡 go back, 1–3 rounds, 5 max
                   │     ├─▶ verifier   (Opus)  checks the done-checklist on the local stack (one at a time)
                   │     └─▶ you: owner checks (one at a time) ─▶ PR ─▶ you approve the merge
                   ├── ticket B ── .claude/worktrees/abc-2 (same steps, in parallel)
                   └── ticket C ── ...                      (up to maxTickets, default 3)
```

## What's in it

| Path | What it does |
| --- | --- |
| `template/.claude/agents/orchestrator.md` | The main session: understand → decide → worktree → brief → build slice by slice → verify → whole-branch review → owner check → PR → merge on your say-so. Runs up to `maxTickets` tickets at once, keeps a board, hands out the shared resources one at a time. |
| `template/.claude/agents/implementer.md` | Opus, `effort: high`, `maxTurns: 200`. Builds one slice in its ticket's worktree, tests first for pure logic, commits, reports, ends with `WORKTREE: <path>`. |
| `template/.claude/agents/reviewer.md` | Opus, `effort: high` (the orchestrator runs the whole-branch review at `xhigh`), can't edit. Reviews the diff in the ticket's worktree; ranks findings 🔴/🟡/🟢. |
| `template/.claude/agents/verifier.md` | Opus, `effort: medium`, can't edit. Playwright for the web, real API requests, read-only SQL, against the ticket's own dev server; marks what it can't drive as `OWNER CHECK`. |
| `template/.claude/hooks/orchestrator-guard.mjs` | Blocks the orchestrator's Edit/Write outside the notes folder, its scratchpad and its memory folder. |
| `template/.claude/hooks/implementer-guard.mjs` | While ticket worktrees exist and the main checkout is on a protected branch, blocks implementer edits to the main checkout (the notes folder is allowed), so work can't land on `main` by accident. |
| `template/.claude/hooks/implementer-stop.mjs` | Runs the verify command when an implementer stops, in the folder on its report's `WORKTREE:` line; sends it back (up to twice) while it fails, or when the line is missing while worktrees exist. |
| `template/.claude/hooks/command-guard.mjs` | Blocks the project's never-run commands, pushes to protected branches, commits/merges on them, and squash merges; makes every `gh pr merge` ask you. Parses the command line properly, so commit messages and PR bodies that *mention* these commands pass, and follows `cd`/`pushd`/subshells/`git -C` to the branch a git command really touches. |
| `template/.claude/hooks/command-rules.mjs` | The command guard's logic (`check()`), kept separate so it can be tested directly. |
| `template/.claude/hooks/config.mjs` | Loads `guard-config.json` over the defaults (a file that isn't valid JSON, or a known key with a value of the wrong type, is an error, not "use the defaults"). |
| `template/.claude/hooks/worktrees.mjs` | Shared git helpers: the main checkout, the worktree list, path comparisons, Git Bash `/c/...` paths. |
| `template/.claude/hooks/guard-config.json` | What the hooks and the worktree script use (see below). |
| `template/.claude/settings.json` | Wires the hooks, sets the orchestrator's effort, denies reading real `.env` files, turns off the superpowers plugin for the project. |
| `template/scripts/verify.mjs` | One command for "is this sound?" (tests, types, lint; `--full` adds build). Edit the steps. |
| `template/scripts/worktree.mjs` | `npm run wt -- add <ticket> <slug> \| list \| remove <ticket>`: one worktree per ticket, with env files copied and packages installed; `remove` refuses while anything would be lost. |
| `template/CLAUDE.workflow.md` | The section to paste into the project's CLAUDE.md, with the project facts the agents need. |
| `install.mjs` | Copies the template into a project and prints the manual steps. |
| `tests/hooks.test.mjs` | Tests for the hooks and the worktree script. `npm test`. |

## Requirements

- **Claude Code v2.1.295 or later.** The guards are wired with `"onFailure": "block"`, which older versions ignore: there, a guard that fails to load or crashes lets the tool run.
- **git 2.31 or later.** The hooks and the worktree script use `git rev-parse --path-format=absolute`.
- **Node** on PATH (the hooks and scripts are plain `.mjs`).

## Install into a project

```bash
git clone <this repo> ~/claude-orchestrator-kit
node ~/claude-orchestrator-kit/install.mjs path/to/project
```

It never overwrites existing files unless you pass `--force`, and never overwrites an existing `.claude/settings.json` (it writes `settings.orchestrator.json` next to it for you to merge). It adds the `verify`, `verify:full` and `wt` npm scripts. Then:

1. **`scripts/verify.mjs`**: set the steps to the project's real tests, types and lint; mark slow ones `full: true`. Run `npm run verify` once to see it pass.
2. **`.claude/hooks/guard-config.json`**: your never-run commands, protected branches, merge rules, notes folder, and the worktree settings (what to copy and install in a new worktree, your ticket key format).
3. **CLAUDE.md**: paste `template/CLAUDE.workflow.md` in and fill in every `<value>` (tickets, local stack, ports, shared database, test account env var names, read-only DB command, owner-only checks, release-note needs).
4. **Test account**: set the env vars in the OS (Windows: *Edit environment variables for your account*; macOS/Linux: your shell profile). Not in a `.env` file: agents can't read those, and shells don't load them. Open a new terminal afterwards.
5. **`.env` files**: add any other real ones to `permissions.deny` in `.claude/settings.json`. A leading `/` means the project root.
6. **`.gitignore`**: track `.claude/agents`, `.claude/hooks`, `.claude/settings.json`; ignore the rest of `.claude/` (which covers `.claude/worktrees/`) and the notes folder (`docs/agents/`). The installer prints the exact lines.
7. **Lint and Docker**: add `.claude/worktrees/**` to the linter's ignores (ESLint flat config: `globalIgnores([".claude/worktrees/**"])`), and `.claude` to `.dockerignore`. The installer reminds you.
8. **New session**: agents and hooks load when a session starts. `claude --agent orchestrator` in the main checkout, then `/rename <name>` so you can `claude --resume <name>` later.

## guard-config.json

Plain JSON: no comments, no trailing commas. A file that isn't valid JSON, or a key below with a value of the wrong type (say `"protectedBranches": null`), makes every guard deny until it's fixed. A missing key keeps its default, and a missing file means all the defaults.

```json
{
  "notesDir": "docs/agents/",
  "protectedBranches": ["main"],
  "merge": { "blockSquash": true, "askOwner": true },
  "blockedCommands": [
    { "command": "supabase", "args": ["db", "push"], "reason": "..." }
  ],
  "verifyCommand": "npm run verify",
  "maxVerifyBounces": 2,
  "worktreesDir": ".claude/worktrees/",
  "maxTickets": 3,
  "worktreeCopy": [".env", ".env.local"],
  "worktreeSetup": ["npm ci"],
  "ticketPattern": "^[a-z][a-z0-9]*-\\d+$",
  "branchPrefix": "feat/",
  "conflictingPlugins": ["superpowers@claude-plugins-official"],
  "acceptance": true,
  "proofPages": "local",
  "legacyPrs": []
}
```

| Key | Type | What it does |
| --- | --- | --- |
| `notesDir` | non-empty string | Where the orchestrator may write (briefs, ledgers, board, mockups). |
| `protectedBranches` | list of non-empty strings | No pushes to these, no commits or merges on them. The first is the default base for worktrees. `[]` turns branch protection off. |
| `merge` | object: `blockSquash`, `askOwner` (true/false) | Deny `gh pr merge --squash`; make every other `gh pr merge` ask you. |
| `blockedCommands` | list of `{ "command": string, "args"?: [strings], "reason"?: string }` | Never-run commands, matched on the command actually run, also via npx / npm exec / bunx / pnpm dlx. |
| `verifyCommand` | non-empty string | What the implementer stop gate runs (in the implementer's worktree). |
| `maxVerifyBounces` | whole number, 0 or more | How many times the stop gate sends an implementer back before letting it stop. |
| `worktreesDir` | non-empty string | One worktree per ticket, inside the main checkout; must be gitignored. |
| `maxTickets` | whole number, 1 or more | Tickets in flight at once (the orchestrator reads it; nothing enforces it). |
| `worktreeCopy` | list of non-empty strings | Gitignored files copied from the main checkout into a new worktree (never printed). |
| `worktreeSetup` | list of strings or `{ "dir": string, "command": string }` | Run in a new worktree, e.g. `{ "dir": "apps/web", "command": "npm ci" }`. |
| `ticketPattern` | non-empty string (a regular expression) | Ticket keys, matched lowercased; also the worktree folder name. |
| `branchPrefix` | string | Ticket branches are `<branchPrefix><ticket>-<slug>`. |
| `conflictingPlugins` | list of non-empty strings | Plugins with their own workflow that repo setup (the plugin's `/kit-init`) switches off for the repo. Default: `["superpowers@claude-plugins-official"]`. The legacy install ignores it. |
| `acceptance` | true/false | `true`: the repo has the acceptance library (`acceptance/`), so the plugin's doctor fails without it or without Playwright. Default `false` (the doctor only warns); the plugin's `/kit-init` writes `true`. The legacy install ignores it. |
| `proofPages` | `"local"` or `"publish"` | Where a ticket's proof page goes. `"local"` (the default): it stays in the notes folder, and the PR body gives its path. `"publish"`: the orchestrator also publishes it as a private claude.ai page to share with teammates, for work repos. The plugin's `/kit-init` asks which. The legacy install ignores it. |
| `legacyPrs` | list of `{ "number": whole number, "branch": string }` | PRs opened before the PR gates. Pushes to their branches aren't checked against evidence. The plugin's `/kit-migrate` fills it; default `[]`. The legacy install ignores it. |

## Parallel tickets

**Starting.** Run one orchestrator session in the main checkout, which stays on `main` (the first protected branch). Hand it tickets as they come; it runs up to `maxTickets` at once and queues the rest. For each ticket it runs `npm run wt -- add <ticket> <slug>`, which fetches, creates `.claude/worktrees/<ticket>` on `feat/<ticket>-<slug>` from `origin/main` (or `--base <epic>`), copies `worktreeCopy`, runs `worktreeSetup` and unsets the upstream (so a bare `git push` never targets `main`). After the merge it runs `npm run wt -- remove <ticket>`, which refuses while the worktree has uncommitted changes, commits that aren't on the remote, or gitignored files in its notes folder.

**What's shared.** Everything not in git lives once, in the main checkout: the notes folder (`<notesDir>/runs/board.md` lists every ticket in flight; briefs, ledgers and mockups are per ticket), the local stack, the database. The orchestrator hands these out **one at a time**:

- **The verifier**: subagents in one session share one Playwright browser.
- **The owner**: one question or one owner check at a time, each prefixed with its ticket key.
- **The default-port slot**: device apps, OAuth/sign-in redirects, payment return links and similar callbacks usually point at one fixed address (say `localhost:3000`). The ticket that needs those (or is in an owner check) runs its dev server there, one ticket at a time. Every other ticket's server runs on its own port (say 3001–3003) for plain page and API checks. Fill both in CLAUDE.md.
- **The migration slot**: with one local database, only one ticket at a time may have an unmerged migration. It holds the slot from its first migration until its PR merges, and its branch is brought up to date first so its migration is numbered after the newest one on `main`. Projects without a shared database skip this.

Branches are kept current: after any merge, before a ticket takes the migration slot, and before its PR, the orchestrator merges `origin/main` into the ticket branch and re-runs verify.

**Recovery.** If `gh pr merge` fails after `wt remove` (a conflict, say), `npm run wt -- add <ticket> <slug> --base origin/feat/<ticket>-<slug>` brings the worktree back from the pushed branch.

## Things learned the hard way

- **Effort for the main session**: `claude --agent orchestrator` applies the agent's prompt, tools and model, **not its `effort:` line**. The kit sets it with `modelSettings` → `claude-fable-5-2` → `effortLevel: high` in `.claude/settings.json`. Update that key when Fable gets a new version. Subagents do honour their `effort:` line.
- **Agents load at session start.** A new or edited agent file needs a new session.
- **GitHub branch protection** needs a paid plan for private repos. On a free plan the command guard is the only thing protecting `main`, so keep it on.
- **The command guard is for accidents, not adversaries.** It handles quotes, escapes (Bash `\`, PowerShell backtick), comments, redirections, continuations, heredocs and here-strings, `bash -c` / `pwsh -Command`, PowerShell `$x = …`, `env`/`sudo`, and HEAD/`$(…)` refspecs. Deliberately disguised commands can get past it.
- **The guard follows literal paths only.** `cd <dir>`, `pushd`/`popd`, `( … )` subshells, `if cd …; then` and `git -C <dir>` are followed to the branch a git command really touches (Git Bash `/c/...` paths too, and Bash keeps `\` inside double quotes so `"C:\Users\..."` works). A variable (`cd $WT`) or a folder that isn't a checkout is judged by the session's own folder, so agents are told to use literal worktree paths.
- **The guards fail closed when they can't tell.** If git gives no answer (not installed, didn't start, a broken `.git/config`: anything but "not a git repository"), the hook input can't be read, or `guard-config.json` exists but can't be used (not valid JSON, or a known key with the wrong type, such as `"protectedBranches": null`), the guards deny and the stop gate sends the implementer back (within its bounce budget). A missing `guard-config.json` still means the defaults.
- **`CLAUDE_PROJECT_DIR` stays at the main checkout** even when an agent works in a worktree. Hooks find the right folder themselves: the stop gate from the `WORKTREE:` line (remembered per agent for follow-up reports), the guards from git (`--git-common-dir`, `worktree list`).
- **The stop gate reads the report wherever it ends up.** It looks for the `WORKTREE:` (or `BLOCKED:`) line in the implementer's final message and in the last report it handed over with the `SubagentHandback` tool (from Claude Code v2.1.271 the report goes there, and the final message is only the closing text after it). Only a handback from the current run counts: a SendMessage resume adds to the same transcript, so anything before the latest coordinator message is ignored. Stop-hook feedback and the handback reminder don't start a new run.
- **ESLint lints nested worktrees.** Worktrees live inside the main checkout, so the main checkout's `npm run lint` also lints every worktree's copy of the code (and fails on their in-progress work). Ignore `.claude/worktrees/**`; the same goes for any tool that globs the whole repo.
- **Windows "Filename too long"** on `git worktree remove`: `node_modules` paths are too long for git there. `wt remove` deletes `node_modules` with Node first, and falls back to deleting the (already checked) folder itself and running `git worktree prune`.
- **Why not `claude -w` or agent `isolation: worktree`?** `claude -w` means one whole session per ticket: several orchestrators, each with its own view of the shared resources, and nothing handing them out one at a time. `isolation: worktree` gives each agent spawn a fresh worktree from origin: the implementer's commits, the reviewer's view and the next slice's implementer would all be in different folders. One long-lived worktree per ticket, created by a script, keeps a ticket's agents on the same branch and lets one orchestrator see everything.
- **One Playwright browser per session.** Subagents share the session's Playwright MCP browser, so two verifiers at once navigate each other's pages. The orchestrator runs one verifier at a time.
- **Hooks fail closed** (`onFailure: block`, Claude Code v2.1.295+) for the guards: if one crashes, times out or fails to load, the action is blocked. On older versions the field is ignored and a failed guard lets the action run. The stop gate has no `onFailure` (it has no effect on SubagentStop hooks); if it crashes the implementer may stop, and the orchestrator re-runs verify itself. When it works, it sends the implementer back with a JSON `{"decision": "block", "reason": ...}` on stdout, not exit 2: Claude Code reads an exit 2 whose stderr says a file is missing as a non-blocking error. The stop gate's timeout is 1200s, because several worktrees may run verify at once; `verify.mjs`'s step limits are generous for the same reason.
- **Hook commands use `"$CLAUDE_PROJECT_DIR/..."`**, which works in Git Bash on Windows and on macOS/Linux.
- **`.env` deny rules only cover Claude's file tools**, not `cat .env` in a shell. The agents are told never to print secrets; `wt add` copies env files without printing them.
- **Superpowers** (if installed) injects a "use a skill on any 1% chance" rule that fights the orchestrator; the kit's settings turn it off for the project.
- **Review budget**: 1–3 review rounds per ticket, 5 at most, and every reviewer run counts (slice and whole-branch alike); past 5, the orchestrator stops and tells you. 🟢 findings stay in the ticket's ledger instead of being fixed on the branch; follow-up tickets are only for things worth doing on their own, and a follow-up's review never spawns another. Reviewers always find *something*.
- After the first ticket, run `/usage` to see what each agent costs, and `/fewer-permission-prompts` to cut the prompts you kept approving.

## Working on the kit

```bash
npm test        # the hooks and the worktree script (needs git on PATH)
```

The live copy this came from is EvoCore's `.claude/` folder; keep fixes flowing both ways.
