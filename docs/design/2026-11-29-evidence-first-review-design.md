# Evidence-first review, and the kit as a plugin — design

Date: 2026-11-29 · Status: draft for owner approval

## Intent

The owner wants to stop reviewing agent work line by line and judge each ticket from **evidence** instead: tests whose worth is shown, not claimed, and screenshots and video of the change working. Code is written for agents to build and maintain; **what a ticket produces for people is written for people**. The same evidence must work for the owner on personal projects and for teammates on other teams at work, who review in GitHub, don't know how the kit works, and all have Claude subscriptions.

Second, the kit becomes **tied to a machine, not a repo**: installed once per device as a Claude Code plugin, usable in any repo, updated from one public GitHub repo. Each repo keeps only its own facts, chiefly **how it is verified**.

Inspiration: Cursor's pstack plugin (`cursor/plugins/pstack`, MIT): "prove it works" (real artifacts, never proxies), verdicts pinned to the code they cover, the per-app verification skill, fixed PR shape, and its codebase-understanding and writing skills.

## Goals

1. Every ticket produces a **proof page** (a private claude.ai Artifact the owner shares with teammates) that a reviewer can judge the ticket from without reading the diff, plus a PR body that stands on its own.
2. Checklist items are checked by **acceptance scripts** (Playwright test runner, one step per item, recorded on video) committed to the repo, building a **library** of "what this app is supposed to do" that later tickets re-run.
3. Evidence is **pinned to a commit**. A PR can't be opened, and an open PR's branch can't be pushed, unless the evidence covers that commit.
4. New unit/integration tests are **shown to fail without the change**.
5. The kit ships as a **plugin** from a **public** repo; each repo is set up with one command that writes its own config and verification guide.
6. Useful pstack skills (codebase understanding, verification guide, blast radius, writing, decision log) and all 24 of its principles ship with the plugin, adapted to Claude Code.
7. A `/refine` skill turns an idea, a ticket key or a pasted ticket into a ready ticket whose ACs are checkable, so "what done looks like" is agreed before anything is built.

## Non-goals

- Changing who merges: the owner still approves every merge.
- Formal verification, property-based tests, race tests, data masking (see **Later**).
- Cross-vendor review panels, cloud verifier agents, slideshow recap videos, a cross-ticket dashboard.

## Anti-goals (a failure even if it technically works)

- A page that shows all green while a check was quietly weakened.
- Evidence that only exists on the machine that made it.
- The owner pulled into the loop mid-ticket more than today.
- A proof page that needs knowledge of the kit to understand.
- Kit hooks interfering in repos that haven't been set up for the kit.
- A pile of set-aside (flaky) checks growing out of sight.

## Approaches considered

**Where the evidence lives.** GitHub only (images committed to an evidence branch or separate repo; GitHub's API can't upload attachments, and video only plays inline when uploaded in a browser): native but clunky and adds binaries to team repos. Local HTML: one machine only. **Chosen: claude.ai proof page + standalone PR body.** All developers have Claude, video plays inline, no repo clutter. Costs: private until shared; owned by whoever ran the orchestrator (hence the standalone PR body).

**How the walkthrough video is made.** Verifier drives the app live through the Playwright MCP tools with recording on: no new dependency, adapts to fiddly flows, but every run is unscripted and the session shares one browser. **Chosen: verifier writes a Playwright test-runner script, one `test.step` per checklist item, run with video on.** Re-runs cheaply and identically on every commit; becomes a regression library. Costs `@playwright/test` per project. MCP-driven checks remain the fallback for flows impractical to script; the verifier explores with MCP first, then writes the script.

**When a ticket changes an existing check.** Ask the owner first (interrupts mid-ticket); never edit, only retire and add (library fills with dead cases). **Chosen: allowed, but shown at the top of the proof page** with old wording, new wording and why.

**How the kit is installed.** Per repo (today): only in repos where installed, updates by re-copying. Copy into `~/.claude/`: works everywhere, but updates mean re-running an installer per device, and scripted merging into personal settings is fiddly. **Chosen: a Claude Code plugin** with this repo as its marketplace: one install per device, updates by version bump, teammates can install it too.

