---
name: refine
description: Turns an idea, a ticket key or a pasted ticket into a ready ticket whose acceptance criteria are checkable, in a conversation with the owner, one question at a time. Saves it as refined.md for the orchestrator and drafts a comment for the tracker, posted only after the owner approves it. Use for "/refine", "refine this ticket", "is this ticket ready", "write acceptance criteria", or before the orchestrator starts a ticket that isn't ready.
argument-hint: '["an idea" | <ticket key> | pasted ticket text]'
---

# Refine a ticket

Turn the input into a **ready ticket**: a goal and why, acceptance criteria (ACs) that each give a clear yes or no, what's out of scope, and no open product questions. The ACs become the orchestrator's done-checklist, the verifier's acceptance checks and the ticks on the proof page, so each one must be checkable by someone who wasn't in this conversation.

This skill needs no orchestrator. A person runs it as `/refine`. The orchestrator runs it as `orchestrator-kit:refine` and relays the questions to the owner, with the same rules.

## Conversation rules

- **Ask one question at a time.** Wait for the answer before the next one. Ask the question that changes the most first.
- **Restate the goal in your own words** at the start, as a statement the owner can correct, then ask your first question. Restate it again whenever an answer changes it.
- **Play back what you heard** after each answer, in one line, before the next question. For example: So a refund larger than the payment is refused, with the message "Amount is more than the payment".
- **Never invent an answer.** You may offer options or a suggested answer, marked as yours, and the owner picks. When the owner doesn't know, the question stays open.
- **Ask instead of picking a number.** "Should be fast", "a few", "large", "soon" or "handle errors" can't be checked without a value. Ask for it, and say how it would be measured: "Fast means what, from pressing **Search** to the results showing: under 1 second, under 3 seconds?"
- The code shows what exists, never what should happen. If the session is in the repo, read just enough of it to name real pages, fields and messages in the ACs and to find precedent. Don't take product answers from it.

## Principles

You carry the **Product and UX** group in the principles index. When you start, invoke `orchestrator-kit:principle-experience-first` and `orchestrator-kit:principle-exhaust-the-design-space` with the Skill tool and read them in full.

- **Experience first** sets which questions you ask: what the user sees when it fails, when there's nothing to show, and while it's working. An AC that changes what a person sees names the exact message or state.
- **Exhaust the design space** applies when the idea needs a kind of interaction or a shape the app has no precedent for. Don't write the first design into the ACs. Lay out two or three options that differ in the way that decides it, with your recommendation first, and let the owner pick. The pick is a product answer, so the ticket isn't ready until it's made.

Name a principle in the ticket's **Decisions** only when it shaped a specific choice, and only if you read it in full this session.

## 1. Find the repo's settings

Work out these before the conversation. Missing ones don't stop the skill.

- **Main checkout:** the parent of `git rev-parse --path-format=absolute --git-common-dir`. Save files there, even when the session is in a ticket worktree.
- **`notesDir`** and **`ticketPattern`** from `.claude/orchestrator-kit.json` in the main checkout. Without the file, use `docs/agents/` and `^[a-z][a-z0-9]*-\d+$`, the kit's defaults.
- **The tracker:** the `## Tracker` section of `.claude/orchestrator-kit/project.md` in the main checkout. Read it by its absolute path: it may be gitignored, so a worktree may not have it. It names where tickets live and the tool that reads, comments on and creates them, such as the Atlassian MCP server. When it names only a server, find its read, comment and create tools in your tool list. When it says `none`, or names a tool you don't have, the tracker is **unreachable** from here.

Outside a git repo, skip the files: refine the ticket and give the result as text at the end.

## 2. Get the ticket

The input is one of three things:

- **An idea in words** (`/refine "let people refund part of a payment"`). There is no ticket yet. The conversation writes it.
- **A ticket key** (`/refine ABC-123`). Fetch the ticket, with its comments, through the tracker's read tool. If the tracker is unreachable or the call fails, say why and ask the owner to paste the ticket.
- **Pasted ticket text.** Use it as given. This is the usual case at work.

