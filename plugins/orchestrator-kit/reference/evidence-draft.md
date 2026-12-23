# The evidence draft

The verifier doesn't write `evidence.json` by hand. It writes a **draft**: the part only it knows, as JSON. Then `orchestrator-kit-evidence build` adds everything a script can make and writes `evidence.json`. This page is printed by `orchestrator-kit-evidence draft-format`; `orchestrator-kit-evidence format` prints the finished file's format, which the draft follows wherever this page doesn't say otherwise.

Keep the draft next to the evidence, as `draft.json` in the ticket's evidence folder, and update it as you check items. Each build replaces `evidence.json` completely, so the draft must always hold every item.

## What the build fills in

- `format`, `branch` (the worktree's branch), `commit` (the worktree's HEAD) and `generatedAt`.
- `checkedAt` on every `PASS` and `FAIL` item: the worktree's HEAD.
- `takenAt` on every `request`, `screenshot`, `file` and `manual` entry that doesn't have one: the worktree's HEAD for a new entry. An entry that is the same observation as in the `evidence.json` already there (the same screenshot or file path, the same words, the same request and response) keeps the commit it was made at, so a rebuild never passes an old screenshot off as new; a file copied in with `from` that differs from the one there is new. Give `takenAt` yourself only for an entry made at an earlier commit that still stands.
- **Acceptance entries**, from the `acceptance-results.json` files under `--acceptance` (the library's `acceptance/.results` folder). Only tests tagged with the ticket (`@ABC-123`) are read, and each must have run at the worktree's HEAD with nothing uncommitted (the acceptance helper records both in the results file). Each `ac()` step goes on the item its label names: the label's text before the first colon is the item id, so `AC 2: the refund shows as issued` goes on `AC2` (spaces, hyphens and case don't matter). One step covers one item: a step whose label names no id (`Sign in: ...`, `AC 1 and AC 2: ...`, or no colon) is left out and listed on stderr. Each test's video (a `.webm` in the results folder) and results file are copied into the evidence folder as `videos/<name>.webm` and `results/<name>.json`; an item's acceptance entries come before its other entries.
- `testsFailBefore`, `changedCases` and `library`, from the files `prove-tests`, `changed-cases` and `classify-library` wrote (`--tests-fail-before`, `--changed-cases`, `--library`). Left out, the section is `null`. The owner's overrides go on the library's cases from the draft's `overrides` (below), never from the library file.

