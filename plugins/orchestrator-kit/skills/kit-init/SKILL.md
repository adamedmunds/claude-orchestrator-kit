---
name: kit-init
description: Sets up the current git repo for the orchestrator kit. Asks whether it's just for this developer or the whole repo, writes the kit config, the kit's project file, scripts/verify.mjs and the npm scripts, switches off conflicting plugins, fills in the project file from the repo, then runs the kit doctor. Never edits CLAUDE.md. Use when the user asks to set up, initialise or install the orchestrator kit in a repo.
---

# Orchestrator kit: repo setup

Set up the repo the session is in for the orchestrator kit. The kit's commands are on the PATH in Bash and PowerShell: `orchestrator-kit-init` and `orchestrator-kit-doctor` (the same as `node <plugin folder>/scripts/kit-init.mjs` and `.../doctor.mjs`).

**Never edit `CLAUDE.md` or `CLAUDE.local.md`**, anywhere in the repo, not even to add a line pointing at the kit. They shape every Claude session in the repo, not just the kit's. Read them; never write them. The kit's workflow facts go in its own project file instead.

## Steps

1. **Ask the mode**, in one question:
   - **Just for me** (recommended for a shared repo, and the default): the kit config and the project file stay on this machine (in `.git/info/exclude`), and conflicting plugins are switched off in `.claude/settings.local.json`. Teammates are unaffected. `scripts/verify.mjs` and the npm scripts are still meant to be committed.
   - **Whole repo**: everything is committed and conflicting plugins are switched off in `.claude/settings.json`, for a team that has adopted the kit.

   If the user already said which, don't ask again.

2. **Run the script** from the repo's main checkout: `orchestrator-kit-init --mode just-me` or `orchestrator-kit-init --mode whole-repo`. Don't pass `--force` unless the user asked to replace files the kit wrote before. Show the user what it wrote, skipped and left for them. If it refused (not a git repo, a linked worktree, a file it can't read), tell the user why and stop.

3. **Fill in the project file**, `.claude/orchestrator-kit/project.md`, by reading only: CLAUDE.md (and any CLAUDE.md in subfolders), `package.json` and its scripts, `scripts/`, docker-compose files, `.env.example`-style files (never real `.env` files), migration folders, CI config and the README. Replace each `<fill in>` line under a heading with this repo's answer, and drop the example line under it once answered. Keep each fact in one place: what's in `.claude/orchestrator-kit.json` (the notes folder's `notesDir`, never-run commands in `blockedCommands`) is named there, not restated differently. Write only what the repo shows; don't guess.
   - If `scripts/verify.mjs` was written with example steps (the script says so), set its steps to the repo's real test, type and lint commands (slow ones `full: true`).
   - If the project file names never-run commands that `blockedCommands` in `.claude/orchestrator-kit.json` doesn't block yet, add them there too (the example config blocks `supabase db push` and `supabase db reset`; remove those if the repo doesn't use Supabase).

4. **Ask the owner once** for everything the repo didn't show, as one batched question with your best guess for each (for example: the tracker, owner-only checks, release-note needs, merge style, the test account env var names). Fill in their answers. Anything they leave open stays `<fill in>` and the doctor will warn about it.

5. **Run the doctor**: `orchestrator-kit-doctor`. Report its PASS / WARN / FAIL lines as they are, then the manual steps left for the owner from step 2 (test account env vars in the OS, the linter ignore for `.claude/worktrees/**`, `.dockerignore`). If machine setup is missing, suggest `/kit-machine-setup`. Say what should be committed for the chosen mode; don't commit unless the user asks.