With no input, ask for one of the three.

If `<notesDir>/runs/` already has a folder for this ticket (`<ticket>-*`) with a `refined.md`, read it and carry on from its open questions instead of starting again.

## 3. Refine, one question at a time

Restate the goal first. Then close the gaps below, in the order that matters most for this ticket, each with its own question. Skip the ones the ticket already answers.

1. **Goal and why:** who gets what, and what it's for. The why decides the edge cases.
2. **Where it starts:** the page, endpoint, command or job, and the state before (signed in as whom, with what data).
3. **Each existing AC:** turn it into a checkable one (rules below), or ask what it means.
4. **Unhappy paths:** invalid input, nothing to show, a failure in something it calls, no permission, a duplicate or repeated action.
5. **Limits:** sizes, counts, amounts, time limits, rounding.
6. **Vague words** such as "fast", "properly", "user-friendly", "supports", "handles", "etc.": ask what result each one means.
7. **Out of scope:** "Is there anything this should not do, or anything you'd expect someone to add that we'll leave out?"

For a ticket from someone else, the person in the session may not know the answers. When they say "ask the ticket's owner", record the question as open and move on.

## Checkable ACs

A checkable AC gives a clear yes or no with no judgment call. It has three parts:

- **a starting point:** where and in what state;
- **an action:** what the person or the system does;
- **a result that can be seen or measured:** the exact message, status code, number, stored value or time limit.

"Handle partial refunds" becomes "On the payment page of a £50 payment, refunding £20 shows "Refundable: £30.00"". "Show an error for a bad amount" becomes "Entering -5 and pressing **Refund** shows "Amount must be more than 0" and issues no refund". If you can't fill in a part without guessing, ask.

Tag each AC with how it's checked, one of five:

| Tag | Use it when the result is | Checked by |
|---|---|---|
| `unit` | logic with no screen or network: a calculation, a parser, a rule | a unit test |
| `web` | something a person sees or does in the browser | the verifier, driving the app in a browser |
| `api` | an HTTP response: status code and body | a request to the running app |
| `db` | a stored value | a read-only query |
| `owner` | something only a person can check: a real phone, an email arriving, a printed page | the owner, by hand |

Pick the tag closest to what the user sees: a result shown on a page is `web`, even if an API call produces it. Use `owner` only when nothing else can check it: each one waits on the owner. Some things are never ACs, because they always happen: "tests pass", "the code is reviewed", "no regressions", "the verify command passes".

## The ready-ticket rules

Check the draft against every rule before you show it. A ticket is **ready** only when all of them hold:

- The goal says who gets what. The why says what it's for.
- Every AC has a starting point, an action and a seeable or measurable result, on one line, in plain words.
- No AC contains "should", "fast", "properly", "correctly", "user-friendly", "etc." or a result left to judgment.
- Every AC has exactly one tag: `unit`, `web`, `api`, `db` or `owner`.
- The ids are `AC1`, `AC2`, `AC3`, ... in order, with no gaps.
- Out of scope is stated, even if the owner named nothing ("Nothing named.").
- There are no open product questions.

If a rule fails and only the owner can fix it, ask. If questions stay open because nobody here can answer them, the ticket is **not ready**: say so, save it as not ready, and put the questions in the tracker draft.

## 4. Draft and write back (draft, then post)

Draft the tracker text:

- **An existing ticket:** a comment with the checkable ACs, in the same lines as the done checklist, and the open questions for the ticket's owner.
- **A new idea:** the whole ticket: title, goal and why, ACs, out of scope.

Show the draft, then ask one question: "Post this as it is, edit it, or don't post?" Post only after the owner approves it or their edits. Post through the tracker's comment tool, or its create tool for a new idea. If the tracker is unreachable, give the approved draft as paste-ready text in a code block instead, and say it wasn't posted. Never post a draft the owner hasn't seen.