**Going public.** New repo with one clean commit, or keep this repo's history. **Chosen: keep this repo and its history.** EvoCore (the owner's public app, evocore.app) is fine to name; the author email in commits stays visible, which the owner accepted. The owner flips visibility themselves when ready.

## Design

### 1. Distribution: plugin, machine setup, repo setup

**Plugin.** The repo becomes a marketplace (`.claude-plugin/marketplace.json`) with the plugin under `plugins/<name>/`: agents, skills, hooks (`hooks/hooks.json`, commands using `${CLAUDE_PLUGIN_ROOT}`), the machine-wide scripts (worktree script, prove-tests, evidence/PR-body/page tools) and the proof-page template. Each device: `claude plugin marketplace add <repo>`, `claude plugin install`, then turn on auto-update in `/plugin`. Releases bump `version`.

**Agent names are namespaced** in a plugin (`<plugin>:implementer`). `claude --agent orchestrator` still works with the bare name. Hooks see the namespaced name in `agent_type`, for the main session and for subagents alike, and a SubagentStop matcher of plain `implementer` does **not** match it: matchers use `<plugin>:implementer` (confirmed in the first build step, below).

**Machine setup** (a skill, run once per device, e.g. `/kit-machine-setup`): writes what a plugin can't set into `~/.claude/settings.json`: the Fable `modelSettings` effort level and a `.env` read deny rule (`**/.env*` style). Shows the diff and asks before writing.

**Shared repos: setup asks, default "just for me".** `/kit-init` asks whether the kit is for this developer only or the whole repo. Default (just for me): the parts that help everyone are committed (`acceptance/`, the verification guide, `scripts/verify.mjs`, the Playwright dependency); the parts that change Claude's behaviour stay local: the kit config switch and the kit's project file (both gitignored), conflicting plugins off in `.claude/settings.local.json`. Teammates are unaffected unless they opt in. "Whole repo" commits all of it, for a team that has adopted the kit.

**The kit never edits `CLAUDE.md` or `CLAUDE.local.md`** (owner's concern: those shape every Claude session in the repo, not just the kit's). The workflow facts the kit's agents need live in a kit-only file, `.claude/orchestrator-kit/project.md`, that only the kit's agents are told to read: tracker, notes folder, shared database and migration slot, owner-only checks, release-note needs, merge style, never-run commands. Verification facts (ports, dev server and stack commands, test account env var names, test command in JSON mode, read-only DB command) live in the verification guide (section 4). Each fact lives in exactly one of the two.

**Conflicting plugins.** Some plugins impose their own workflow (their own plans, worktrees, implementer agents, review loops) and pull the orchestrator off the kit's flow and around its guards. The kit config holds a `conflictingPlugins` list (default: `superpowers@claude-plugins-official`), and setup switches those off for the repo. It does nothing on a machine where they aren't installed. Whether they are off for all of this developer's sessions in the repo or only orchestrator sessions is settled when building the setup skill.

