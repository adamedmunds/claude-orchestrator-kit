---
name: test-limit
description: Shows or changes how many acceptance cases run at once on this computer, counting every ticket, repo and run.
argument-hint: "[number | default]"
disable-model-invocation: true
---

# The test limit

Run this with the Bash tool, giving it what the user typed after `/test-limit` (a number, `default` or nothing): **$ARGUMENTS**

`orchestrator-kit-test-limit <that>`

| Typed | What the command does |
| --- | --- |
| `/test-limit 6` | Up to 6 acceptance cases run at once on this computer |
| `/test-limit default` | Back to half the computer's threads |
| `/test-limit` | Says what the limit is |

Then tell the user what it said, in a line or two. It counts for every case that hasn't started yet, also in runs already going. After a lower number, the cases that are running carry on.