**The order.** Every run of the acceptance library empties `acceptance/.results/` and rewrites `report.json`, so: (1) commit your `acceptance/` changes, then restart the ticket's app from the worktree; (2) run the whole library, with no filter; (3) classify that run's `report.json` straight away, writing `library.json` to the evidence folder (`orchestrator-kit-classify-library ... --out '<evidence folder>/library.json'`; it refuses a report that isn't the whole library as committed); (4) build, with `--acceptance` pointing at the same run's results and `--app-url` at the app it ran against, still running. If you change `acceptance/` after step 3 (tagging cases `@flaky`, say), the library no longer ran at the tip, and the PR gate needs it there: commit the change, restart the app, run the whole library and classify it again, then build. Do that at most once more; if it still needs changes, say so in your report.
- `decisions`, from the ticket's decision log (`--decisions`, the `decisions.tsv` that `orchestrator-kit-log-decision` writes).

## The draft's keys

| Key | Required? | Meaning |
|---|---|---|
| `ticket` | yes | The ticket key, e.g. `ABC-123`. Its tag (`@ABC-123`) picks the acceptance results. |
| `title` | yes | The ticket title in plain words. |
| `base` | yes | The branch it builds on (`main`, or an epic branch). |
| `summary` | yes | `{ "what", "why", "scope", "outOfScope", "tradeoffs" }`, as in the format. |
| `checklist` | yes | One entry per checklist item, in the brief's order (below). |
| `releaseNotes` | no | As in the format; `null` when left out. |
| `reasons` | no | One line per flagged change to an existing acceptance case (below). |
| `overrides` | no | The owner's word that a library failure that couldn't be compared isn't this ticket's (below). The orchestrator's part. |
| `review`, `risk`, `howItWorks`, `followUps` | no | As in the format. `review` is `null` and `risk` is `[]` when left out. |
| `pr`, `pageUrl` | no | As in the format. Left out, the values in the `evidence.json` already there are kept (or `null`). |

Any other key is an error, so a typo can't hide a field.

### Checklist items

`{ "id", "text", "kind", "status", "note", "evidence", "owner" }`: as in the format, without `checkedAt` (the build sets it). `note`, `evidence` (default `[]`) and `owner` may be left out.

- `status` is what you found: `PASS` or `FAIL` for `unit`, `web`, `api` and `db` items, `OWNER CHECK` for `owner` items. A `PASS` must agree with its evidence: an item whose acceptance step failed can't be `PASS`, and nor can one whose test failed later on, or failed on an earlier attempt (the build refuses).
- A `web` or `api` item marked `PASS` needs an acceptance step named after it. An `api` item is checked in the library through Playwright's request API: in the example below, `AC2` rests on the step `AC 2: no reason answers 400`, and its `request` entry only shows the call. A `web` item checked through the browser tools instead (the fallback) needs a `manual` entry saying what was done and seen.
- Leave an owner item at `OWNER CHECK`, with no `owner`. When the `evidence.json` already there says the owner confirmed it, or said it can wait, the build keeps that, as long as the item's id, text and kind are unchanged; if the text or kind changed, it is `OWNER CHECK` again and the build says so. Give `owner` only to record the owner's word yourself.

### Evidence entries

Write only the entries a script can't make. Each is as in the format, without `takenAt` (unless it is from an earlier commit):

| `type` | Keys |
|---|---|
| `test` | `file`, `name`: the unit or integration test that proves a `unit` item |
| `query` | `command`, `output`, `expect`: the read-only query that proves a `db` item, as the verification guide gives it |
| `request` | `method`, `url`, `status`, and optionally `request`, `response` |
| `screenshot`, `file` | `path` (in the evidence folder, e.g. `screenshots/ac1-list.png`), `caption`, and optionally `from` |
| `manual` | `text`: what was done by hand or through the browser tools, and what was seen |

A `screenshot` or `file` must already be at `path` in the evidence folder, or have `from`, the absolute path of a file for the build to copy there (a screenshot under `acceptance/.results`, say). Either way it must be a plain file, not a link, and a screenshot must be `.png`, `.jpg` or `.jpeg`. There are no `acceptance` entries in a draft: they come from the results files.

### Reasons for flagged changes

`changed-cases` flags each change to agreed behaviour in an existing acceptance case. Give each one a reason:

`{ "file": "acceptance/refunds/refund.spec.ts", "test": "issue a refund", "change": "assertion-changed", "reason": "AC 1 adds the reason to each line of the list." }`

`file`, `test` (or `null`) and `change` are copied from the flagged entry; add `old` (copied too) when one test has two flagged changes of the same kind. A reason the last build had for exactly the same change is kept when the draft doesn't give one.

### The owner's overrides

When `classify-library` can't compare against the base (the ticket holds the migration slot, there's no base app, or it can't tell the base app from the branch's), every failure outside the ticket's own cases goes in the library's `brokeIt` with `base: null`, and holds the PR back. Only the owner can say such a failure isn't this ticket's. The orchestrator shows them each one and why it couldn't be compared, and records their answer here only when they say so, in their words:

`{ "file": "acceptance/payments/list.spec.ts", "test": "lists payments", "note": "The payments list is the payments team's; it broke in their release on Friday.", "givenAt": "<the commit in the library.json they were shown>", "givenOn": "2026-11-30T14:05:09Z" }`

`file` and `test` are copied from the case in `library.json`. `note`, `givenAt` and `givenOn` are as the format's `override`: what the owner said, the commit of the library run they were shown, and when they said it. Each case once. Never write one the owner didn't give.

The draft is an override's only record: nothing is carried over from the `evidence.json` already there, and the library file's own `override`s are never taken. Keep the entry while it holds. To take it back, remove it and build (or re-verify) again; the build notes an override the last `evidence.json` had that it no longer applies.

The build puts each on its case, which must be a case in `brokeIt` with `base: null` in the library run given with `--library`, with `givenAt` that run's commit or a commit before it. Anything else is refused, the build saying why:
- the run compared the case and found this ticket broke it: the owner can't override that. Take the entry out and tell the owner what the comparison found;
- the run sorted it as already broken or unreliable, or it didn't fail (or isn't in the run): take the entry out. If it fails again later and can't be compared, ask the owner again;
- the entry's file and test match no case exactly. For an entry given at this run's own commit (a fresh typo), the build names every case whose file and test differ only in case, spaces or slashes; each may be a different test from the one the owner answered about, so check with the owner which case their answer was about before changing the entry, and never copy one in on your own. An entry from an earlier run that matches nothing exactly has lapsed: take it out, and ask the owner again if the case fails again;
- `givenAt` isn't the run's commit or one before it on this ticket's branch (it is on the base, or a rebase or amend has left it behind): the owner's answer was for another run. Take the entry out and ask the owner again; never just change `givenAt`;
- no `--library` was given.

