---
name: kit-maintain-guide
description: Re-checks the repo's verification guide, .claude/skills/verify-app/, against the source and the live app, fixes drift in the guide only (never product code), and reports exactly one outcome, clean, changed or blocked. A product regression is reported, not papered over in the guide. Use when asked to check, audit, maintain or update the verification guide, or when a run shows the guide is wrong.
---

# Orchestrator kit: maintain the verification guide

A verification guide goes stale the moment the app changes. This pass checks every part of `.claude/skills/verify-app/` (in the main checkout) against the source and then against the running app, fixes what has drifted, and proves every fix live. The unit of rigor is the feature: every feature file gets a source check and a live drive, unless it can't be reached from here.

## Outcome: exactly one of

- **clean**: every feature got a source check, every reachable one a live drive (at least one feature was driven live), and nothing in the guide needed changing.
- **changed**: the guide had drifted; the only edits are inside `.claude/skills/verify-app/`, and each was proven live after it was made.
- **blocked**: the pass couldn't finish, or a fix couldn't be proven. Say exactly what blocked it: the step, the command, what it printed. If no feature at all was driven live, the outcome can't be `clean` or `changed`: it is `blocked`.

**Unreachable features:** a feature the guide says can't be driven from here (a phone app, hardware, a third-party UI) is unreachable. That is never a failure and never a reason for `blocked`, and it is never silently dropped: the outcome is still `clean` or `changed`, and the report lists it under **Unreachable:** with the exact prerequisite that's missing and what you tried. A feature that turns out undrivable from here for a reason the guide doesn't mention is drift: add the reason to the guide.

**A missing prerequisite the guide itself provides is not "unreachable".** If the guide's test account env vars aren't set, its seed data or test data isn't there, or its local stack won't start, the features behind it weren't driven: the outcome is `blocked`, naming the missing prerequisite (for env vars, the names only, never values).

## Edit scope

Edit only `.claude/skills/verify-app/`: its `SKILL.md`, `features/` and any helper scripts it owns. **Never edit product code**, `package.json`, `CLAUDE.md`, `CLAUDE.local.md`, the kit's project file or config, or `acceptance/`. Evidence goes in the guide's evidence folder (gitignored), nowhere else; screenshots are saved there by full path, never left in `.playwright-cli/`. Claude Code asks the user before any write under `.claude/`; if a guide edit is refused, the outcome is `blocked`, and the edit is never made another way, such as through Bash.

**The shared local database:** read and obey the project file's never-run list and its "Shared local database" section (the migration-slot rule), if you have the project file; otherwise ask the repo's kit user. This pass has no ticket, so it never applies migrations. Never reset, drop or re-seed the shared local database. If launching would need any of that, don't launch: the outcome is `blocked`, and say why.

When the guide and the app disagree, decide which is wrong:
- **Guide drift:** the app changed on purpose and the guide didn't follow. The source shows the new way (a renamed route, a new port, a changed label, a new start script). Fix the guide.
- **Harness gap:** the app works but the guide's way of driving it doesn't (a locator that no longer matches, a missing wait). Fix the guide.
- **Product regression:** the app is broken. The repo's own start command fails, a route the source still declares errors, a feature the source says exists doesn't work. **Report it; don't change the guide to route around it.** Using a different start command than the one the repo documents, or dropping a broken step from a feature file, is papering over it. If it stops the pass (the app won't start or isn't healthy), the outcome is `blocked`, with the regression as the reason.

## Pass

0. **Find the guide.** `.claude/skills/verify-app/SKILL.md` in the main checkout. Missing, or still full of `<fill in>`: stop with `blocked` and point at `/kit-verify-guide`, which writes it. Note `git status --porcelain` before you start, so you can tell your edits from what was already there.

1. **Index check.** Read `features/README.md` and list `features/`. Fix entries that are missing, extra, duplicated or point at no file. (`_template.md` is the template, not a feature.)

2. **Source check.** For the guide's Launch, Health check, Drive, Evidence and Cleanup sections, compare each command, port, route, env var name and label against the source: `package.json` scripts, server and router files, config files, docker-compose, `.env.example`. Then the same for each feature file. With more than two feature files, run one read-only `Explore` agent per feature at once, each asked to explain from source how the feature works for a user, list any place the feature file disagrees with the source (with `file:line`), and give one recipe to drive it live; they never drive the app or edit files. Also look at recent changes (`git log --oneline -20 --stat`) for user-facing features the map doesn't have yet; only call one missing with a concrete source path.

3. **Live pass, required even when the source looks clean.** You do all the driving, one instance, in the guide's order. Drive a browser with `playwright-cli` and a session named `guide-` and the evidence folder's name, never the Playwright MCP browser tools, which all agents share; a guide that names those has drifted. Run every command for it from this run's evidence folder, `close`, `list` and `screenshot` included: from another folder `close` and `list` can miss the browser and still look fine. Hold these three rules the whole way, whatever fails:
   1. **Health check before the first drive**, and again after any failed drive. Never drive an instance you didn't start or health-check since it last did something surprising.
   2. **Evidence survives cleanup.** After every cleanup, list the evidence folder and confirm what you captured is still there. Don't assume it.
   3. **Nothing a drive started outlives it.** After each failed attempt and at the end: close the browser (`cd '<evidence folder>' && playwright-cli -s=<session> close`) and check with `playwright-cli list`, run from that same folder, that it's gone, stop what you started (by process id or the port you own, never by process name), and check the port is free.

   Launch as the guide says; health check; drive every feature in the map at least once, capturing evidence in the guide's evidence location, in a new folder named `<yyyy-mm-dd-hhmm>` (24-hour, local time); if that folder already exists, add `-2`, `-3` and so on, and never write into an existing run's folder. A feature the guide says can't be driven from here goes on the Unreachable list (above), with the exact prerequisite; one whose prerequisite the guide provides but is missing here (unset test account env vars, missing seed data) makes the outcome `blocked`.

   When something fails: if it's guide drift or a harness gap (step 4), fix the guide, then stop what the fix invalidated and retry **once** from the health check. If it fails again, or it's a product regression, the outcome is `blocked`.

4. **Sort what you found** into guide drift, harness gap (both fixed in the guide) and product regression (reported only), as in Edit scope.

5. **Prove every edit live.** Each change to the guide is driven again, after it was made, before it counts. Unproven edits don't ship: undo them (by hand, keeping anything that was already uncommitted before you started) and list them in the report as suggested fixes. Final cleanup (browser closed, processes stopped, ports free) comes after the last drive, then the evidence check once more.

6. **Report**, first line exactly `OUTCOME: clean`, `OUTCOME: changed` or `OUTCOME: blocked` (nothing else on that line), then:
   - **Blocked by** (blocked only): the step, the command and what it printed, and what would unblock it.
   - **Coverage:** each feature with its source check (agrees / drift found) and its live result (PASS / FAIL / unreachable).
   - **Unreachable:** each unreachable feature with the missing prerequisite and what you tried, or "none".
   - **Guide changes:** each edit and why, and `git status --porcelain` and `git diff --stat` showing only `.claude/skills/verify-app/` changed by this pass (anything else listed was already there before it started).
   - **Product regressions:** what is broken in the app, with the evidence. These are for the owner; nothing in the guide hides them.
   - **Evidence:** the folder, with its files listed after the final cleanup, and that the browser is closed and no process or port is left.

   Don't commit unless the user asks. A changed guide must be committed to the base branch and pushed for ticket worktrees to get it (the doctor's "Verification guide on base branch" check warns until then).

Adapted from pstack's `maintain-verification-skill` (MIT, Lauren Tan).
