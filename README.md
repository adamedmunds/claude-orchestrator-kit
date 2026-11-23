# Claude Code orchestrator kit

A drop-in workflow for Claude Code: one **orchestrator** session (Fable) takes a ticket, makes the decisions and delegates all the code to **Opus** agents, with automatic checks between every step. You only come in for product calls, the checks only you can do, and merging.

```
you ──ticket──▶ orchestrator (Fable, never writes code)
                  │ brief + done-checklist
                  ├─▶ implementer (Opus)  builds a slice ── hook: verify must pass to hand back
                  ├─▶ reviewer   (Opus)  fresh, read-only review ── 🔴/🟡 go back, max 2 rounds
                  ├─▶ verifier   (Opus)  checks the done-checklist on the local stack
                  └─▶ you: owner checks (one at a time) ─▶ PR ─▶ you approve the merge
```

## What's in it

| Path | What it does |
| --- | --- |
| `template/.claude/agents/orchestrator.md` | The main session: understand → decide → brief → branch → build slice by slice → verify → whole-branch review → owner check → PR → merge on your say-so. |
| `template/.claude/agents/implementer.md` | Opus, `effort: high`, `maxTurns: 200`. Builds one slice, tests first for pure logic, commits, reports. |
| `template/.claude/agents/reviewer.md` | Opus, `effort: high` (the orchestrator runs the whole-branch review at `xhigh`), can't edit. Ranks findings 🔴/🟡/🟢. |
| `template/.claude/agents/verifier.md` | Opus, `effort: medium`, can't edit. Playwright for the web, real API requests, read-only SQL; marks what it can't drive as `OWNER CHECK`. |
| `template/.claude/hooks/orchestrator-guard.mjs` | Blocks the orchestrator's Edit/Write outside the notes folder, its scratchpad and its memory folder. |
| `template/.claude/hooks/implementer-stop.mjs` | Runs the verify command when an implementer stops; sends it back (up to twice) while it fails. |
| `template/.claude/hooks/command-guard.mjs` | Blocks the project's never-run commands and pushes to protected branches, blocks squash merges, makes every `gh pr merge` ask you. Parses the command line properly, so commit messages and PR bodies that *mention* these commands pass. |
| `template/.claude/hooks/guard-config.json` | What the hooks enforce (see below). |
| `template/.claude/settings.json` | Wires the hooks, sets the orchestrator's effort, denies reading real `.env` files, turns off the superpowers plugin for the project. |
| `template/scripts/verify.mjs` | One command for "is this sound?" (tests, types, lint; `--full` adds build). Edit the steps. |
| `template/CLAUDE.workflow.md` | The section to paste into the project's CLAUDE.md, with the project facts the agents need. |
| `install.mjs` | Copies the template into a project and prints the manual steps. |
| `tests/hooks.test.mjs` | 96 tests for the three hooks. `npm test`. |

## Install into a project

```bash
git clone <this repo> ~/claude-orchestrator-kit
node ~/claude-orchestrator-kit/install.mjs path/to/project
```

It never overwrites existing files unless you pass `--force`, and never overwrites an existing `.claude/settings.json` (it writes `settings.orchestrator.json` next to it for you to merge). Then:

1. **`scripts/verify.mjs`**: set the steps to the project's real tests, types and lint; mark slow ones `full: true`. Run `npm run verify` once to see it pass.
2. **`.claude/hooks/guard-config.json`**: your never-run commands, protected branches, merge rules, notes folder.
3. **CLAUDE.md**: paste `template/CLAUDE.workflow.md` in and fill in every `<value>` (tickets, local stack, test account env var names, read-only DB command, owner-only checks, release-note needs).
4. **Test account**: set the env vars in the OS (Windows: *Edit environment variables for your account*; macOS/Linux: your shell profile). Not in a `.env` file: agents can't read those, and shells don't load them. Open a new terminal afterwards.
5. **`.env` files**: add any other real ones to `permissions.deny` in `.claude/settings.json`. A leading `/` means the project root.
6. **`.gitignore`**: track `.claude/agents`, `.claude/hooks`, `.claude/settings.json`; ignore the rest of `.claude/` and the notes folder (`docs/agents/`). The installer prints the exact lines.
7. **New session**: agents and hooks load when a session starts. `claude --agent orchestrator`, then `/rename <ticket>` so you can `claude --resume <ticket>` later.

## guard-config.json

```jsonc
{
  "notesDir": "docs/agents/",            // where the orchestrator may write (briefs, ledgers, mockups)
  "protectedBranches": ["main"],          // no pushes to these, however they're spelled
  "merge": { "blockSquash": true, "askOwner": true },
  "blockedCommands": [                    // matched on the command actually run, also via npx / npm exec / bunx / pnpm dlx
    { "command": "supabase", "args": ["db", "push"], "reason": "..." }
  ],
  "verifyCommand": "npm run verify",      // what the implementer stop gate runs
  "maxVerifyBounces": 2
}
```

## Things learned the hard way

- **Effort for the main session**: `claude --agent orchestrator` applies the agent's prompt, tools and model, **not its `effort:` line**. The kit sets it with `modelSettings` → `claude-fable-5-2` → `effortLevel: high` in `.claude/settings.json`. Update that key when Fable gets a new version. Subagents do honour their `effort:` line.
- **Agents load at session start.** A new or edited agent file needs a new session.
- **GitHub branch protection** needs a paid plan for private repos. On a free plan the command guard is the only thing protecting `main`, so keep it on.
- **The command guard is for accidents, not adversaries.** It handles quotes, escapes (Bash `\`, PowerShell backtick), comments, redirections, continuations, heredocs and here-strings, `bash -c` / `pwsh -Command`, PowerShell `$x = …`, `env`/`sudo`, and HEAD/`$(…)` refspecs. Deliberately disguised commands can get past it.
- **Hooks fail closed** (`onFailure: block`) for the two guards: if one crashes or times out, the action is blocked. The stop gate doesn't, since the orchestrator re-runs verify itself.
- **Hook commands use `"$CLAUDE_PROJECT_DIR/..."`**, which works in Git Bash on Windows and on macOS/Linux.
- **`.env` deny rules only cover Claude's file tools**, not `cat .env` in a shell. The agents are told never to print secrets.
- **Superpowers** (if installed) injects a "use a skill on any 1% chance" rule that fights the orchestrator; the kit's settings turn it off for the project.
- **Review loops**: two fix rounds, then the orchestrator decides. Reviewers always find *something*.
- After the first ticket, run `/usage` to see what each agent costs, and `/fewer-permission-prompts` to cut the prompts you kept approving.

## Working on the kit

```bash
npm test        # 96 hook tests (needs git on PATH)
```

The live copy this came from is EvoCore's `.claude/` folder; keep fixes flowing both ways.
