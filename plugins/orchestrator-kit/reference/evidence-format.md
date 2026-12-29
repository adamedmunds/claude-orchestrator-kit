# `evidence.json`: format 1

One file per ticket, at `<notes folder>/runs/<ticket>-<slug>/evidence/evidence.json` in the main checkout, next to the screenshots and videos it points at. The verifier writes it; the orchestrator regenerates it when it re-verifies. The proof page, the PR body and the PR gates read it, and nothing else is trusted: a check that isn't in this file didn't happen.

Check a file with `orchestrator-kit-evidence check '<file>'`, and whether it is enough to open or update a PR at a commit with `orchestrator-kit-evidence ready '<file>' --head '<sha>'`. This page is printed by `orchestrator-kit-evidence format`.

## Rules for the whole file

- **Every key is listed below**; any other key is an error (so a typo can't hide a field). Keys marked *optional* may be left out; the others are required, with `null` where the text says so.
- **Commits** are full SHAs (40 or 64 lowercase hex characters), never short ones or branch names.
- **Times** are UTC ISO 8601, e.g. `2026-11-30T14:05:09Z` (milliseconds allowed).
- **Paths inside the evidence folder** (screenshots, videos, results files, diagrams) are relative to the folder holding `evidence.json`, with forward slashes, no `..`, and no URL scheme (`javascript:`, `data:`, `https:`): `videos/refund-a-payment.webm`. The proof page is published with these files at the same paths.
- **Paths in the repo** (`spec`, a test's `file`) are relative to the repo root, forward slashes, no `..`: `acceptance/refunds/refund.spec.ts`.
- Text is plain words for a reader who doesn't know the kit (design: anti-goals). Markdown is not rendered except in `releaseNotes`.

## Top level

| Key | Type | Meaning |
|---|---|---|
| `format` | `1` | This format's version. |
| `ticket` | string | Ticket key, e.g. `ABC-123`. |
| `title` | string | Ticket title in plain words. |
| `branch` | string | The ticket branch. |
| `base` | string | The branch it builds on (`main`, or an epic branch). |
| `commit` | SHA | The commit this evidence covers: the ticket worktree's HEAD when it was written. |
| `generatedAt` | time | When this file was written. |
| `pr` | integer or `null` | PR number once the PR is open. |
| `pageUrl` | string or `null` | The proof page's URL once published (`https://…`), or `null` (not published, or published to the notes folder). |
| `summary` | object | See **Summary**. |
| `releaseNotes` | string or `null` | What the project file says a PR's release notes must cover, written for this ticket; `null` when the project needs none. |
| `checklist` | array | The done-checklist, one entry per item, in the brief's order. At least one. See **Checklist items**. |
| `changedCases` | object or `null` | Changes to existing acceptance cases. `null` only before the changed-cases check has run. See **Changed cases**. |
| `testsFailBefore` | object or `null` | The tests-fail-before check. `null` only before it has run; when the ticket adds or changes no unit or integration tests, it is an object with `tests: []`, so the check is still pinned to a commit. See **Tests that prove it**. |
| `library` | object or `null` | The last run of the whole acceptance library. `null` until it has run, and always in a repo with no library (`"acceptance": false` in its kit config). See **Library**. |
| `decisions` | array | Rows from the ticket's decision log (`decisions.tsv`), oldest first. May be empty. |
| `review` | object or `null` | Code review summary; `null` before review. |
| `risk` | array | Blast-radius risks. May be empty. |
| `howItWorks` | object or `null` | *Optional.* Step-by-step diagrams, only for tickets that change how something works. |
| `followUps` | array | *Optional.* Follow-up and fix tickets, drafted or filed. |

## Summary

`{ "what": "...", "why": "...", "scope": "...", "outOfScope": "...", "tradeoffs": "..." }`

All strings. `what` and `why` must be non-empty; the others may be `""`, and an empty one is left off the page and the PR body.

## Checklist items

```json
{
  "id": "AC2",
  "text": "Refunding £20 of a £50 payment leaves £30 refundable, shown on the payment page",
  "kind": "web",
  "status": "PASS",
  "checkedAt": "3f9c…",
  "note": "Refunded £20 from the payment page; it then showed £30 refundable.",
  "evidence": [ … ]
}
```

| Key | Type | Meaning |
|---|---|---|
| `id` | string | Unique in the file; the brief's item id (`AC2`). |
| `text` | string | The item as the brief words it. |
| `kind` | `unit` \| `web` \| `api` \| `db` \| `owner` | How it is checked: a unit/integration test, the website (acceptance script on video), the API, a read-only database query, or by the owner. An `owner` item's status is `OWNER CHECK` or `OWNER CONFIRMED`; every other kind's is `PASS` or `FAIL`. |
| `status` | `PASS` \| `FAIL` \| `OWNER CHECK` \| `OWNER CONFIRMED` | See below. |
| `checkedAt` | SHA or `null` | The commit it was checked at. Required (a SHA) for `PASS` and `FAIL`; `null` or a SHA otherwise. |
| `note` | string | *Optional.* What was done and seen, in a sentence or two. For a `FAIL`, what was expected and what happened. |
| `evidence` | array | The evidence entries (below). |
| `owner` | object | *Optional, and only for the `OWNER …` statuses.* See below. |

**Statuses**
- `PASS`: checked at `checkedAt` and it did what the item says. Needs at least one evidence entry, and none that says otherwise: every `acceptance` entry's `status` is `passed` and every `query` entry's `output` meets its `expect`. A `unit` item needs a `test` entry, an `api` item an `acceptance` entry (the library, through Playwright's request API) and a `db` item a `query` entry, so the orchestrator can re-run them. A `web` item may rest on `manual` entries (the browser tools fallback), which only the verifier can redo.
- `FAIL`: checked at `checkedAt` and it didn't. Needs a `note` or at least one evidence entry.
- `OWNER CHECK`: only the owner can check it (the project file lists what only the owner can check). It holds a PR back unless the owner said explicitly to check it later, recorded in `owner`.
- `OWNER CONFIRMED`: the owner checked it. Needs `owner.note`, `owner.confirmedAt` (the commit they checked) and `owner.confirmedOn` (when). A confirmation carries over to later commits; the page says when it is older than `commit`, and the orchestrator asks again only if a later change touched what was confirmed.

**`owner`**: on an `OWNER CHECK` the owner deferred, `{ "deferred": true, "note": "what they said", "deferredOn": "<time>" }` (left out until they defer it); `{ "note": "...", "confirmedAt": "<SHA>", "confirmedOn": "<time>" }` on an `OWNER CONFIRMED`. No other keys.

### Evidence entries

Each has a `type`. The page shows them in the order given.

| `type` | Keys | Re-run by the orchestrator? |
|---|---|---|
| `acceptance` | `spec` (repo path), `test` (test title), `titlePath` (the test's `titlePath` as `acceptance-results.json` has it: the spec file relative to `acceptance/`, any `describe` titles, then the test title; a re-run finds exactly this test by it), `step` (the `ac()` label), `status` (`passed` \| `failed` \| `interrupted`), `video` (evidence path or `null`), `startMs`, `endMs` (step times in the video, ms, `endMs` may be `null`), `results` (*optional*: evidence path of the copied `acceptance-results.json`) | yes: re-runs the spec |
| `test` | `file` (repo path), `name` (full test name) | yes: through the tests-fail-before check and the test command |
| `query` | `command` (the exact read-only command run, query included, as the verification guide gives it), `output` (what it printed, trimmed), `expect`: `{ "contains": ["…"] }` (every string must appear in the output) or `{ "equals": "…" }` (the trimmed output) | yes: runs `command` and checks `expect` |
| `request` | `method`, `url`, `status` (HTTP status, integer), `takenAt` (SHA), `request` and `response` (*optional*: body excerpts, strings) | no |
| `screenshot` | `path` (evidence path), `caption`, `takenAt` (SHA) | no |
| `file` | `path` (evidence path), `caption`, `takenAt` (SHA): any other file, such as a downloaded CSV or a log | no |
| `manual` | `text`: what was done by hand or through the browser tools, and what was seen; `takenAt` (SHA) | no: sends the verifier back |

`takenAt` is the commit an entry that can't be re-run was made at. A re-run moves an item's `checkedAt` on but leaves these entries as they were, so the page marks any whose `takenAt` isn't the item's `checkedAt` as taken at an earlier commit.

A `query` entry's `command` is re-run unattended by the orchestrator: it must be the verification guide's read-only database command, never one that writes.

An item **needs the verifier again** on re-verification when it has a `manual` entry, or has no `acceptance`, `test` or `query` entry. `api` items always go through the acceptance library (Playwright's request API), so they re-run as `acceptance` entries; a `request` entry alongside shows the call.

## Changed cases

The diff of `acceptance/` against `origin/<base>`, made by the changed-cases check, not by hand.

```json
{
  "commit": "<SHA the diff was taken at>",
  "baseCommit": "<SHA of the merge base of origin/<base> and the commit: what the diff is against>",
  "flagged": [
    { "file": "acceptance/refunds/refund.spec.ts", "test": "refund a payment", "change": "assertion-changed",
      "old": "await expect(page.getByText('Refunded')).toBeVisible();",
      "new": "await expect(page.getByText('Refund issued')).toBeVisible();",
      "reason": "AC 3 renames the confirmation message." }
  ],
  "maintenance": [
    { "file": "acceptance/refunds/refund.spec.ts", "test": "refund a payment", "summary": "button found by its label instead of a test id" }
  ]
}
```

- `change` is one of `step-renamed`, `assertion-changed`, `step-removed`, `case-removed`, `case-renamed`. `old` and `new` are strings or `null` (`new` is `null` for a removal).
- `reason` is the verifier's one line on why the agreed behaviour changed; `null` until written. A PR can't open while one is `null` or empty.
- `test` is `null` when the change is outside any one test (say, a whole file removed).
- `maintenance` entries: `file`, `test` (string or `null`), `summary`. Changes to how a check gets somewhere (locators, navigation, waits), folded away on the page.

## Tests that prove it

The tests-fail-before check: the branch's new and changed test files run against the base.

```json
{
  "commit": "<SHA the test files came from>",
  "baseCommit": "<SHA they were run against: the merge base of origin/<base> and the commit>",
  "command": "npx vitest run <file> --reporter=json --outputFile=<report>",
  "tests": [
    { "file": "src/refunds.test.ts", "name": "refunds > leaves the rest refundable", "bucket": "failed-on-base", "excerpt": "expected 30 to equal 50" }
  ]
}
```

`bucket` is one of:
- `failed-on-base`: an assertion failed on the base, so the test proves the change;
- `could-not-run-on-base`: the test errored before reaching its assertions on the base (the code it tests is new, or the file couldn't load), which proves less;
- `passed-on-base`: it passes without the change: fine for a refactor, a warning for a feature.

`excerpt` is the line or two of output that put it in its bucket (`""` for `passed-on-base`).

## Library

The last run of the whole acceptance library (`orchestrator-kit-reverify --whole-library`), with failures outside this ticket's checklist re-run 3 times on the branch and on the base.

```json
{
  "commit": "<SHA the library ran at>",
  "baseCommit": "<SHA the base app was running for the re-runs, or null if nothing was re-run>",
  "ranAt": "<time>",
  "total": 42, "passed": 40, "failed": 2, "ticketFailed": 0,
  "brokeIt": [],
  "alreadyBroken": [ { "file": "acceptance/export/csv.spec.ts", "test": "exports a CSV", "branch": { "passed": 0, "runs": 3 }, "base": { "passed": 0, "runs": 3 }, "fixTicket": "ABC-140" } ],
  "unreliable": [ { "file": "acceptance/search/live.spec.ts", "test": "results update as you type", "branch": { "passed": 2, "runs": 3 }, "base": { "passed": 3, "runs": 3 }, "fixTicket": null } ],
  "setAside": 3
}
```

- `total`, `passed`, `failed`: counts from the run, leaving out cases already tagged `@flaky` before it (cases found unreliable in this run are counted). `passed + failed` is at most `total` (the rest were skipped by their specs). A case that never ran because a `beforeAll`, or an earlier case in its serial group, failed counts by its re-runs on the branch: passed when it passes every one, skipped when its spec skips it, and otherwise failed, and sorted like any failure. One of the ticket's own that never ran is always a failure.
- `ticketFailed`: how many of the failures were this ticket's own cases (tagged with its key); they show as the checklist items' FAILs.
- Every failure gets sorted: `ticketFailed` plus the lengths of `brokeIt`, `alreadyBroken` and `unreliable` is at most `failed`. While it is less, some failures haven't been re-run against the base, and a PR can't open.
- `brokeIt`: passes on the base, fails on the branch: this ticket broke it, and a PR can't open while this has entries. The one exception is a case with `base: null`, which wasn't compared with the base (below): it fails on the branch and counts as this ticket's, until the owner overrides it.
- `alreadyBroken`: fails on the base too. `unreliable`: passed sometimes, on either side; tagged `@flaky`.
- Each case: `file`, `test`, `branch` and `base` (`{ "passed": n, "runs": n }`, or `null` for a side that wasn't run), `fixTicket` (ticket key, or `null` while it's only drafted in `followUps`), and `override` (*optional*, below).
- `setAside`: how many cases in the whole library are tagged `@flaky`, this ticket's and older ones. The page always shows it.
- **Failures that couldn't be compared.** A run can't be compared with the base for a ticket holding the migration slot (unless the verification guide gives a separate base database), without a base app (`--base-url none`), or when the command can't tell the base app from the branch's. Then every outside failure goes in `brokeIt` with `base: null`, and `baseCommit` is `null`: such a run sorted nothing. A run either compared or didn't, for every failure, and anything else is an error: with `baseCommit` `null`, `alreadyBroken` and `unreliable` are empty and every `brokeIt` case has `base: null`; with `baseCommit` set, no case in any list has `base: null`. The page and the PR body then say nothing could be compared, instead of showing the rows with counts.

**`override`**: the owner's word that a failure that couldn't be compared isn't this ticket's: `{ "note": "what they said", "givenAt": "<SHA>", "givenOn": "<time>" }`, as an `OWNER CONFIRMED` item records its `owner`. `givenAt` is the commit of the library run the owner was shown; `givenOn` is when they said it. No other keys.
- Only on a `brokeIt` case with `base: null`. On a case that was compared (it passes on the base and fails on the branch, so this ticket broke it), or in `alreadyBroken` or `unreliable`, it is an error.
- An overridden case doesn't hold a PR back. The proof page shows it on the case ("Owner: not this ticket", the owner's words, the commit it was given at, when, and the run it is on now), and so does the PR body's line about the library.
- It is recorded only on the owner's word: the orchestrator writes it in the draft's `overrides` (`orchestrator-kit-evidence draft-format`), and the build puts it on the case. Nothing checks that the owner said it; that is a rule for the agents, as for `OWNER CONFIRMED`.
- The draft is its only source. It is never carried over from an earlier `evidence.json` or taken from `library.json`, so the owner takes it back by the orchestrator removing it from the draft, and nothing comes back on its own.
- The build applies it only to a case that fails in the library run being built and couldn't be compared, with `givenAt` that run's commit or a commit before it on the ticket's own branch: after where the branch leaves its base, and still in its history (git is asked). A `givenAt` on the base, or one a rebase or amend has left behind, is refused: the owner's answer was for another run, so the orchestrator takes the entry out and asks again. Anything else is refused: a case that passed, was compared, or was sorted as already broken or unreliable, or that isn't in the run. So an override kept in the draft holds across later runs only while its case keeps failing without a comparison; once it lapses, the orchestrator takes it out, and if the case fails again the owner is asked again. Why: the owner's reason is about the case (another team's page, an outage), not about a commit, so a run that changes nothing about the case shouldn't make them repeat it; but a run where the case passed or could be compared is new information, and the owner's word given before it shouldn't quietly return.
- **Limit:** an override lapses only through a build. A library run whose build is refused, or that is never built, leaves the draft entry where it was; the evidence keeps the last build's library and override until a build succeeds. The orchestrator must act on the refusal (take the entry out, tell the owner) for the lapse to take effect.

## Decisions, review, risk

- `decisions[]`: `{ "ts", "phase", "decision", "why", "principle", "evidence", "result" }`, all strings, as in the decision log (`ts` is its time).
- `review`: `{ "rounds": n, "fixed": [ { "severity": "red" | "yellow", "summary": "...", "principle": "..." } ], "notes": ["..."] }`. `fixed` holds the 🔴 (`red`) and 🟡 (`yellow`) findings that were fixed; `notes` the 🟢 ones left open. `principle` is *optional*.
- `risk[]`: `{ "risk": "...", "confidence": 1-5, "evidence": "..." }`, the blast-radius ladder: 1 said so, 2 pointed at code, 3 walked through, 4 ran it, 5 reproduced in the app.

## How it works now (optional)

`{ "title": "...", "steps": [ { "caption": "...", "image": "<evidence path>" | null, "text": "..." } ] }`, at least one step. Each step builds on the last; `image` is usually an SVG in the evidence folder.

## Follow-ups (optional)

`[ { "title": "...", "kind": "fix" | "follow-up", "status": "draft" | "approved" | "posted", "key": "<ticket key>" | null, "url": "https://…" | null } ]`. Fix tickets from the library (`alreadyBroken`, `unreliable`) are drafted here and filed only once the owner approves.

## Ready for a PR

`orchestrator-kit-evidence ready` (and the PR gates) say a file is enough to open or update a PR at commit `<head>` when:

1. the file is valid (everything above);
2. `commit` is `<head>`;
3. every item is `PASS` checked at `<head>`, `OWNER CONFIRMED` (at any commit), or `OWNER CHECK` with `owner.deferred`;
4. `changedCases` is present, taken at `<head>`, and every flagged change has a reason;
5. `testsFailBefore` is present and was run with the test files from `<head>` (`tests: []` when there are none);
6. `library` is present, every case in its `brokeIt` is one that couldn't be compared (`base: null`) and that the owner overrode (none that was compared, and none without an `override`), `ticketFailed` is 0, and every failure is sorted (it may have run at an earlier commit: the whole library re-runs before the PR opens and again only when a base merge touches the ticket's areas). In a repo whose kit config says `"acceptance": false`, a `null` `library` is enough; a run that is there is still judged.

It lists everything that falls short, not just the first.

The file can't show that its checklist is the whole of the brief's: an item left out is simply missing. So the PR gates (the command guard) also compare the checklist ids against the ticket's brief (`<notes folder>/runs/<ticket>-<slug>/brief.md`, the list under its `Done checklist` heading).

The gates add two rules of their own. **Opening a PR** (`gh pr create`) needs the whole library to have run at `<head>` itself, and origin's copy of the branch to be at `<head>`. **Pushing to a branch with an open PR** accepts a library run at `<head>` or a commit before it on the branch (owner's decision, 2026-11-30: a review fix needn't re-run the whole library). Both quote the text they take from this file in their messages, since an agent wrote it. `ready` checks neither. In a repo whose kit config says `"acceptance": false`, neither needs a library run; every other rule holds.

That config is the main checkout's, never the ticket branch's own copy, so a branch can't waive its own check. `ready` finds it from the folder the evidence file is in; without one, or with one it can't read, the library is needed.