An override lapses only through a build: if the build is refused, the entry stays in the draft until the orchestrator acts on the refusal.

## Building

From the Bash tool, each argument in single quotes:

```sh
orchestrator-kit-evidence build --draft '<evidence folder>/draft.json' --worktree '<ticket worktree>' \
  --evidence-dir '<evidence folder>' --app-url '<the ticket's app URL>' --service-url '<a shared service's URL, if any>' \
  --acceptance '<ticket worktree>/acceptance/.results' \
  --tests-fail-before '<file>' --changed-cases '<file>' --library '<evidence folder>/library.json' --decisions '<decision log>'
orchestrator-kit-evidence check '<evidence folder>/evidence.json'
```

`--app-url` is required. It is the URL of the ticket's app that the acceptance cases ran against, or `none` for a build with no app checks (no acceptance results for the ticket, and no library run at HEAD), as in a repo with no acceptance library. When the verification guide starts more than one app process (a backend on another port, say), give `--app-url` once for each, the one the cases use as their base URL included. Give `--service-url` once for each service of a shared local stack the guide lists that the pages reach (a Supabase gateway, an emulator, Keycloak, MinIO): services that run none of the ticket's code and stay up across tickets. The acceptance helper stamps each result with the worktree's HEAD, not with the code the app was running, so the build checks the apps themselves:

- each URL is on this machine (`localhost`, `127.0.0.1` or `[::1]`);
- exactly one process is listening on its port;
- that process started after HEAD last moved in the worktree: a commit, checkout or merge there, the branch moved from another checkout, or git housekeeping (such as `gc`) that rewrites HEAD's log;
- no file git tracks, outside `acceptance/`, was written after the first app started. Putting a file back with `git restore` or `git checkout -- <file>` doesn't move HEAD, and the app may still run what was there before;
- every one of the ticket's results started after the last app did;
- every result records the apps it checked (the helper writes this when the test runs): its base URL is one of the `--app-url`s, and every server on this machine that answered it, from any origin (pages, their WebSockets, the `request` fixture), names the process that was listening on its port then. That port must be an `--app-url`'s, with that process the one listening there now, or a `--service-url`'s. So results from an old app (on another port, reached by a redirect or an absolute URL, on another address of the same port, or from before a restart) are refused, even when the old app has stopped since. Results from an older helper are refused: update the repo's `acceptance/_kit/` from the kit;
- when `library.json` ran at HEAD, its run started after the last app did too.

So after every commit (your own commits of `acceptance/` too): restart the apps from the worktree, run the ticket's cases against them (or the whole library, and classify it again, when the build includes `--library`), then build. Restarting after the cases ran isn't enough: their results came from the apps before the restart.

A `--service-url` is trusted: its port is allowed in the results, and nothing else about it is checked (when it started, which process answered, the files). So never give the ticket's own app as one: that defeats the check. Take the services' URLs from the verification guide, which lists the shared stack. One port given as both `--app-url` and `--service-url` is refused.

What the build can't check:

