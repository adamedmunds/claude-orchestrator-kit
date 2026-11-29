# Evidence-first review and the kit as a plugin: build plan

Design: [`docs/design/2026-11-29-evidence-first-review-design.md`](../design/2026-11-29-evidence-first-review-design.md). Section numbers below (§n) refer to it. Read it first; this plan only orders the work and says how each step is proven done.

## How the work is split

Eleven phases. Each one ends in something that works on its own and has a **Done when** list of checkable items, the same standard the design asks of tickets. Phases 0–2 are the foundation and must go in order. After that, phases 3–5 can run in parallel, and 6–9 build on them. Phase 10 (migration) and 11 (trial) come last.

Every phase is one branch and one PR into `main`. Hooks and scripts get tests in the existing `node:test` style (`tests/*.test.mjs`, `npm test`). Skills and agent prompts are proven by the trial runs named in their phase.

**Test fixture.** Phases 4–8 need a small app to run against. Phase 4 adds `tests/fixtures/sample-app/`: a tiny Node web app (one page with a form and a button, one JSON API route, an in-memory store), with vitest unit tests and a `scripts/verify.mjs`. It is the stand-in "repo" for checking `/kit-init`, the acceptance helper, `prove-tests`, the classifier, the page and the gates without touching a real project.

---

## Phase 0: Confirm the plugin behaviour the docs don't settle

Throwaway, in the scratchpad, not committed. A minimal local marketplace with one plugin holding a dummy `orchestrator` agent, a dummy `implementer` subagent, and a PreToolUse + SubagentStop hook that appends its raw input JSON to a log file. Installed from the local path.

Answers to record:
1. `agent_type` a hook sees for `claude --agent orchestrator` when the agent comes from the plugin (bare or `<plugin>:orchestrator`), and for the subagent.
2. Whether a project's `.claude/agents/orchestrator.md` overrides the plugin's agent of the same name.
3. Whether `agent_id` is absent in the main session.
4. Whether `claude --agent orchestrator` finds the plugin agent by its bare name.
5. Whether a SubagentStop matcher of `implementer` matches the namespaced subagent, or needs `<plugin>:implementer` / a regex.

**Done when:** the five answers, with the logged JSON excerpts as evidence, are written into the design doc's "First step" section, and any design section they contradict is corrected (most likely §1 hook matching and §17 side-by-side running). If (2) is "no", §17's side-by-side plan needs rework before Phase 10; stop and raise it with the owner.

## Phase 1: Restructure the repo as a plugin (no new behaviour)

Move what exists into the plugin layout and make it switch on per repo. Behaviour inside a kit repo stays exactly as today.

