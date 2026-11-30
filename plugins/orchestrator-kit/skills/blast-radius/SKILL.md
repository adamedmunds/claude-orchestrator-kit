---
name: blast-radius
description: Finds what a change could break somewhere else before it ships, beyond the diff, and proves the one fact it's safe because of by running real code instead of writing it up. Rates each risk on a 1-5 confidence ladder. Use for "blast radius of X", "what could this break", a page's Risk section, or a small diff you don't trust.
---

# Blast radius

Find what a change breaks somewhere else, before it ships.

Companion to `orchestrator-kit:how` and `orchestrator-kit:why`. `orchestrator-kit:how` tells you what the code does. `orchestrator-kit:why` tells you why it's shaped that way. Blast radius tells you what it breaks somewhere else.

Listing the callers is not the job. Grep finds those in a second. The job is the breakage grep won't show you.

## Don't trust your own writeup

A blast-radius writeup that sounds right is worthless. It reads as convincing whether or not it's true. So don't hand back the writeup. Find the one or two facts the whole thing depends on and prove them by running code.

### How sure are you

For the safety fact and each risk, get it as far down this ladder as is cheap, and say which step it reached.

1. **Said so.** Worthless on its own.
2. **Pointed at code.** A real `file:line`, or the library's own source.
3. **Walked through.** You walked the failure step by step and showed it can't reach.
4. **Ran it.** A script or test that calls the real code and fails loud if you're wrong.
5. **Reproduced in the app.** You made it happen, or showed it can't, in the running app.

Step 4 is usually one small script that imports the same library the app ships and calls the exact function you're worried about. Write it outside the repo (a scratch folder) unless it becomes a test.

## Steps

1. Read the change. The diff, the symbols it adds, changes, and deletes, and what it now does differently, including the part the diff doesn't spell out. Read the PR and its commits (`gh pr view`, `git log -p`).
2. Find the one fact it's safe because of. Most changes that look risky are safe because of a single fact, like "this call only drops already-dead cache entries and does nothing else". Find that fact. If it holds, most risky cases are cleared at once. Spend your time here, not on a long list of maybes.
3. Look where grep stops. Read the source of the library you call (in `node_modules`), and check its pinned version and any local patch. Work out when things run: microtasks, unmount and teardown, retries. Follow what a symbol search misses: the JSON an API returns, a database column, a wire format, another service reading the same bytes, a feature flag, code three hops downstream. Send wide searches to an `Explore` agent and keep its conclusions.
4. Be honest about each risk. Give it a real chance of happening and a real cost if it does. Keep the risks you confirmed. List the ones you checked and cleared separately. Cite a real `file:line`. A search that finds nothing is still an answer. Never make up a caller or an API.
5. Prove the one fact. Write a script or test that runs the real code, run it, and paste what happened.
6. For a big or wide change, ask more than one agent the same question (Agent tool, fresh context each, on different models where you can) and merge the answers. Different reviewers catch different real bugs.

## What to hand back

- **What it does.** What changed, including the part that isn't obvious.
- **The one fact it's safe because of.** State it, give its ladder step, and show the proof. If you couldn't prove it, write unproven.
- **Risks.** Each names how it breaks, the `file:line`, how likely and how bad, its ladder step, and how to check. Paste the proof for the ones that matter.
- **Cleared.** What you checked and why it's fine.
- **Before you merge.** The cheapest test or repro that catches the real bug, including the script you wrote.

Write it through `orchestrator-kit:unslop`, cite real code, and strip anything private before it goes anywhere public.

**Reply:** the writeup above, with the one safety fact either proven or marked unproven.