**Repo setup** (a skill, run in the repo, e.g. `/kit-init`):
- writes the repo config `.claude/orchestrator-kit.json` (today's `guard-config.json` keys); **its presence is what switches the kit's repo-level hooks on**
- asks whether it is a work repo or a personal one and writes `proofPages` in the config: `"publish"` for a work repo (proof pages are published as private claude.ai pages to share with teammates), `"local"` for a personal one (proof pages stay in the notes folder). A config without the key means `"local"`. (owner's decision, 2026-11-30)
- turns off the `conflictingPlugins` for this repo (in `settings.local.json` or `settings.json` by mode)
- writes the kit's project file and fills what it can find (reading CLAUDE.md, package.json and the repo, never editing CLAUDE.md), asking the owner for the rest
- adds `acceptance/` (config + helper), the `acceptance` npm script, `@playwright/test` and Chromium
- adds `scripts/verify.mjs` (project-specific steps stay in the repo)
- writes the repo's **verification guide** (section 4)
- prints anything left for a human (env vars for the test account, gitignore lines, lint ignores)

**Hooks in repos without the kit do nothing.** Every plugin hook acts only when the repo has `.claude/orchestrator-kit.json`; agent-specific guards additionally act only for the kit's own agents. This also keeps the plugin out of repos still on the old per-repo copy (section 17). The fail-closed rules stay: inside a kit repo, an unreadable config or failed git call still denies.

**Migration of existing installs:** section 17.

**README** loses "keep fixes flowing both ways" and gains "Built for and used daily on [EvoCore](https://evocore.app/)", plus install-per-device and set-up-per-repo instructions. pstack-derived files keep pstack's MIT notice (a `THIRD_PARTY_NOTICES` file).

### 2. Acceptance library (`acceptance/` in each repo)

- `acceptance/<feature>/<name>.spec.ts`, grouped by feature. Each test tagged with its ticket (`@ABC-123`); each `test.step` named after its checklist item in plain words (`AC 2: CSV has columns date, amount, customer`).
- **Locators find things the way a person does:** `getByRole` / `getByLabel` / visible text first. Assertions compare against the words on screen. `data-testid` only where there is nothing visible to go by (table rows, icons, charts); the verification guide lists where the app uses them.
- Shipped helper (`acceptance/_kit/`): wraps `test.step` to show an on-screen banner with the item's label in the recording, record each step's start time (chapter links on the page) and its result.
- Cases create their own data with a recognisable prefix and clean it up (tickets share one local database). Test account and seed data are always made up.
- `npm run acceptance` runs the library; `--grep @ABC-123` or a folder runs a part. Not part of `verify` (needs a running stack).
- **Only the verifier edits `acceptance/`.** A hook blocks implementers from it.

### 3. Verifier

- **Runs for every ticket.** Browser items (`web`) need the shared browser slot (one at a time); test-only, API and DB checks don't take the slot and may run for several tickets at once.
- Gains narrow write access: only `<worktree>/acceptance/**` and the ticket's evidence folder in the notes folder (new `verifier-guard` hook, fails closed). Commits only files under `acceptance/` (`test(acceptance): …`).
- `web` items: explore with MCP if needed, then write/extend the acceptance script and run it with video. `api` items: Playwright request API in the library where it fits, otherwise direct requests; evidence is the request/response. `db` items: read-only query and result. `unit` items: evidence is the named test and its fails-before result.
- Runs the related library folders during the ticket and the **whole library before the PR** (fills the page's Risk section). *(Changed 2026-12-29: the orchestrator runs the whole library, with `orchestrator-kit-reverify --whole-library`, and the verifier gets only what failed.)*
- Writes `<notes>/runs/<ticket>-<slug>/evidence/`: `evidence.json`, screenshots, video.
- Preloads the repo's verification guide.

### 4. Verification guide (per repo)

Adapted from pstack's `create-verification-skill` / `maintain-verification-skill`. A project skill `.claude/skills/verify-app/` with Launch, Health check, Drive (sign-in, test data, ports, where `data-testid`s exist), Evidence, Cleanup, and a short file per main feature (lining up with `acceptance/<feature>/`). It is the one place the verification facts are kept (ports, commands, env var names; see section 1), in both modes. `/kit-init` writes it by exploring the repo and **proves it with a real run** (launch, health check, drive one feature, capture evidence, clean up) before calling it done. A maintain skill re-checks it against the live app and fixes drift; drift that is really a product regression gets reported, not papered over.

### 5. Tests-fail-before check (`prove-tests`)

Given a worktree and base: a temporary worktree at the base, the branch's added/changed test files copied in, run with the project's test command in JSON-report mode (the verification guide names it, e.g. `vitest --reporter=json`). Each test lands in one of three buckets, shown separately on the page:
- **failed on base** (an assertion failed): proves the change;
- **couldn't run on base** (the code it tests is new): expected for new modules, proves less;
- **passed on base**: doesn't prove the change (fine for refactors, a warning for features).

Applies to unit/integration tests, not acceptance scripts.

### 6. Library failures that aren't this ticket's

Before the PR the whole library runs. A failing case outside this ticket's checklist is re-run 3 times on the branch and 3 times on `origin/<base>`:

| Result | Outcome |
|---|---|
| passes on base, fails on branch | this ticket broke it: **blocks the PR** |
| fails on base too | already broken: shown as "already broken on main", one fix ticket (reuse an existing one), doesn't block |
| passes sometimes (either side) | unreliable: tagged `@flaky`, still runs and shows, no longer counts toward pass/fail; one fix ticket per case; doesn't block |

The board and every proof page show "n checks set aside" so the set-aside list can't grow unseen.

*(Call made for the owner.)* **Fix tickets** from this table follow the `/refine` rule: drafted, shown with the PR's follow-ups, posted only once the owner approves; paste-ready text when the tracker isn't reachable. Nothing is filed in another team's tracker unapproved, and the owner isn't pulled in mid-ticket.

*(Calls made for the owner.)* **Tickets holding the migration slot:** base runs against a database that already has this ticket's migration can't be trusted, so for those tickets an outside failure is treated as **blocking** ("couldn't compare against main") and the orchestrator investigates, unless the repo's verification guide describes a way to run the base against a separate database, in which case that is used.

*(Owner's decision, 2026-12-01.)* **When the base can't be compared** (the migration slot without a separate database, no base app, or a base the sort can't tell apart from the branch), every outside failure is counted as this ticket's and blocks, unless the owner marks it **"not this ticket"**. The orchestrator shows the owner each failure and why it couldn't be compared, without suggesting an answer, and records an override only on their yes, in their words, with the commit of the run they were shown. The override is shown on the proof page and in the PR body. It holds only while the case keeps failing un-compared, and only while the draft still lists it. A failure that was compared, passing on the base and failing on the branch, can never be overridden. Format and rules: `reference/evidence-format.md`.

### 7. Changes to existing checks

A script diffs `acceptance/` against `origin/<base>` (not trusting the agent's word):
- **Flagged** in "Changes to agreed behaviour" at the top of the page: any change to a step's plain-words name or to an assertion line, and any removed case or step. Each needs a one-line reason from the verifier.
- **Folded away as "maintenance edits"**: changes to how a check gets there (locators, navigation, waits).

### 8. `evidence.json` (contract)

Written by the verifier, regenerated by the orchestrator on re-runs; read by the page, the PR body and the gates. Minimum: ticket, title, branch, base, PR number, `commit` covered, time; plain-words what changed / why / scope / out of scope / tradeoffs; release notes the project file requires; checklist items (id, text, kind, status, evidence); `changedCases` (flagged, with reasons) and maintenance edits; `testsFailBefore` (bucket per test, output excerpt); `library` results incl. already-broken and set-aside counts; `decisions` (from the decision log); `review` (rounds, fixed findings, 🟢 notes); `risk` (blast-radius output); optional `howItWorks` (diagrams).

Statuses: `PASS`, `FAIL`, `OWNER CHECK` (needs the owner), `OWNER CONFIRMED` (owner did it in step 8; records their note and the commit it was confirmed at). Owner confirmations carry over to later commits; the page shows when one is older than the current commit, and the orchestrator asks again only if the later change touched what was confirmed.

### 9. Proof page

- One fixed HTML template in the plugin, rendering `evidence.json`, published by the **orchestrator** with the JSON, screenshots and video as supporting files. One artifact per ticket, re-published to the same URL. The owner shares it on claude.ai.
- Order: header (ticket, title, ✅ n/n, "verified at commit", branch, PR) → **Changes to agreed behaviour** (if any) → what changed / why / scope → checklist with evidence → walkthrough video with chapter links → **How it works now** (only for tickets that change how something works: `teach`-style diagrams built up step by step) → tests that prove it (folded) → decisions made without you → review summary (folded) → risk (blast radius, library results, set-aside count).
- Fallback where the Artifact tool isn't available: the page stays in the notes folder, the PR body says so.
- Publishing is per repo, set by `proofPages` in the kit config. Only work repos (`"publish"`) publish the page as an Artifact. In personal repos (`"local"`, the default) the page is only ever written to the evidence folder, even when the Artifact tool is available, and the PR body gives its path in the notes folder. (owner's decision, 2026-11-30)

### 10. PR body

Generated from `evidence.json`: Why, What changed, Scope, Tradeoffs, Risk, Verification (one line per item with status), release notes, the flagged-changes box if any, proof page link, follow-ups. At most 40 lines, empty sections dropped, readable without the page. *(Changed 2026-12-29: when nothing else makes it fit, and it saves lines, the flagged changes are grouped by file, one line each. A change with no reason always keeps its own line.)*

### 11. Gates (hooks)

- **`gh pr create`** for a ticket branch is blocked unless `evidence.json` exists for it, covers the worktree's HEAD, every item is `PASS`, `OWNER CONFIRMED` or (if the owner explicitly deferred it) `OWNER CHECK`, every flagged change has a reason, and nothing in the library is in the "this ticket broke it" row, apart from un-compared failures the owner marked "not this ticket" (section 6).
- **`git push`** to a ticket branch **with an open PR** is blocked unless the evidence covers the commit being pushed.
- Both follow the command guard's existing rules (proper parsing, literal paths, fail closed in kit repos). The block message says what's missing.

### 12. Re-verifying after changes

Any commit after verification (review fix, owner-check fix, base merge, a teammate's change request on an open PR) makes evidence stale. The **orchestrator** re-runs the ticket's own acceptance cases and `prove-tests` itself (running checks is already in its remit), regenerates `evidence.json`, re-publishes the page, updates the PR body (`gh pr edit`) and, for an open PR, comments "Evidence updated for commit abc123". It sends a verifier again only when the checklist changed or a re-run fails.

*(Call made for the owner.)* **Every item records the commit it was checked at**, and the gate requires that to be the current commit for everything except owner confirmations (section 8). To keep re-runs scriptable: `api` items always go into the library (Playwright request API), and `db` items store their read-only query in `evidence.json` so the orchestrator replays it with a script. `web` items done through the MCP fallback can't be replayed, so a re-verify sends the verifier back for just those items. The whole library re-runs before the PR opens, and again only if a base merge brought new commits into areas the ticket touches.

### 13. Skills shipped with the plugin

Adapted to Claude Code (Agent tool, Explore/read-only agents, Claude Code transcript paths), with pstack's MIT notice:

| Skill | Use |
|---|---|
| `how`, `why`, `teach` | understanding code: for the owner in any session, for the orchestrator's Understand step (`why` before changing code another team owns), and `teach` feeds the page's "How it works now" |
| `verify-app` template + create/maintain | section 4 |
| `blast-radius` | the Risk section, with its 1–5 confidence ladder per risk (said so / pointed at code / walked through / ran it / reproduced in the app) |
| `technical-writing` + `unslop` | every page, PR body and owner message. **Exception:** emoji allowed only as fixed status markers with a defined meaning (🔴🟡🟢, ✅/❌); banned elsewhere |
| decision log (from `show-me-your-work`) | append-only rows (time, phase, decision, why, evidence, result) written by a small Node script; feeds "decisions made without you". The Cursor-specific transcript audit and cross-vendor review are dropped |

### 14. Principles

The plugin ships pstack's 24 principles (owner's decision): one **index** skill listing each principle with a trigger saying when it applies, plus one short skill per principle with the full rule and its test. Four are thin in pstack (exhaust-the-design-space, migrate-callers-then-delete-legacy-apis, guard-the-context-window, encode-lessons-in-structure) and get filled out.

**Who carries which** (each agent's prompt holds the index for its role; it reads a principle in full when the trigger matches):

| Group | Principles | Agents |
|---|---|---|
| Everyone | prove-it-works · test-behavior-not-implementation · fix-root-causes · sequence-verifiable-units · laziness-protocol · subtract-before-you-add · encode-lessons-in-structure | all |
| Shaping code | foundational-thinking · model-the-domain · boundary-discipline · type-system-discipline · minimize-reader-load · redesign-from-first-principles · migrate-callers-then-delete-legacy-apis · make-operations-idempotent · separate-before-serializing-shared-state | orchestrator, implementer, reviewer |
| Stuck or measuring | attack-the-premise · explain-the-number · build-the-lever · outcome-oriented-execution | orchestrator, implementer |
| Product and UX | experience-first · exhaust-the-design-space | orchestrator, `/refine` |
| Running agents | guard-the-context-window · never-block-on-the-human (irreversible actions still ask) | orchestrator |

**Naming rule** (from pstack): every decision the orchestrator makes and every 🔴/🟡 the reviewer raises names the principle that shaped it and the specific choice it changed, citing only principles read in full that session. A reviewer finding still needs its proof (section 16); the principle explains why it matters. The decision log gains a `principle` column, so "Decisions made without you" on the proof page reads e.g. "Kept refunds in the payments module, not a new service. Subtract before you add: no new layer until a second caller needs it."

### 15. Refining tickets (`/refine`)

Not every ticket arrives decided. A plugin skill, usable in any session on any device (no orchestrator needed), turns one into a **ready ticket**. Three ways in:

- `/refine "an idea"`: a conversation with the owner (what it's for, what done looks like, out of scope), one question at a time, playing back understanding as it goes. Ends in a written ticket.
- `/refine <KEY-123>`: fetches the ticket from the repo's tracker (named in the kit's project file) and refines it.
- `/refine` with a pasted ticket (the usual case at work): refines the pasted text.

A **checkable AC** gives a clear yes/no with no judgment call: a starting point, an action, and a result that can be seen or measured (the exact message, status, number or time limit). "Handle partial refunds" becomes "Refunding £20 of a £50 payment leaves £30 refundable, shown on the payment page". Where an AC can't be made checkable without guessing (e.g. "should be fast"), `/refine` asks instead of picking a number.

For tickets that already have ACs, refinement turns each AC into a checkable item and surfaces gaps (unhappy paths, limits, vague words like "fast") as questions for the ticket's owner. It never invents answers.

A **ready ticket** has: goal and why; ACs in plain words, each checkable and tagged `unit|web|api|db|owner`; out of scope; no open product questions. These ACs become the brief's checklist, the acceptance steps, and the ticks on the proof page.

**Where the result goes:** saved to `<notes>/runs/<ticket>-<slug>/refined.md` for the orchestrator. **Writing back to the ticket is draft-then-post** (owner's decision): the skill drafts a comment with the checkable ACs and open questions (or, for a new idea, the whole ticket), shows it, and posts only after the owner approves it or their edits. It posts through the tracker named in the kit's project file (e.g. the Atlassian MCP server). *(Call made for the owner.)* If the tracker isn't reachable from that machine (common for a pasted work ticket), the approved draft is given as paste-ready text instead.

**The orchestrator only starts ready tickets.** If one isn't ready, it runs the same refinement with the owner first instead of guessing. `/refine` carries its own conversation rules: one question at a time, play back understanding as it goes, restate the goal (pstack's `in-your-own-words`).

### 16. Changes to the agents

- **Orchestrator:** runs `how`/`why` in Understand; checklist items tagged `unit|web|api|db|owner` plus the acceptance feature folders touched; a **bug-ticket path** (reproduce first; a failing test or acceptance case committed before the fix; before/after on the page); publishes the page, generates the PR body, owns re-verification (section 12); logs decisions to the decision log; board shows set-aside count.
- **Implementer:** tests describe behaviour (a test must fail if the behaviour breaks and pass if only internals change; derive expected values from the requirement); bug fixes land the failing test first; never edits `acceptance/`.
- **Reviewer:** a 🔴/🟡 finding must include a command or concrete trace that shows the failure; findings without one drop to 🟢. Checks tests against the behaviour rule above.
- **Verifier:** section 3.
- Each carries the principles index for its role (section 14).

### 17. Migrating from the current setup

Today the kit is copied into each repo by `install.mjs`: `.claude/agents/` (4 agents), `.claude/hooks/` (guards, stop gate, `guard-config.json`), `.claude/settings.json` (hook wiring, `modelSettings`, `.env` deny rules, a conflicting workflow plugin switched off), `scripts/verify.mjs`, `scripts/worktree.mjs`, the `verify` / `verify:full` / `wt` npm scripts, the CLAUDE.md workflow section, and the notes folder (`docs/agents/`: board, briefs, ledgers, mockups). EvoCore is the known install; its copy is the "live copy" and has local fixes of its own.

**Old and new run side by side.** Because plugin hooks do nothing without `.claude/orchestrator-kit.json`, and a project's own agents take precedence over plugin agents with the same name (to be confirmed by the first build step), a repo still on the old copy keeps working exactly as today after the plugin is installed on that machine. Repos are migrated one at a time, whenever convenient; nothing forces a big-bang switch.

**Order of work**
1. **The kit repo itself.** Restructure into the marketplace/plugin layout; `template/` and `install.mjs` are retired (the installer's job moves into `/kit-init` and `/kit-migrate`). Existing hook tests move with the hooks. README rewritten (install per device, set up or migrate per repo).
2. **Each device:** install the plugin, run machine setup (section 1).
3. **Each repo:** run `/kit-migrate` (below).

**`/kit-migrate`** (a plugin skill; `/kit-init` hands over to it when it finds an old install):

1. **Check nothing is in flight.** It stops if any ticket worktree exists (`wt list`) and asks the owner to finish or park those tickets first. Open PRs made under the old setup are recorded in the new config as `legacy` so the new gates (section 11) don't block pushes to them; they finish under the old rules.
2. **Find local changes worth keeping.** Diff each old kit file in the repo against the kit version it came from. List every local change in plain words, each with a recommendation: *bring into the plugin* (a fix every repo should get; becomes a kit change first), *keep as repo config* (a project-specific value; moves into `.claude/orchestrator-kit.json` or the verification guide), or *drop* (already covered by the new design). The owner approves the list before anything is deleted. This matters most for EvoCore, whose copy has had fixes made in it first.
3. **Convert the config.** `guard-config.json` → `.claude/orchestrator-kit.json`, same keys and values, plus the new ones (just-for-me / whole-repo mode, `legacy` PRs).
4. **Remove the old copies:** the 4 agents, the hook scripts, the hook wiring and `modelSettings` from `.claude/settings.json` (now in the plugin and machine setup), `scripts/worktree.mjs` and the `wt` npm script (now in the plugin). Kept: `scripts/verify.mjs` and its npm scripts, the `.env` deny rules, and the conflicting-plugins setting (moved to `settings.local.json` in just-for-me mode).
5. **Move the workflow facts out of CLAUDE.md.** Every filled-in value from the old CLAUDE.md workflow section is carried into the kit's project file or the verification guide (section 1). The skill then *offers* to remove the old section from CLAUDE.md, showing the exact diff; in a shared repo that edit reaches everyone's Claude, so it only happens on the owner's yes (and in a shared repo, in a PR the team can see). If the owner says no, the old section stays and the kit simply doesn't rely on it.
6. **Add what's new:** `acceptance/`, Playwright, the verification guide (written and proved with a real run, section 4).
7. **Keep the notes folder as is.** Board, briefs, ledgers and mockups carry over untouched; old ledgers simply have no decision-log rows.
8. **Check it works** with a scripted self-test (`kit doctor`): plugin agents are the ones in use (no stale project copies); the orchestrator guard blocks an edit outside the notes folder; the command guard blocks a push to a protected branch; the implementer stop gate runs verify; the acceptance library runs; the verification guide's health check passes. Results shown to the owner.
9. **Land it** as one commit on a branch and a PR (marked `legacy`, so it isn't gated on evidence it can't have). The first ticket after merging is the real test of the new flow.

**Rolling back:** revert the migration PR. The old copies come back, the new config file disappears, and with it every plugin hook goes quiet in that repo. The plugin can stay installed on the machine.

**Other machines:** after a repo is migrated, any device working in it needs the plugin installed and machine setup run; until then, the orchestrator agent isn't found there. `kit doctor` says so.

## Constraints

- Claude Code v2.1.295+ (fail-closed hooks), git 2.31+, Node. Repos are npm-based.
- One Playwright MCP browser per session.
- Local environments hold only made-up data.
- Artifacts are private by default; whether the owner's org allows org-wide sharing is unconfirmed.
- Plugins can't set `modelSettings` or permissions (docs don't list a plugin settings file), hence machine setup.
- Hooks: fail closed in kit repos, tested in `tests/hooks.test.mjs`.

## First step of the build: plugin behaviour (done 2026-11-29)

Checked with a throwaway plugin loaded through `--plugin-dir` (Claude Code 2.1.332), whose hooks logged their raw input: one repo without project agents, one with its own `.claude/agents/orchestrator.md`.

| Question | Answer | Evidence |
|---|---|---|
| (a) `agent_type` for a plugin agent | **Namespaced**: `kitprobe:orchestrator` for the `--agent` main session, `kitprobe:implementer` for the subagent | PreToolUse logs |
| (b) Does a project agent override the plugin's? | **Yes.** In the repo with its own `orchestrator.md`, `--agent orchestrator` ran the project copy (`agent_type: "orchestrator"`, bare). `--agent kitprobe:orchestrator` still reached the plugin's | replies `PROJECT-ORCH` vs `PLUGIN-ORCH` |
| (c) `agent_id` in the main session | **Absent**; present for subagents | PreToolUse logs |
| (d) `--agent orchestrator` finds the plugin agent by bare name | **Yes**, when no project agent has that name | reply `PLUGIN-ORCH` |
| (e) SubagentStop matcher `implementer` | **Doesn't match** `kitprobe:implementer`. `kitprobe:implementer` and `^(kitprobe:)?implementer$` both do | only the `stop-ns`, `stop-regex` and catch-all hooks fired |

What this means for the build:
- Agent checks in the hooks compare against `<plugin>:<agent>`; matchers in `hooks.json` use the namespaced name.
- **Plugin hooks also fired in the repo running the project's own orchestrator.** So the rule that every plugin hook does nothing without `.claude/orchestrator-kit.json` (section 1) is what makes old and new safe side by side (section 17); it is required, not a nicety.
- Project copies win over the plugin by bare name, so `/kit-migrate` must remove them (as planned), and `kit doctor` can tell which is in use from the namespaced `agent_type`.
- Not checked: a marketplace install (vs `--plugin-dir`). Naming is expected to be the same; `kit doctor` confirms it on real installs.

## Left to the builder

Plugin and skill names; exact `evidence.json` schema; page template structure and styling; how the recording banner is drawn; video format and compression (Playwright records webm); how the gates find a ticket's evidence from a `gh pr create` or `git push` line; whether gates live in the command guard or a sibling hook; how `/kit-migrate` works out which kit version an old copy came from; tests for new hooks and scripts.

## Later (not in this round)

- **Invariants for critical areas** (important for systems that move money): the kit's project file lists critical areas (payment lifecycle, ledger, webhooks, idempotency) and their rules in plain words; tickets touching them get `invariant` items checked by property-based tests (many random event orders) and race tests (two requests at the same moment against the local DB), with a "we broke it on purpose" demo on the page.
- **Formal verification** on top, for the core payment state machine: a model (e.g. TLA+) checking every ordering, kept in sync with the code, with a deliberately broken variant shown to be caught.
- **Masking** in screenshots, video and API/DB cards (Playwright screenshot masks, CSS blur on `data-sensitive`, field-name redaction), if local data ever stops being fake.
- A cross-ticket catch-up page built from the board.