## 5. The ticket key for a new idea

The folder and the ticket's branch need a key that matches `ticketPattern`. An idea has none, so ask the owner which of these to use, recommending the first one that applies:

1. **Create the ticket in the tracker** from the approved draft, and use the key it returns. This needs a reachable tracker.
2. **The owner creates it by hand** from the paste-ready text and tells you the key.
3. **A key the owner picks**, for a repo with no tracker. Suggest one that matches `ticketPattern` and isn't used under `<notesDir>/runs/` yet, such as `idea-1`.

## 6. Save refined.md

Save the ticket to `<notesDir>/runs/<ticket>-<slug>/refined.md` in the main checkout, ready or not:

- **`<ticket>`** is the key written as `ticketPattern` accepts it. The default pattern wants lower case, so `ABC-123` becomes `abc-123`. `orchestrator-kit-wt add` uses the same form, and the ticket's branch will be `<branchPrefix><ticket>-<slug>`, such as `feat/abc-123-partial-refunds`.
- **`<slug>`** is two to four lowercase words from the goal, joined by dashes, such as `partial-refunds`.
- If a folder for the ticket already exists (`<ticket>-*`), use it. If it has a `brief.md`, the ticket is already being built: tell the owner that changed ACs change the brief. Keep the existing ids, add new ACs at the end and never reuse a dropped id.

Write it in this format. The orchestrator copies the `## Done checklist` section into the brief, and the PR gate (`briefChecklistIds` in the kit's `hooks/pr-gate.mjs`) parses it there:

- the heading is exactly `## Done checklist`;
- one item per line, each starting with its id and tag: `- AC1 (web): <the item in plain words>`;
- ids `AC1`, `AC2`, ... in order;
- nothing else under the heading until the next `##` heading: no notes, no sub-points, no sub-headings;
- never inside a code block.

```markdown
# abc-123: Refund part of a payment

Status: ready
Ticket: ABC-123, https://example.atlassian.net/browse/ABC-123
Refined: 2026-11-30, with the owner

## Goal

Support staff can refund part of a payment from the payment page, not only all of it.

## Why

Customers who return one item of an order wait for a manual refund through finance.

## Done checklist

- AC1 (web): On the payment page of a £50 payment, refunding £20 shows "Refund issued: £20.00" and "Refundable: £30.00".
- AC2 (web): On the same page, entering £60 and pressing **Refund** shows "Amount is more than the payment" and issues no refund.
- AC3 (api): POST /api/refunds with an amount of 0 returns 400 with the error "Amount must be more than 0".
- AC4 (db): After refunding £20 of a £50 payment on the payment page, the refunds table has one row for the payment, with amount 2000 (pence).
- AC5 (unit): The refundable amount of a £50 payment after refunds of £20 and £10 is £20.

## Out of scope

- Refunding to a different card.
- Refunds in other currencies.

## Open questions

None.

## Decisions

- Refunds over the refundable amount are refused, not capped (the owner).

## Tracker

Posted as a comment on ABC-123 on 2026-11-30.
```

The rest of the format:

- **Status** is `ready`, or `not ready` with the number of open questions. The orchestrator starts only `ready` tickets.
- **Ticket** names the key and its link. For a key the owner picked, say there is no tracker ticket.
- **Open questions** is `None.` for a ready ticket. Otherwise it has one bullet per question, with who can answer it.
- **Decisions** lists the answers that shaped the ACs and who gave them, with the principle that shaped a choice where one did.
- **Tracker** says what happened to the draft: posted (where), given as paste-ready text, or not posted.

## 7. Finish

Tell the owner, in a few lines:

- the path of `refined.md`, and whether the ticket is ready;
- the checklist ids and their tags, such as "AC1 to AC2 web, AC3 api, AC4 db, AC5 unit";
- the open questions and who can answer them, when it's not ready;
- what happened to the tracker draft.

Don't start building. The orchestrator builds ready tickets.
