# Claude Code orchestrator kit

A Claude Code plugin for ticket work. One **orchestrator** session (Fable) takes tickets, makes the decisions and delegates all the code to **Opus** agents, with automatic checks between every step. It can run several tickets at once, each in its own git worktree. Before a PR opens, a verifier proves each item of the ticket's done-checklist against the running app and records the evidence: test runs, recorded acceptance scripts, a proof page. You come in for product calls, the checks only you can do, and merging.

Built for and used daily on [EvoCore](https://evocore.app/).

```
you ──tickets──▶ orchestrator (Fable, never writes code; main checkout, stays on main)
                   │ board + one brief and done-checklist per ticket
                   │
                   ├── ticket A ── .claude/worktrees/abc-1 (feat/abc-1-...)
                   │     ├─▶ implementer (Opus)  builds a slice there ── hook: verify must pass in that worktree
                   │     ├─▶ reviewer   (Opus)  fresh, read-only review ── 🔴/🟡 go back, 1–2 rounds, 3 max
                   │     ├─▶ verifier   (Opus)  proves the done-checklist on the running app
                   │     └─▶ you: owner checks (one at a time) ─▶ PR with its evidence ─▶ you approve the merge
                   ├── ticket B ── .claude/worktrees/abc-2 (same steps, in parallel)
                   └── ticket C ── ...                      (3 at once, or your /agent-limit)
```

## Requirements

- **Claude Code v2.1.295 or later.** The guards are wired with `"onFailure": "block"`, which older versions ignore: there, a guard that fails to load or crashes lets the tool run.
- **git 2.31 or later.** The hooks and the worktree command use `git rev-parse --path-format=absolute`.
- **Node 16.9 or later on PATH**, on every machine with the plugin enabled. The guards fail closed, so without Node every Bash, PowerShell, Edit and Write call is blocked in every repo while the plugin is enabled, not only in kit repos. `/kit-machine-setup`, `/kit-init`, `/kit-migrate` and `orchestrator-kit-reverify` need Node 17 or later (they use `structuredClone`); the kit's own tests need Node 21.
- **gh**, logged in, for the PR gates and `/kit-migrate`.
- **playwright-cli**, optional: `npm install -g @playwright/cli@latest`. The agents use it to look around an app by hand, each ticket in a browser of its own. Without it they rely on the acceptance scripts.
- Repos are npm-based.

## Install, once per device

1. Add the marketplace:

   ```bash
   claude plugin marketplace add adamedmunds/claude-orchestrator-kit
   ```

2. Install the plugin, in Claude Code:

   ```
   /plugin install orchestrator-kit --marketplace adamedmunds/claude-orchestrator-kit
   ```

3. Turn on auto-update: in `/plugin`, open the Marketplaces tab, pick `orchestrator-kit` and enable auto-update. Marketplaces other than Anthropic's start with it off. The plugin has no version number, so each merge to `main` counts as a new one: Claude Code fetches it when it next starts. To get it sooner, run `claude plugin marketplace update orchestrator-kit`, then `claude plugin update orchestrator-kit@orchestrator-kit`, and restart.
4. Run `/kit-machine-setup`. A plugin can't set these, so it writes them into your user settings (`~/.claude/settings.json`), showing the change before it writes: the Fable effort level for the orchestrator session (`claude --agent orchestrator` ignores an agent's `effort:` line), and deny rules so Claude's file tools can't read real `.env` files.

The plugin does nothing in a repo until that repo is set up: every hook checks for `.claude/orchestrator-kit.json` first.

## Set up a repo

Run `/kit-init` in the repo's main checkout. It asks two things, and a third when the repo has no web app or API:

- **Just for me** (the default) or **whole repo**. Just for me keeps the kit config and the project file on your machine (in `.git/info/exclude`) and switches conflicting plugins off in `.claude/settings.local.json`, so teammates are unaffected. Whole repo commits everything.
- **Work or personal.** A work repo publishes each ticket's proof page as a private claude.ai page to share with teammates; a personal one keeps it in the notes folder.
- **No acceptance library?** Asked only when it finds no web app or HTTP API to drive (a command-line tool, a package, a server plugin). On your yes it runs `orchestrator-kit-init` with `--no-acceptance`, which writes `"acceptance": false` and leaves out `acceptance/`, its npm script and Playwright.

It then writes:

- `.claude/orchestrator-kit.json`, the kit config. Its presence switches the plugin on in this repo.
- `.claude/orchestrator-kit/project.md`, the workflow facts the agents need: the tracker, the notes folder, the shared database and migration slot, owner-only checks, release notes, merge style, never-run commands. It fills in what the repo shows and asks you for the rest. The kit never edits `CLAUDE.md` or `CLAUDE.local.md`.
- `.claude/skills/verify-app/`, the repo's verification guide: how to launch, health-check, drive and clean up the app, the ports, the test account's env var names, the test commands, and a file per main feature. `/kit-verify-guide` writes it from the repo and proves it with a real run; `/kit-maintain-guide` re-checks it against the live app later. It is committed in both modes.
- `acceptance/`, the acceptance library: a Playwright config (every test recorded on video, run against `ACCEPTANCE_BASE_URL`) and the `acceptance/_kit/ac.ts` helper, whose `ac(page, 'AC 2: …', async () => { … })` steps show their label as a banner in the recording and write each step's timing to a results file. Only the verifier writes it. Install its tools with `npm i -D @playwright/test` and `npx playwright install chromium`.
- `scripts/verify.mjs` and the `verify`, `verify:full` and `acceptance` npm scripts.

Then `orchestrator-kit-doctor` checks the setup: the config, the project file and guide, that the plugin's hooks and agents are the ones in use, each guard against its own test case, verify, the acceptance library, Playwright and playwright-cli, and machine setup. Commit what the mode says to the base branch and push it: ticket worktrees are made from `origin/<base>`.

### Update a repo's own files

A plugin update never touches what `/kit-init` wrote in a repo: those files are the repo's own. Three of them matter for testing tickets at the same time:

- **`acceptance/_kit/ac.ts`.** Cases run with a copy from before the shared limit (`/test-limit`) don't count towards it, and the doctor warns about one. If yours has no changes of its own, copy the plugin's `templates/acceptance/_kit/ac.ts` over it. If it has, copy these over from there:
  - the limit: the `acPlace` fixture, its type in `base.extend<…>`, and `acResults`' first argument, which names it; `warnOnce`; everything under the heading "The queue", down to `startTimes`; and the imports they use (`execFile`, `randomBytes`, `promisify`).
  - the quicker port lookups: everything from `type Found` to `whoAnswered`, and `appRecord`. `listening`, `WILDCARDS` and `stillHolds` go.

  Commit it to the main branch first, then bring each open ticket's branch up to date: a branch counts only once it has the new copy.
- **`.claude/skills/verify-app/`.** A guide that names the Playwright browser tools or `browser_close` is from before each ticket had its own browser. Run `/kit-maintain-guide`.
- **The ignore lines.** Run `/kit-init` again, in the mode the repo has, and git ignores `.playwright-cli/`, where playwright-cli leaves page snapshots. The line goes in `.gitignore`, to commit, or in just-for-me mode in `.git/info/exclude`.

### A repo with the old per-repo kit

Before the plugin, the kit was copied into each repo by an installer: `.claude/agents/`, `.claude/hooks/` with `guard-config.json`, hook wiring in `.claude/settings.json`, `scripts/worktree.mjs`, and a workflow section in `CLAUDE.md`. In such a repo `/kit-init` hands over to `/kit-migrate`, which:

