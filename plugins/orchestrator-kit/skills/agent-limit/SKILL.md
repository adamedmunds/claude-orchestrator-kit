---
name: agent-limit
description: Shows or changes how many tickets the orchestrator works on at once in this repo, each with one agent building it.
argument-hint: "[number | default]"
disable-model-invocation: true
---

# The agent limit

Run this from the repo's folder, with the Bash tool, giving it what the user typed after `/agent-limit` (a number, `default` or nothing): **$ARGUMENTS**

`orchestrator-kit-agent-limit <that>`

| Typed | What the command does |
| --- | --- |
| `/agent-limit 20` | Up to 20 tickets in flight at once, on this computer only |
| `/agent-limit default` | Back to the repo's own number, `maxTickets` in `.claude/orchestrator-kit.json` |
| `/agent-limit` | Says what the limit is and how many tickets are in flight |

Then tell the user what it said, in a line or two. When they raised it, add that building, reviewing and testing all speed up, but tickets still take turns for database migrations, the default port and the user's own answers. How many acceptance cases run at once on the computer is a separate number, `/test-limit`.

If you're the orchestrator, it counts from now on: start the queued tickets there is room for. After a lower number, stop nothing that is in flight. Any other session leaves the tickets alone: the orchestrator sees the new number the next time a ticket starts or finishes.
