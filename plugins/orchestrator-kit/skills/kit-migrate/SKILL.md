---
name: kit-migrate
description: Moves a repo from the old per-repo orchestrator kit (agents, hooks and guard-config.json copied into .claude/ by install.mjs) to the plugin. Stops while ticket worktrees exist, records open PRs as legacyPrs, lists every local change in the old copy with a recommendation, converts the config, removes the old copies, carries the CLAUDE.md workflow facts over, adds what's new through kit-init, runs the kit doctor and lands it as one commit on a branch. Every destructive step waits for the owner's yes. Use when the user asks to migrate or upgrade a repo from the old kit, or when /kit-init says the repo has the old per-repo kit.
---

# Orchestrator kit: migrate from the old per-repo kit

Move the repo the session is in from the old per-repo copy of the kit to the plugin. The kit's command is on the PATH: `orchestrator-kit-migrate` (the same as `node <plugin folder>/scripts/kit-migrate.mjs`). Run it, and every other kit command, from the Bash tool with each argument in single quotes, never from PowerShell: there it goes through a `.cmd` file, and cmd runs any `&` or `|` in an argument as a separate command.

The script does the mechanical parts and writes nothing until it gets the plan id the owner approved. Your part is the owner's decisions: explain each local change in plain words, ask, and run the next step only on a clear yes.

**Rules for the whole run**
- **Never edit `CLAUDE.md` or `CLAUDE.local.md` yourself.** The only way the section goes is step 8, through the script, on the owner's yes to the exact diff.
- **Nothing destructive without the owner's yes** to the listed changes: `--apply`, `claude-md --apply` and `commit` each wait for it.
- **Never open the PR or push** unless the owner says so: the PR is theirs to open.
- Don't edit, move or delete the old kit's files by hand, and don't work around a refusal. If the script stops, tell the owner what it said and what would fix it.

## Steps

1. **Ask the mode**, in one question, as `/kit-init` asks it:
   - **Just for me** (the default): the kit config and the project file stay on this machine (in `.git/info/exclude`), and conflicting plugins are switched off in `.claude/settings.local.json`. Teammates are unaffected by the plugin.
   - **Whole repo**: everything is committed and conflicting plugins are switched off in `.claude/settings.json`, for a team that has adopted the kit.

   Add, for this migration: the old kit's files are usually committed, so teammates run the old kit today. Once the migration is merged it is gone for them in both modes, and only whole-repo mode turns the plugin on for them instead. If the user already said which, don't ask again.

   In the same message, ask: "Is this a work repo (proof pages are published as private claude.ai pages to share with teammates) or a personal one (proof pages stay in the notes folder)?" Personal is `--proof-pages local` (the default); work is `--proof-pages publish`.

2. **Check.** Run `orchestrator-kit-migrate '--mode' '<mode>' '--proof-pages' '<local|publish>'` from the repo's main checkout. It writes nothing. If it stopped (its "Stopped." list), tell the owner each reason as it is and stop there. The usual ones:
   - **Ticket worktrees exist:** those tickets must be finished or parked first (work pushed, worktree removed). Tickets in flight would be caught between the old rules and the new.
   - **It couldn't list the open PRs:** gh must work in the repo (`gh auth status`). It records the open PRs as `legacyPrs`, so the new PR gates don't block pushes to them; it never guesses them.
   - **Uncommitted changes, a branch already named `kit-migrate`** (pick another with `--branch`), **a guard-like file in `.claude/hooks/` that isn't the kit's**, a file it can't read, a symlink.

3. **Show the local changes and ask about each.** The check lists every place the repo's old copy differs from the kit version it came from, with the lines changed and a recommendation:
   - **bring into the plugin**: a fix every repo should get. It becomes a kit change first, in the kit's own repo, before this migration; the migration then removes the old copy.
   - **keep as repo config**: a project-specific value. Config keys are carried into `.claude/orchestrator-kit.json` by the script; your own settings stay in `.claude/settings.json`; `scripts/verify.mjs` stays as it is.
   - **drop**: already covered by the new design.

   For each "decide" item, read the diff and the plugin's version of the file (the plugin's `hooks/`, `agents/` or `scripts/` folder) and say in a plain sentence what the change does and which of the three you recommend, and why. Show the owner the whole list at once, numbered as the script numbered it, and ask them to approve it or change any item. If they want a change brought into the plugin, stop here: that's a kit change to make first. Nothing is removed until they approve the list.

4. **Show the plan and ask.** Show the "What the migration does" part as it is: the new config (with `legacyPrs`), each file removed, the settings and `package.json` diffs, what kit-init adds, the CLAUDE.md facts carried over, and the facts it can't place. Ask once: "Apply these changes, on a new branch `<branch>`?"

5. **Apply**, only on a clear yes: run exactly the command the check printed, `orchestrator-kit-migrate '--apply' '--expect' '<plan id>' '--mode' '<mode>' '--proof-pages' '<...>'`. If it refuses because something changed since the check, run the check again, show what's new, and ask again. If it stopped part way, show its message as it is: it says what was done and how to start again.

6. **Fill in what's left:**
   - The project file, `.claude/orchestrator-kit/project.md`: the script carried the old CLAUDE.md facts it could place and the notes folder; fill in the rest as the `kit-init` skill's steps 3 and 4 say (read the repo, then one batched question to the owner). Put the facts the check listed as "not carried" where they belong, or ask.
   - The verification guide: follow the `kit-verify-guide` skill (load it with the Skill tool as `orchestrator-kit:kit-verify-guide`). The facts carried into it are drafts, marked "not proven yet": prove them with its real run, and report its `PROOF RUN:` line as it is.
   - The acceptance library: offer to run `npm i -D @playwright/test`, then `npx playwright install chromium`; run them only on the owner's yes.

   Ignore kit-init's "commit to main" line in the apply output: the migration lands on its branch instead (step 9).

7. **Run the doctor**: `orchestrator-kit-doctor`. Report its PASS / WARN / FAIL lines as they are. Until the migration is merged, "Verification guide on base branch" and "Acceptance library on base branch" fail, because ticket worktrees are made from the base branch: say so, and that they pass once the PR is merged. Any other FAIL needs fixing before step 9. If machine setup is missing, suggest `/kit-machine-setup`.

8. **Offer to remove the old CLAUDE.md section.** Run `orchestrator-kit-migrate claude-md`, show the owner the exact diff it prints, and ask: "Remove this section from <file>? It shapes every Claude session in this repo, not only the kit's." Say that the facts are already in the project file and the guide, and that if they say no, the section stays and the kit doesn't rely on it. In a shared repo, the change reaches everyone's Claude once merged. Only on a clear yes, run the `claude-md '--apply' '--expect' '<id>'` command it printed.

9. **Land it as one commit.** Ask before committing; on a yes, run `orchestrator-kit-migrate commit`. It commits the migration's files, and only those, on its branch (run again, it amends that commit). Show what it says was left out. Then tell the owner the PR is theirs to open (`git push -u origin <branch>`, then `gh pr create`); open it yourself only if they say so. The branch isn't a ticket branch, so the PR gates don't apply to it. The first ticket after merging is the real test of the new flow.

10. **Rolling back**, if the owner asks later: revert the migration commit. The old copies come back, and in whole-repo mode the new config goes with it, so every plugin hook goes quiet there. In just-for-me mode the config and the project file were never committed: delete `.claude/orchestrator-kit.json` and `.claude/orchestrator-kit/` too. The plugin can stay installed on the machine.
