---
name: kit-verify-guide
description: Writes the repo's verification guide, .claude/skills/verify-app/ (how to launch, health-check, drive and clean up the app, its ports, sign-in env var names, read-only DB command and JSON-mode test command, plus a file for each of the top 3-5 features), by reading the repo, then proves it with a real run before calling it done. Use when /kit-init reaches the guide step, or when the user asks to write, create or redo the verification guide.
---

# Orchestrator kit: write the verification guide

Write the repo's verification guide, `.claude/skills/verify-app/` in the main checkout, and prove it works by following it once for real. The guide is a project skill: the kit's verifier loads it before every check, and other agents read it cold, mid-task, with no memory of the app. Write it for them.

It is the only place the repo's verification facts are kept: how to start the local stack, a dev server per port, the default and other ports, the test account env var names, the read-only database command and the single-test command in JSON mode. The kit's project file (`.claude/orchestrator-kit/project.md`) holds the workflow facts, including how migrations are applied and the migration-slot rule; don't copy facts between the two. The guide is committed in both setup modes, since it helps everyone.

## Rules for the whole run

- **Writes:** only inside `.claude/skills/verify-app/` and the evidence folder the guide names. Never edit product code, `CLAUDE.md`, `CLAUDE.local.md`, the project file, the kit config or settings. Claude Code asks the user before any write under `.claude/`; if a write there is refused, stop (`PROOF RUN: NOT RUN`), and never write it another way, such as through Bash.
- **The shared local database:** read and obey the project file's never-run list and its "Shared local database" section (the migration-slot rule), if you have the project file; otherwise ask the repo's kit user. This run has no ticket, so it never applies migrations. Never reset, drop or re-seed the shared local database. If launching the app would need any of that, don't launch: stop with `PROOF RUN: NOT RUN` and say why.
- **Leave nothing running:** whatever happens, before you report, close the browser (`cd '<evidence folder>' && playwright-cli -s=<session> close`) and check with `playwright-cli list`, run from that same folder, that it's gone (from another folder both can miss the browser and still look fine), stop every process you started (by its process id or the port it owns, never by process name), and check its port is free.
- **The last line of your report** is exactly one of these, on every path, including when you stop early:
  - `PROOF RUN: PASSED`: every proof step in step 4 ran and passed, the browser drive included if the feature has one.
  - `PROOF RUN: FAILED (<step>: <reason>)`: the proof run started and a step failed, or couldn't be proven (nothing to drive a browser feature with counts: that step is unproven, so the run can't pass).
  - `PROOF RUN: NOT RUN (<reason>)`: the proof run never started: the guide was already filled in, the app doesn't start as the repo says, a write was refused, launching would touch the shared database.

## Steps

