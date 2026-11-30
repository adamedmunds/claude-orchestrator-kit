---
name: kit-init
description: Sets up the current git repo for the orchestrator kit. Asks whether it's just for this developer or the whole repo, writes the kit config, the kit's project file, the verification guide template, scripts/verify.mjs and the npm scripts, switches off conflicting plugins, fills in the project file from the repo, writes and proves the verification guide, then runs the kit doctor. Never edits CLAUDE.md. Use when the user asks to set up, initialise or install the orchestrator kit in a repo.
---

# Orchestrator kit: repo setup

Set up the repo the session is in for the orchestrator kit. The kit's commands are on the PATH: `orchestrator-kit-init` and `orchestrator-kit-doctor` (the same as `node <plugin folder>/scripts/kit-init.mjs` and `.../doctor.mjs`). Run the kit's commands from the Bash tool, with each argument in single quotes, never from PowerShell: there they go through a `.cmd` file, and cmd runs any `&` or `|` in an argument as a separate command.

**Never edit `CLAUDE.md` or `CLAUDE.local.md`**, anywhere in the repo, not even to add a line pointing at the kit. They shape every Claude session in the repo, not just the kit's. Read them; never write them. The kit's workflow facts go in its own project file instead.

## Steps

1. **Ask the mode**, in one question:
   - **Just for me** (recommended for a shared repo, and the default): the kit config and the project file stay on this machine (in `.git/info/exclude`), and conflicting plugins are switched off in `.claude/settings.local.json`. Teammates are unaffected. `scripts/verify.mjs`, the npm scripts and the verification guide (`.claude/skills/verify-app/`) are still meant to be committed.
   - **Whole repo**: everything is committed and conflicting plugins are switched off in `.claude/settings.json`, for a team that has adopted the kit.

   If the user already said which, don't ask again.

   In the same message, ask: "Is this a work repo (proof pages are published as private claude.ai pages to share with teammates) or a personal one (proof pages stay in the notes folder)?" A personal repo is `--proof-pages local` (the default); a work repo is `--proof-pages publish`. It is written to `.claude/orchestrator-kit.json` as `proofPages`.

2. **Run the script** from the repo's main checkout: `orchestrator-kit-init --mode just-me` or `orchestrator-kit-init --mode whole-repo`, with `--proof-pages local` or `--proof-pages publish`. An existing config is kept as it is; if it says otherwise, the script's "Left for you" list says which line to change. Show the user what it wrote, skipped and left for them, and every `WARNING:` line as it is. If it refused because the repo has the old per-repo kit (agents and hooks copied into `.claude/` by the old installer), hand over to `/kit-migrate`: load it with the Skill tool as `orchestrator-kit:kit-migrate` and follow it, with the mode and proof-pages answers already given. If it refused for anything else (not a git repo, a linked worktree, a file it can't read, a symlink), tell the user why and stop.
   - `--force` only replaces a kit config that can't be used, keeping the old one as a `.bak`; files that work are never replaced. Suggest it only after the user has tried fixing the config by hand, and say what it replaces.
   - If it warns that no fast check was found, `scripts/verify.mjs` has example steps: fix them in step 3 before anything else, since verify fails until then.

3. **Fill in the project file**, `.claude/orchestrator-kit/project.md`, by reading only: CLAUDE.md (and any CLAUDE.md in subfolders), `package.json` and its scripts, `scripts/`, docker-compose files, `.env.example`-style files (never real `.env` files), migration folders, CI config and the README. Replace each `<fill in>` line under a heading with this repo's answer, and drop the example line under it once answered. Keep each fact in one place: what's in `.claude/orchestrator-kit.json` (the notes folder's `notesDir`, never-run commands in `blockedCommands`) is named there, not restated differently. Write only what the repo shows; don't guess.
   - If `scripts/verify.mjs` was written with example steps (the script says so), set its steps to the repo's real test, type and lint commands (slow ones `full: true`).
   - If the project file names never-run commands that `blockedCommands` in `.claude/orchestrator-kit.json` doesn't block yet, add them there too (the example config blocks `supabase db push` and `supabase db reset`; remove those if the repo doesn't use Supabase).

4. **Ask the owner once** for everything the repo didn't show, as one batched question with your best guess for each (for example: the tracker, owner-only checks, release-note needs, merge style). Fill in their answers. Anything they leave open stays `<fill in>` and the doctor will warn about it.

5. **Write and prove the verification guide**, once the project file is filled in: follow the `kit-verify-guide` skill (load it with the Skill tool as `orchestrator-kit:kit-verify-guide`). The script copied its template to `.claude/skills/verify-app/` (an existing guide is kept); the skill fills it in from the repo, including the verification facts the project file no longer holds (ports, dev server and stack commands, test account env var names, read-only DB command, single-test command in JSON mode), and proves it with a real run. Report its proof run as it is, from its last line: `PROOF RUN: PASSED`, `PROOF RUN: FAILED (...)` or `PROOF RUN: NOT RUN (...)` (it never started: the guide was already filled in, the app doesn't start, a write was refused, or launching would touch the shared database). A guide whose proof run failed or never ran is a draft, so say so.

6. **The acceptance library.** The script added `acceptance/` (Playwright config, the `_kit/ac.ts` helper and a `.gitignore` for its output) and the `acceptance` npm script, and printed the install step: `npm i -D @playwright/test`, then `npx playwright install chromium`. Offer to run them; run them only on the user's yes (they change `package.json` and the lock file, and download a browser). Until they're done the doctor's Playwright check fails.

7. **Run the doctor**: `orchestrator-kit-doctor`. Report its PASS / WARN / FAIL lines as they are, then the manual steps left for the owner from step 2 (test account env vars in the OS, the linter ignore for `.claude/worktrees/**`, `.dockerignore`). If machine setup is missing, suggest `/kit-machine-setup`.

   Say what must be committed for the chosen mode: in both modes `scripts/verify.mjs`, the `package.json` changes (the npm scripts and `@playwright/test`), the verification guide (`.claude/skills/verify-app/`) and `acceptance/`, to the base branch and pushed, because ticket worktrees are made from `origin/<base>` and have no verify until then (the doctor's "Verify on base branch", "Verification guide on base branch" and "Acceptance library on base branch" checks fail until it's done). In whole-repo mode, also the config, the project file, `.gitignore` and `.claude/settings.json`, with `git add -f` for any the script says `.gitignore` hides. Don't commit unless the user asks.