- `.claude-plugin/marketplace.json` at the root; plugin at `plugins/orchestrator-kit/` (name is the builder's call) with `plugin.json`, `agents/` (the 4 agents, unchanged text for now), `hooks/hooks.json` + the hook scripts, `scripts/worktree.mjs`.
- Hook commands use `${CLAUDE_PLUGIN_ROOT}`; exec form where Windows quoting bites.
- Config moves from `.claude/hooks/guard-config.json` to `.claude/orchestrator-kit.json` (same keys, same validation, same fail-closed rules). `config.mjs` reports "not a kit repo" when the file is absent, and **every hook exits allow/no-op in that case** (§1).
- Agent-type checks accept the form Phase 0 found.
- The worktree script is run from the plugin; agent prompts reference it accordingly (wording only).
- `template/`, `install.mjs` stay for now (removed in Phase 10, so existing installs can still be compared against them).

**Done when:**
- `npm test` passes, with the existing hook tests pointed at the new paths, plus new tests: every hook is a no-op without `.claude/orchestrator-kit.json`; with it, the existing behaviour holds.
- Installed from the local path on this machine, in a scratch git repo **with** the config: `claude --agent orchestrator` starts; an orchestrator Edit outside the notes folder is blocked; `git push origin main` is blocked; the implementer stop gate runs verify.
- In a scratch repo **without** the config: none of those blocks happen.

## Phase 2: Machine setup, repo setup (basic), project file, doctor

- **`/kit-machine-setup`** skill (§1): shows the diff for `~/.claude/settings.json` (Fable `modelSettings` effort, `.env` read deny) and writes it on the owner's yes.
- **Kit project file** `.claude/orchestrator-kit/project.md` (§1): template with the workflow facts (tracker, notes folder, migration slot, owner-only checks, release notes, merge style, never-run). Replaces `template/CLAUDE.workflow.md`. Agent prompts change from "the facts in CLAUDE.md" to "the kit's project file" (and the verification guide for verification facts, which arrives in Phase 5; until then those facts sit in the project file).
- **`/kit-init`** skill, first version: asks just-for-me (default) or whole-repo; writes the config, the project file (filled from reading CLAUDE.md, `package.json` and the repo, asking for the rest), `scripts/verify.mjs` + npm scripts, the `conflictingPlugins` (default list in the config) switched off in `settings.local.json` or `settings.json` by mode, gitignore lines by mode; **never edits CLAUDE.md**.
- **`kit doctor`** (a script the skill and the owner can run): config valid, plugin agents in use (no stale project copies), each guard blocks its test case, stop gate wired, verify passes. Prints a plain pass/fail list. Later phases add their own checks to it.

**Done when:** on `tests/fixtures/sample-app` (copied to a scratch repo), `/kit-init` in each mode produces the expected files (committed vs gitignored per §1), `git diff` shows CLAUDE.md untouched, and `kit doctor` passes. Doctor has its own tests for each check failing.

## Phase 3: Skills, principles, writing rules (content)

Adapted to Claude Code (Agent tool, Explore, Claude Code paths), with pstack's MIT notice in `THIRD_PARTY_NOTICES`.

- `how`, `why`, `teach` (§13).
- `technical-writing` + `unslop`, with the emoji exception (status markers only) (§13).
- `blast-radius` with the 1–5 confidence ladder (§13).
- Principles: the index skill with triggers + 24 principle skills, the 4 thin ones filled out (§14).
- Decision log: a Node script (`log-decision.mjs`, port of pstack's `log.sh`: append-only, header once, cell cleaning, formula-injection guard) with a `principle` column (§13, §14).
- Agent prompt updates that need no new tooling (§16): each agent carries its principles group; the naming rule for orchestrator decisions and reviewer 🔴/🟡; implementer "test behaviour, not implementation" and failing-test-first for bugs; reviewer proof requirement (a 🔴/🟡 without a command or concrete trace drops to 🟢).

**Done when:** `log-decision.mjs` has tests (append-only, header written once, tabs/newlines cleaned, `=`/`+`/`-`/`@` cells guarded); a trial in a scratch session shows `/how` and `/why` answering a question about this repo with citations; a reviewer run on a seeded bug in the sample app reports it with a reproducing command and names a principle it read.

## Phase 4: Acceptance library

- `tests/fixtures/sample-app/` (see above).
- Shipped into repos by `/kit-init`: `acceptance/playwright.config.ts` (video on, base URL from env, output gitignored), `acceptance/_kit/` helper (`ac(label, fn)` wrapping `test.step`: on-screen banner, step start time, result written to a JSON results file), the `acceptance` npm script, `@playwright/test` + Chromium install step (§2).
- Locator rules (role/label/visible text first, `data-testid` fallback) in the verifier prompt and the guide template (§2).
- **Verifier guard** hook: verifier may write only `<worktree>/acceptance/**` and its ticket's evidence folder; **implementer guard** extended to block `acceptance/**` (§2, §3).
- `kit doctor` gains: the acceptance library runs.

**Done when:** on the sample app, an acceptance spec written with the helper produces a video with visible step banners and a results JSON with per-step start times and results; guard tests cover verifier-allowed, verifier-denied and implementer-denied paths.

## Phase 5: Verification guide

- `verify-app` skill template: Launch, Health check, Drive, Evidence, Cleanup, per-feature files; it is the single home of verification facts (§4).
- Create step inside `/kit-init`: explores the repo, writes the guide, **proves it with a real run** (launch, health check, drive one feature, capture evidence, clean up; evidence survives cleanup) and lists anything a stand-in did that the real target won't.
- `/kit-maintain-guide` skill: source check + required live pass; outcome is exactly one of clean / changed / blocked; product regressions reported, not papered over.
- Verifier preloads the guide.

**Done when:** `/kit-init` on the sample app produces a guide and a passing proof run; breaking the sample app's start command makes the maintain skill report "blocked" with the reason; changing a route makes it report "changed" with a fix to the guide only.

## Phase 6: Evidence tools

All scripts in the plugin, each with tests against the sample app:

- **`prove-tests`** (§5): temp worktree at base, branch's added/changed test files copied in, run with the guide's JSON-mode test command, each test sorted into failed-on-base / couldn't-run-on-base / passed-on-base. Supports vitest and jest JSON reports.
- **`changed-cases`** (§7): diff of `acceptance/` against `origin/<base>`; flagged (step name or assertion line changed, case/step removed) vs maintenance edits (locators, navigation, waits).
- **`classify-library-failures`** (§6): re-runs each outside failure 3× on branch and base; outputs broke-it / already-broken / unreliable; migration-slot tickets treated as blocking unless the guide gives a separate base database; tags `@flaky`.
- **`evidence.json`** schema + `evidence` writer/validator (§8): per-item `checkedAt` commit; statuses `PASS`, `FAIL`, `OWNER CHECK`, `OWNER CONFIRMED`; db queries stored for replay; api items via the library (§12).
- **`reverify`** (§12): re-runs the ticket's acceptance cases, replays stored db queries, re-runs `prove-tests`, regenerates `evidence.json`; lists the MCP-only items that need the verifier.

**Done when:** each script's tests pass, including: a feature test that imports a new module lands in "couldn't run on base"; a refactor test lands in "passed on base"; a changed `expect` line is flagged while a changed `getByRole` name alone is maintenance; a case made flaky with a random failure is classed unreliable; a case broken on the fixture's base is "already broken"; `reverify` after a new commit moves every replayable item's `checkedAt` to the new HEAD.

## Phase 7: Proof page and PR body

- Page template (one HTML file + its JS/CSS) rendering `evidence.json` in the §9 order, with video chapter links, folded sections, flagged-changes box, "How it works now" when present, set-aside count. Built with the artifact design rules (light/dark tokens, phone width).
- Orchestrator publish step: Artifact publish with `evidence.json`, screenshots and video as supporting files; republish to the same URL; fallback to the notes folder when the Artifact tool isn't available (§9).
- **`pr-body`** generator (§10): ≤40 lines, empty sections dropped, release notes from the project file, readable without the page.

**Done when:** a page generated from the sample app's evidence is published privately and opened; it renders a passing ticket, a ticket with a flagged change, and a test-only ticket (no video) correctly at phone and desktop width; `pr-body` tests cover the 40-line limit and dropped sections.

## Phase 8: Gates

In the command guard (or a sibling hook; builder's call) (§11):
- `gh pr create` for a ticket branch: blocked unless `evidence.json` covers the worktree HEAD, every item is `PASS` / `OWNER CONFIRMED` / deferred `OWNER CHECK`, every flagged change has a reason, and nothing is in the broke-it row.
- `git push` to a ticket branch with an open PR: blocked unless evidence covers the commit being pushed.
- PRs listed as `legacy` in the config are exempt.
- Block messages say exactly what's missing.

**Done when:** tests cover each blocking condition, the legacy exemption, quoted/`-C`/`cd` forms already handled by the guard, and a PR body that merely *mentions* `gh pr create` passing.

## Phase 9: Orchestrator flow and `/refine`

- **`/refine`** skill (§15): idea / ticket key / pasted ticket; checkable-AC rules; ready-ticket output to `refined.md`; draft-then-post write-back through the project file's tracker, paste-ready text when unreachable.
- **Orchestrator prompt** (§16, §3, §12): starts only ready tickets (runs `/refine` otherwise); `how`/`why` in Understand; bug-ticket path; verifier for every ticket, browser slot only for `web`; evidence → page → PR body → gated `gh pr create`; owns re-verification and post-PR updates (re-run, republish, `gh pr edit`, "Evidence updated" comment); fix tickets drafted for approval; board shows set-aside count; decisions logged with principles.

**Done when:** a full ticket on the sample app runs end to end in a scratch repo: `/refine` turns a vague idea into a ready ticket; the orchestrator builds, reviews, verifies, publishes a page, and opens a PR on a throwaway GitHub repo; a follow-up commit triggers re-verification and an updated page and PR body; a push without fresh evidence is blocked.

## Phase 10: Migration, docs, going public

- **`/kit-migrate`** (§17): stops while worktrees exist; records open PRs as `legacy`; diffs old copies against the kit version they came from and lists local changes with a keep/bring-in/drop recommendation for approval; converts config; removes old copies; moves CLAUDE.md workflow facts into the project file and guide, and only *offers* to remove the old section; adds the new pieces; runs `kit doctor`; lands as one PR.
- Remove `template/` and `install.mjs`. README rewritten (install per device, `/kit-init` or `/kit-migrate` per repo, the EvoCore credit line). `THIRD_PARTY_NOTICES` complete.
- **Owner steps** (not done by an agent): migrate EvoCore using `/kit-migrate` (with any local fixes brought into the plugin first); install the plugin and run machine setup on each device; flip the repo to public.

**Done when:** `/kit-migrate` on a scratch repo installed with the old `install.mjs` (plus a hand-made local edit) lists that edit, converts cleanly, leaves CLAUDE.md untouched unless approved, and passes `kit doctor`; reverting its PR restores the old setup and the plugin goes quiet there.

## Phase 11: Real trial

One small real ticket on EvoCore through the new flow, after migration. The owner judges it from the proof page alone, then looks at the diff to see whether the page told the truth.

**Done when:** the owner says the page was enough to decide, or the gaps they found are written up as follow-up tickets for the kit.

---

## How to build it

Two reasonable ways; the owner picks:

1. **In this kind of session, phase by phase:** I build each phase, a fresh reviewer agent checks it against this plan and the design, and you see the "Done when" evidence before the PR. Simple, but nothing about the new flow gets exercised until Phase 9.
2. **Dogfood the current kit on itself:** install today's kit into this repo (`node install.mjs .`), and give the orchestrator each phase as a ticket. It exercises the workflow you're improving while you build it. The cost is setup in this repo, and the old kit's files here would need removing once Phase 1 lands.