1. stops while ticket worktrees exist, and records the open PRs as `legacyPrs` so the new PR gates don't block them;
2. lists every local change in the old copy against the kit version it came from, with a recommendation for each: bring into the plugin, keep as repo config, or drop;
3. on your yes to that list and the plan, converts `guard-config.json` to `.claude/orchestrator-kit.json`, removes the old copies and their wiring (keeping `scripts/verify.mjs`, the `.env` deny rules and the notes folder), adds what's new through `/kit-init`, and carries the `CLAUDE.md` workflow facts into the project file and the guide;
4. offers to remove the old `CLAUDE.md` section, showing the exact diff, and removes it only on your yes;
5. runs the doctor and, on your yes to the list of files, commits the migration's files, and only those, as one commit on a branch. The PR is yours to open.

Old and new can run side by side: the plugin stays quiet in a repo without `.claude/orchestrator-kit.json`, so repos can move one at a time. To roll a migration back, `orchestrator-kit-migrate rollback` shows, then on your yes makes, a revert of its commit on a new branch. In just-for-me mode it also deletes the config and the project file, which git never had, and undoes only its own edits to `settings.local.json` and `CLAUDE.local.md`, keeping later changes. It copies every file before changing or deleting it.

## What's in the plugin

| Part | What it does |
| --- | --- |
| `orchestrator` agent | The main session: understand, decide, worktree, brief with a done-checklist, build slice by slice, verify, whole-branch review, owner check, PR, merge on your say-so. Runs up to three tickets at once, or [as many as you set](#parallel-tickets), records each ticket's step on a board and hands out the shared resources one at a time. Start it with `claude --agent orchestrator` in the main checkout. |
| `implementer` agent | Opus. Builds one slice in its ticket's worktree, tests first for bugs and pure logic, commits, and ends its report with `WORKTREE: <path>`. |
| `reviewer` agent | Opus, read-only. Reviews the diff in the ticket's worktree and ranks findings 🔴/🟡/🟢. A 🔴 or 🟡 needs a reproducing command or a concrete trace, or it drops to 🟢. |
| `verifier` agent | Opus. Proves the done-checklist on the ticket's own dev server: Playwright acceptance scripts, real API requests, read-only SQL. Writes only `acceptance/` and the ticket's evidence folder. Marks what it can't drive as an owner check. |
| Orchestrator guard | Blocks the orchestrator's Edit and Write outside the notes folder, its scratchpad and its memory folder. |
| Implementer and verifier guards | While ticket worktrees exist, keep the implementer out of the main checkout, `acceptance/` and the evidence folders, and keep the verifier's file tools inside `acceptance/` and the evidence folders. |
| Command guard | Blocks the repo's never-run commands, pushes to protected branches, commits and merges on them, and squash merges, and makes every `gh pr merge` ask you. Parses the command line, so text that only *mentions* a command passes, and follows `cd`, `pushd`, subshells and `git -C` to the branch a git command really touches. |
| PR gates | Part of the command guard. `gh pr create` for a ticket branch is blocked until the ticket's evidence covers the branch's tip and the whole acceptance library ran there (a repo with `"acceptance": false` has none to run; the rest still holds). A push to a ticket branch with an open PR needs evidence for the commit it pushes. |
| Stop gates | When an implementer stops, verify runs in its worktree, and it is sent back (up to twice) while verify fails. Both agents are sent back if they changed files outside their scope. When one stops without its changes being checked, you see a message and the orchestrator gets an entry in `<notesDir>/runs/scope-warnings.md`. |
| `orchestrator-kit-wt` | `add <ticket> <slug>`, `list`, `remove <ticket>`: one worktree per ticket, with env files copied and packages installed; `remove` refuses while anything would be lost. |
| `orchestrator-kit-status` | `<ticket> --step build --part 2/4`, and so on: records where a ticket is, who has it and what it waits for, in the ticket's `status.json`, and writes `board.md` from every ticket's. On its own it prints the board. The orchestrator runs it at each step. |
| Factory page | A local web page of every ticket in flight, in the repos you switch it on for. Off until you type `/factory on`: see [The factory page](#the-factory-page). |
| Evidence commands | `orchestrator-kit-prove-tests` (do the ticket's new tests fail without its change?), `-changed-cases` (which acceptance changes alter agreed behaviour), `-classify-library` (whose fault is each library failure), `-evidence` (the `evidence.json` format, building and checking it), `-reverify` (check everything again after a new commit; with `--whole-library`, run every saved check too, before a PR), `-proof-page` and `-pr-body`. |
| `orchestrator-kit-log-decision` | Appends a row to a ticket's decision log, with the principle that shaped the decision. |

### Skills

| Skill | What it's for |
| --- | --- |
| `/kit-machine-setup` | Once per device: the orchestrator's effort level and the `.env` deny rules in your user settings. |
| `/kit-init` | Set up a repo for the kit. |
| `/kit-migrate` | Move a repo from the old per-repo kit to the plugin. |
| `/kit-verify-guide`, `/kit-maintain-guide` | Write and prove the repo's verification guide; re-check it against the live app. |
| `/factory` | Open the factory page; `/factory on` and `/factory off` put this repo on it and take it off. |
| `/agent-limit` | How many tickets are worked on at once, each with one agent building it: `/agent-limit 20` sets it for this repo on this computer. |
| `/test-limit` | How many acceptance cases run at once on this computer, across every ticket and repo: `/test-limit 6` sets it, `/test-limit default` goes back to half the computer's threads. |
| `/refine` | Turn a ticket into one that's ready to start, with its done-checklist. |
| `/how`, `/why`, `/teach` | Explain how part of the code works and why it is that way, with citations; explain a body of work plainly. |
| `/blast-radius` | What a change could break beyond its diff, each risk rated on a 1–5 confidence scale. |
| `/technical-writing`, `/unslop` | Plain writing rules for everything the kit writes. |
| `/principles` | An index of 24 engineering principles the agents carry, each also a `principle-*` skill. |

The skills also answer to `/orchestrator-kit:<name>`. Several are adapted from Cursor's pstack plugin (MIT); see [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES).

## The config: .claude/orchestrator-kit.json

Plain JSON: no comments, no trailing commas. A file that isn't valid JSON, or a key below with a value of the wrong type (say `"protectedBranches": null`), makes every guard deny until it's fixed. A missing key keeps its default. Without the file, the plugin does nothing in the repo.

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
| `notesDir` | non-empty string | Where the orchestrator may write: briefs, ledgers, the board, mockups and evidence. |
| `protectedBranches` | list of non-empty strings | No pushes to these, no commits or merges on them. The first is the default base for worktrees. `[]` turns branch protection off. |
| `merge` | object: `blockSquash`, `askOwner` (true/false) | Deny `gh pr merge --squash`; make every other `gh pr merge` ask you. |
| `blockedCommands` | list of `{ "command": string, "args"?: [strings], "reason"?: string }` | Never-run commands, matched on the command actually run, also through npx, npm exec, bunx and pnpm dlx. |
| `verifyCommand` | non-empty string | What the implementer stop gate runs, in the implementer's worktree. |
| `maxVerifyBounces` | whole number, 0 or more | How many times the stop gate sends an implementer back before letting it stop. |
| `worktreesDir` | non-empty string | One worktree per ticket, inside the main checkout; must be gitignored. |
| `maxTickets` | whole number, 1 or more | Tickets in flight at once, for everyone who hasn't set their own number with `/agent-limit`. The orchestrator is told it; nothing enforces it. |
| `worktreeCopy` | list of non-empty strings | Gitignored files copied from the main checkout into a new worktree, never printed. |
| `worktreeSetup` | list of strings or `{ "dir": string, "command": string }` | Run in a new worktree, for example `{ "dir": "apps/web", "command": "npm ci" }`. |
| `ticketPattern` | non-empty string (a regular expression) | Ticket keys, matched lowercased; also the worktree folder name. |
| `branchPrefix` | string | Ticket branches are `<branchPrefix><ticket>-<slug>`. |
| `conflictingPlugins` | list of non-empty strings | Plugins with their own workflow, which `/kit-init` switches off for the repo. Default: `["superpowers@claude-plugins-official"]`. |
| `acceptance` | true/false | `true`: the repo has the acceptance library, so the doctor fails without it or without Playwright. `false`: the repo has none (no web app or API to drive), so a PR doesn't need the library run; everything else the PR gates ask for stays. Left out: not said, so a PR still needs the run and the doctor only warns. `/kit-init` writes `true`, or `false` with `--no-acceptance`; `/kit-migrate` keeps the old config's value, or writes `true`. The main checkout's copy decides, not a ticket branch's. |
| `proofPages` | `"local"` or `"publish"` | Where a ticket's proof page goes. `"local"`, the default, keeps it in the notes folder, and the PR body gives its path. `"publish"` also publishes it as a private claude.ai page to share with teammates, for work repos. `/kit-init` asks which. |
| `legacyPrs` | list of `{ "number": whole number, "branch": string }` | PRs opened before the PR gates. Pushes to their branches aren't checked against evidence. `/kit-migrate` fills it; default `[]`. |

## Parallel tickets

**Starting.** Run one orchestrator session in the main checkout, which stays on `main` (the first protected branch). Hand it tickets as they come; it runs up to `maxTickets` at once (3 by default) and queues the rest. For each ticket it runs `orchestrator-kit-wt add <ticket> <slug>`, which fetches, creates `.claude/worktrees/<ticket>` on `feat/<ticket>-<slug>` from `origin/main` (or `--base <epic>`), copies `worktreeCopy`, runs `worktreeSetup` and unsets the upstream, so a bare `git push` never targets `main`. After the merge it runs `orchestrator-kit-wt remove <ticket>`, which refuses while the worktree has uncommitted changes, commits that aren't on the remote, or gitignored files in its notes folder.

**More at once.** `/agent-limit 20` lets 20 tickets be in flight, each with one agent building it, and `/agent-limit default` goes back to `maxTickets`. It counts straight away, also for a session that is already running. The number is kept in the git settings of your copy of the repo, so there is nothing to commit and nobody else gets it. Building, reviewing and testing speed up with it; the shared things below still go one ticket at a time, so with many tickets they queue there. Each ticket also costs a full copy of the repo with its packages, and its share of your Claude usage. Claude Code itself runs 64 agents per session at most (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` changes that).

**Testing together.** Any number of tickets can be tested at once, whole-library runs included. Each acceptance case opens a browser of its own, and to look around by hand an agent opens one named after its ticket (`playwright-cli -s=abc-123`). So that this doesn't overload the computer, at most half as many cases run at once as it has threads, counting every run, ticket and repo; the others wait their turn, first come, first served. `/test-limit 6` changes the number. Playwright's `workers` is something else: it limits one run, and the shared limit counts all of them, so a run never has more cases going than the lower of the two.

**What's shared.** Everything not in git lives once, in the main checkout: the notes folder (`<notesDir>/runs/board.md` lists every ticket in flight, written by `orchestrator-kit-status`; briefs, ledgers, evidence and mockups are per ticket), the local stack and the database. The orchestrator hands these out **one at a time**:

- **The owner**: one question or one owner check at a time, each prefixed with its ticket key.
- **The default-port slot**: device apps, sign-in redirects, payment return links and similar callbacks usually point at one fixed address, say `localhost:3000`. The ticket that needs those, or is in an owner check, runs its dev server there, one ticket at a time. Every other ticket's server runs on its own port, say 3001–3003, for plain page and API checks. Both are in the verification guide.
- **The migration slot**: with one local database, only one ticket at a time may have an unmerged migration. It holds the slot from its first migration until its PR merges, and its branch is brought up to date first, so its migration is numbered after the newest one on `main`. Repos without a shared database skip this.

Branches are kept current: after any merge, before a ticket takes the migration slot, and before its PR, the orchestrator merges `origin/main` into the ticket branch and re-runs verify.

**Recovery.** If `gh pr merge` fails after `orchestrator-kit-wt remove` (a conflict, say), `orchestrator-kit-wt add <ticket> <slug> --base origin/feat/<ticket>-<slug>` brings the worktree back from the pushed branch.

## The factory page

`/factory on` puts the repo you're in on a local web page, and opens it at `http://localhost:4680`. One page covers every repo that is switched on, with three views of the same tickets: a workshop for a quick look, a board, and a timeline. Orange always means a ticket needs you. Click a ticket to see what it needs, how far it is, what was decided without asking you, and its PR and proof page. The **?** explains the symbols.

- `/factory off` takes the repo off the page, and stops the page when no other repo is on it. `/factory` opens it again.
- Nothing runs until the first `/factory on`. After a restart of the computer, `/factory` starts the page again.
- It answers on this computer only, asks other sites for nothing, and changes nothing. You still answer in Claude Code.
- A ticket shows once the orchestrator has recorded it with `orchestrator-kit-status`, so a session that started before you updated the plugin needs starting again.
- "Gone quiet" means nothing has happened for 15 minutes: nothing in the ticket's session has changed, and none of its acceptance cases has run. Often it waits for you to allow a command.
- The list of repos is in `~/.claude/orchestrator-kit/factory/` (or the same place under `CLAUDE_CONFIG_DIR`). If port 4680 is taken, the command says which port it used.

## Things learned the hard way

- **Effort for the main session**: `claude --agent orchestrator` applies the agent's prompt, tools and model, **not its `effort:` line**. `/kit-machine-setup` sets it with `modelSettings` → `claude-fable-5-2` → `effortLevel: high` in your user settings. Update that key when Fable gets a new version. Subagents do honour their `effort:` line.
- **Agents and hooks load at session start.** A new or updated plugin needs a new session.
- **A project agent with a kit agent's name wins** over the plugin's agent of that name. `kit doctor` fails on one, and `/kit-migrate` removes the old copies.
- **GitHub branch protection** needs a paid plan for private repos. On a free plan the command guard is the only thing protecting `main`, so keep it on.
- **The command guard is for accidents, not adversaries.** It handles quotes, escapes (Bash `\`, PowerShell backtick), comments, redirections, continuations, heredocs and here-strings, `bash -c` and `pwsh -Command`, PowerShell `$x = …`, `env` and `sudo`, and HEAD and `$(…)` refspecs. Deliberately disguised commands can get past it.
- **The guard follows literal paths only.** `cd <dir>`, `pushd`/`popd`, `( … )` subshells, `if cd …; then` and `git -C <dir>` are followed to the branch a git command really touches (Git Bash `/c/...` paths too). A variable (`cd $WT`) or a folder that isn't a checkout is judged by the session's own folder, so agents are told to use literal worktree paths. A push of a computed branch is blocked.
- **PowerShell 5.1 has no `&&`**, so a push and a `gh pr create` in one PowerShell command are always blocked by the PR gates: run them as separate commands.
- **The guards fail closed when they can't tell.** If git gives no answer (not installed, didn't start, a broken `.git/config`: anything but "not a git repository"), the hook input can't be read, or `.claude/orchestrator-kit.json` exists but can't be used, the guards deny and the stop gate sends the implementer back, within its bounce budget.
- **`CLAUDE_PROJECT_DIR` stays at the main checkout** even when an agent works in a worktree. Hooks find the right folder themselves: the stop gate from the `WORKTREE:` line (remembered per agent for follow-up reports), the guards from git (`--git-common-dir`, `worktree list`).
- **The stop gate reads the report wherever it ends up.** It looks for the `WORKTREE:` (or `BLOCKED:`) line in the implementer's final message and in the last report it handed over with the `SubagentHandback` tool (from Claude Code v2.1.271 the report goes there, and the final message is only the closing text after it). Only a handback from the current run counts.
- **One session covers one repo.** The stop gate, the evidence and the PR gate belong to the repo the session started in. An implementer sent to a worktree of another repo may stop, but its work there isn't checked: each time, the stop gate says so in the scope warnings file. The orchestrator splits a ticket that spans repos into one part per repo, and asks you to run the other part in a session started there.
- **ESLint lints nested worktrees.** Worktrees live inside the main checkout, so the main checkout's `npm run lint` also lints every worktree's copy of the code. Ignore `.claude/worktrees/**`; the same goes for any tool that globs the whole repo.
- **Windows "Filename too long"** on `git worktree remove`: `node_modules` paths are too long for git there. `orchestrator-kit-wt remove` deletes `node_modules` with Node first, and falls back to deleting the already checked folder itself and running `git worktree prune`.
- **Why not `claude -w` or agent `isolation: worktree`?** `claude -w` means one whole session per ticket: several orchestrators, each with its own view of the shared resources, and nothing handing them out one at a time. `isolation: worktree` gives each agent spawn a fresh worktree from origin, so the implementer's commits, the reviewer's view and the next slice's implementer would all be in different folders. One long-lived worktree per ticket, made by a command, keeps a ticket's agents on the same branch and lets one orchestrator see everything.
- **One Playwright MCP browser per session.** Subagents share it, so two at once navigate each other's pages. The agents don't use it: `playwright-cli` gives each ticket a browser of its own. Session names must differ between tickets, and `close-all` and `kill-all` stop other tickets' browsers. Every command for a session runs from the folder it was opened in: from another, `close` and `list` can miss the browser and still look fine.
- **Hooks fail closed** (`onFailure: block`, Claude Code v2.1.295+) for the guards: if one crashes, times out or fails to load, the action is blocked. The stop gate has no `onFailure` (it has no effect on SubagentStop hooks); if it crashes the implementer may stop, and the orchestrator re-runs verify itself. When it works, it sends the implementer back with a JSON `{"decision": "block", "reason": ...}` on stdout, not exit 2. Its timeout is 1200s, because several worktrees may run verify at once.
- **`.env` deny rules only cover Claude's file tools**, not `cat .env` in a shell. The agents are told never to print secrets; `orchestrator-kit-wt add` copies env files without printing them.
- **Superpowers** (if installed) injects a "use a skill on any 1% chance" rule that fights the orchestrator, so `/kit-init` switches it off for the repo (`conflictingPlugins`).
- **Review budget**: 1–2 review rounds per ticket, 3 at most, and every reviewer run counts; past 3, the orchestrator stops and tells you. 🟢 findings stay in the ticket's ledger instead of being fixed on the branch. Reviewers always find *something*.
- After the first ticket, run `/usage` to see what each agent costs, and `/fewer-permission-prompts` to cut the prompts you kept approving.

## Working on the kit

```bash
npm test        # needs git on PATH, and Node 21 or later
```

Load the plugin from a checkout with `claude --plugin-dir plugins/orchestrator-kit`. The browser tests run when `@playwright/test` and its Chromium resolve from the repo or from the folder named by `ORCH_KIT_PLAYWRIGHT_DIR`; otherwise they skip and say why.

`plugins/orchestrator-kit/scripts/legacy-kit.json` records every version of the old per-repo kit, built from this repo's history by `node scripts/build-legacy-kit.mjs`, so `/kit-migrate` can tell which version a repo's old copy came from.

## License

MIT; see [`LICENSE`](LICENSE). Material adapted from pstack keeps its own MIT notice in [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES).