- that the process runs this worktree's code rather than another checkout's or an old build's. The message names the process and its pid, so a proxy in front of the app (Docker's, say) is recognisable;
- code changed without git. Only git's own restore and checkout give a file a new time: a file copied or moved back with its old time kept isn't seen, and nor is an untracked file the app loaded and that was deleted afterwards;
- requests made with `page.request` or `context.request` (the helper sees the pages', their WebSockets' and the `request` fixture's), and servers that aren't on this machine;
- anything a `--service-url`'s service did;
- what the results and `library.json` say about themselves, which a hand-edited file could change.

An app whose dev server writes a tracked file as it runs (Next.js writes `next-env.d.ts`) is refused by the files check, and the message names the file: that's for the repo's verification guide to sort out. Requests, screenshots and checks by hand carry only what you write, with no start time to compare, so they aren't checked against the apps.

The build refuses, writing nothing and listing every problem, when:

- the worktree has uncommitted changes (gitignored output, such as `acceptance/.results/`, doesn't count): commit your `acceptance/` changes first;
- `--app-url` is missing; an app's URL isn't on this machine; nothing, or more than one process, is listening on its port; that process started before HEAD last moved, before a tracked file outside `acceptance/` was last written, before one of the ticket's results started, or before a library run at HEAD started; a result doesn't record its apps, ran against another base URL, or was answered on a port no `--app-url` or `--service-url` names, by another process than the one listening there now, or where more than one process listened; or it is `none` while the ticket has acceptance results or the library ran at HEAD;
- an acceptance result for the ticket didn't run at HEAD, ran with uncommitted changes, or is for a spec that isn't in HEAD: re-run the ticket's cases after committing;
- a test behind a `PASS` failed (even after the step that names the item), or one of its attempts failed and a retry passed;
- a step names an item id the draft doesn't have;
- a `web` or `api` item is `PASS` with no step named after it (and, for `web`, no `manual` entry);
- the draft has a key the draft format doesn't, or misses a required one;
- an override isn't for a case that fails in the library run and couldn't be compared, was given at a commit that isn't the run's or before it on this ticket's branch, misses its note, commit or time, or comes without `--library`;
- a file to copy in isn't there, is a link, has the wrong type, or (a video) isn't inside the results folder;
- the finished file wouldn't pass `orchestrator-kit-evidence check` (a `PASS` on a failed step, a `unit` item's `PASS` without a `test` entry, ...).

## A full example

```json
{
  "ticket": "SAMPLE-12",
  "title": "Refund reason on the refund form",
  "base": "main",
  "summary": {
    "what": "The refund form asks for a reason, and each issued refund shows it.",
    "why": "Support staff couldn't tell why a refund was made without asking the person who made it.",
    "scope": "The refund form, the refunds API and the list of issued refunds.",
    "outOfScope": "Editing the reason of a refund already issued.",
    "tradeoffs": "The reason is free text, not a fixed list, until support agree the list."
  },
  "releaseNotes": "Refunds now record a reason, shown in the list of issued refunds.",
  "checklist": [
    {
      "id": "AC1",
      "text": "Refunding 12.50 with the reason \"Damaged item\" shows \"12.50 - Damaged item\" in the list of issued refunds",
      "kind": "web",
      "status": "PASS",
      "note": "Typed 12.50 and the reason, pressed Refund; the list showed the new line.",
      "evidence": [
        { "type": "screenshot", "path": "screenshots/ac1-list.png", "caption": "The list after the refund" }
      ]
    },
    {
      "id": "AC2",
      "text": "POST /api/refunds with { \"amount\": \"5\" } and no reason answers 400 { \"error\": \"Enter a reason\" }",
      "kind": "api",
      "status": "PASS",
      "evidence": [
        { "type": "request", "method": "POST", "url": "http://localhost:3101/api/refunds", "status": 400,
          "request": "{\"amount\":\"5\"}", "response": "{\"error\":\"Enter a reason\"}" }
      ]
    },
    {
      "id": "AC3",
      "text": "A reason longer than 200 characters is refused with \"Keep the reason under 200 characters\"",
      "kind": "unit",
      "status": "PASS",
      "evidence": [
        { "type": "test", "file": "test/refunds.test.mjs", "name": "refuses a reason over 200 characters" }
      ]
    },
    {
      "id": "AC4",
      "text": "Each refund's reason is stored with it",
      "kind": "db",
      "status": "PASS",
      "evidence": [
        { "type": "query", "command": "psql \"$DATABASE_URL\" -tAc \"select reason from refunds order by id desc limit 1\"",
          "output": "Damaged item", "expect": { "equals": "Damaged item" } }
      ]
    },
    {
      "id": "AC5",
      "text": "Support agree the wording \"Enter a reason\"",
      "kind": "owner",
      "status": "OWNER CHECK",
      "note": "Ask support whether \"Enter a reason\" reads well on the form."
    }
  ],
  "reasons": [
    { "file": "acceptance/refunds/refund.spec.ts", "test": "issue a refund", "change": "assertion-changed",
      "reason": "AC 1 adds the reason to each line of the list." }
  ],
  "review": { "rounds": 2, "fixed": [ { "severity": "yellow", "summary": "A reason of only spaces was accepted" } ], "notes": [] },
  "risk": [
    { "risk": "Old refunds have no reason; the list shows them without one", "confidence": 4, "evidence": "Ran the list with a refund made before the change" }
  ]
}
```

Here the acceptance library's test tagged `@SAMPLE-12` has the steps `AC 1: the reason shows in the list of issued refunds` and `AC 2: no reason answers 400`, which the build puts on `AC1` and `AC2` with the video's times.