1. **Find the guide.** It is `.claude/skills/verify-app/SKILL.md` in the main checkout (`git rev-parse --git-common-dir` tells you where that is from a worktree).
   - Missing: run `orchestrator-kit-init '--guide-only'` from the main checkout, from the Bash tool with each argument in single quotes, never from PowerShell (there the kit's commands go through a `.cmd` file, and cmd runs any `&` or `|` in an argument as a command). It copies only the guide template's missing files and writes nothing else. Never run the full `orchestrator-kit-init` from this skill; if the repo isn't set up for the kit at all, point the user at `/kit-init` and stop (`PROOF RUN: NOT RUN (the repo isn't set up for the kit)`).
   - Already filled in (no `<fill in>` lines left): this is upkeep, not creation. Point the user at `/kit-maintain-guide` and stop with `PROOF RUN: NOT RUN (the guide is already filled in; use /kit-maintain-guide)`, unless they asked to write it again from scratch.

2. **Interview the repo, not the user.** Answer these by reading the repo, and ask the user only what it can't show:
   - **Surface:** what a user touches (a web UI, an API, a CLI, a phone app). Pick the main one and note the rest.
   - **Launch:** how the app starts locally. Prefer the repo's own commands: `package.json` scripts, the README, docker-compose files, a Makefile. Note services it needs, seed data, env vars (from `.env.example`-style files; never open a real `.env`), and the log line or URL that means it's ready. For migrations, point at the project file's "Shared local database"; don't restate them.
   - **Health:** a read-only check that the instance is up, ours and usable: a health route, a status page, a version endpoint. If there is none, the cheapest page or request that proves the app answers.
   - **Drive:** routes and pages (the router's files, the nav), API routes, forms and their labels, sign-in, existing browser tests (Playwright, Cypress) and their locators, and where `data-testid`s are used (`grep -rn data-testid` over the source).
   - **Observe:** what evidence is possible: screenshots, response bodies, logs, database rows.
   - **Isolate:** whether two dev servers can run side by side on different ports, and what only works on one fixed port (sign-in redirects, payment return links).
   - **Tests:** the runner, how to run one file, and how the kit's tests-fail-before check runs one file with a JSON report: a command with `{file}` and `{report}` in it and no quote marks or carets anywhere (the kit quotes them itself; vitest: `npx vitest run {file} --reporter=json --outputFile={report}`; jest: `npx jest {file} --json --outputFile={report}`). Node's own runner (`node --test`) has no JSON reporter of its own: write `--runner node-test`, and the check uses the kit's.

   Read `CLAUDE.md` (and any in subfolders) for facts, never to edit. Then ask the user once, as one batched question with your best guess for each, for what the repo didn't show (usually the test account env var names and what needs the default port). Anything they leave open stays `<fill in>` and the doctor warns about it.

   If the app doesn't start as the repo says, don't fix product code: report exactly what fails (the command, the error) and stop with `PROOF RUN: NOT RUN (the app doesn't start: <error>)`. A guide written against an app that doesn't start teaches wrong steps.

3. **Write the guide.** Replace every `<fill in>` line in `SKILL.md` with this repo's answer (or "none"), and drop the example under it. Every command is exact and copy-pasteable, with `<port>`, `<worktree>` and similar one-word parameters where a value changes per ticket. Specifically:
   - **Health check:** a URL, or a command (`curl`, `npm`, `node`, ...) to run, and what a healthy answer looks like. The doctor checks it names one.
   - **Drive:** real routes, real labels and button names from this repo, not examples. Roles, labels and visible text first; `data-testid`s only where nothing visible works, and list where they are.
   - **Evidence:** a gitignored folder outside anything cleanup removes. Check it with `git check-ignore -v <folder>/x`: in just-for-me mode the notes folder is ignored in `.git/info/exclude`, not `.gitignore`. Runs without a ticket (this proof run, maintenance passes) each get a new folder named `<yyyy-mm-dd-hhmm>` (24-hour, local time); if that folder already exists, add `-2`, `-3` and so on, and never write into an existing run's folder. Screenshots are saved there by full path, never left in `.playwright-cli/`.
   - **Cleanup:** close the browser (`cd '<evidence folder>' && playwright-cli -s=<session> close`); stop only what a run started, by its process id or the port it owns, never by process name; keep shared services that were already running; never delete evidence.
   - If a step needs a helper script, put it in `.claude/skills/verify-app/scripts/`, plain Node with no dependencies, and show the exact command to run it in the guide.

   **Feature files:** pick the top 3-5 user-facing features (from routes, pages, nav, API routes and the README). For each, copy `features/_template.md` to `features/<feature>.md` (lower case, hyphens; the same name as its `acceptance/<feature>/` folder if there is one) and replace all of its text under its four headings: Sub-features, How to get to it (user's view), Driving it, Gotchas. No line of the template may be left in. List every feature file in `features/README.md`, replacing the example line. Keep `_template.md` for later features.

4. **Prove it with a real run.** Follow the guide's own words, literally, as an agent reading it cold would. Don't use what you know but the guide doesn't say.
   1. **Launch** exactly as the guide says, within the shared-database rule above. Note every process id and port you start.
   2. **Health check.** It must pass before the first drive.
   3. **Drive one feature** from the map end to end (one is enough; the map is there for later runs). Browser: `playwright-cli`, with a session of this run's own and every command for it run from the evidence folder, as the guide's Drive section says, if it is installed, else the repo's Playwright (`npx playwright`) if it has one; if neither, the browser step is unproven and the run can't pass. API: real HTTP requests.
   4. **Capture evidence** in the guide's evidence folder, in a new folder named `<yyyy-mm-dd-hhmm>` (24-hour, local time); if that folder already exists, add `-2`, `-3` and so on, and never write into an existing run's folder: what you did and what you saw (commands, responses, screenshots saved there by full path), and `proof-run.md` listing each step, the exact command and its result.
   5. **Clean up** exactly as the guide says: close the browser, stop what you started, free the ports.
   6. **Confirm cleanup, and that the evidence survived it:** list the evidence folder's files after cleanup, and check that the browser this run opened is gone, the processes you started are gone and the ports you used are free. A cleanup that eats the evidence, or leaves a browser or process behind, fails this step.

   When a step fails, run the guide's cleanup first (so a broken attempt doesn't leave a browser, processes or ports behind), fix the guide, and run the whole proof **once more**. If it fails again, stop: `PROOF RUN: FAILED`. If it fails because of the product (the repo's own start command is broken, a page errors), don't paper over it in the guide: stop and report it.

5. **List what a stand-in did that the real target won't.** Anything the proof run had that a ticket's run won't: a port other than the one tickets use, the main checkout instead of a worktree, data or env vars you set by hand, a fresh empty database instead of the shared one, a service you started that is normally already running, a mock. Those stay unproven until a real ticket's run covers them; put them in the report, and in the guide's `Gotchas` or the relevant section where an agent needs to know.

6. **Report**, in this order:
   - The guide's files, written or changed.
   - The proof run: each step with PASS, FAIL or UNPROVEN, the commands, and the evidence folder's path with its files listed after cleanup.
   - What the stand-in did that the real target won't (step 5), or "none".
   - What's still `<fill in>`, and what the user must do: set the test account env vars in the OS (never in a file), and commit `.claude/skills/verify-app/` to the base branch and push it, in both setup modes (ticket worktrees are made from `origin/<base>`). Don't commit unless the user asks.
   - The last line: the `PROOF RUN:` line, exactly as defined above.

**A guide that was never run is a draft, not a deliverable.** If the proof run didn't pass, say so plainly and call the guide a draft; don't report it as done.

Adapted from pstack's `create-verification-skill` (MIT, Lauren Tan).
