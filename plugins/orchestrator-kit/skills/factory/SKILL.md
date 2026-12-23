---
name: factory
description: Opens the factory page, a local web page that shows what the orchestrator is working on in each repo and what is waiting for the owner, or switches it on or off for this repo.
argument-hint: "[on | off]"
disable-model-invocation: true
---

# The factory page

Run this from the repo's folder, with the Bash tool, giving it what the user typed after `/factory` (`on`, `off`, `off '<repo folder>'` or nothing): **$ARGUMENTS**

`orchestrator-kit-factory <that>`

| Typed | What the command does |
| --- | --- |
| `/factory on` | Puts this repo on the page, starts the page if it isn't running, and opens it in the browser |
| `/factory off` | Takes this repo off. When no other repo is on it, the page stops |
| `/factory` | Opens the page again, or says it is off |

Then tell the user what it said, address included, in a line or two. Don't open the page yourself, and don't start or stop its server any other way.

- The page is only for this computer, and only shows things: the user answers in the session that asked.
- A ticket shows once the orchestrator has recorded it with `orchestrator-kit-status`. A session that was running before the plugin was updated doesn't do that yet: it needs starting again.
- If it says the page didn't start, show the user what it said.
