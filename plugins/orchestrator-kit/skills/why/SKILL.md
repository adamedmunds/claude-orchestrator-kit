---
name: why
description: Explains why code works the way it does, from the record (commits, PRs, design docs), with citations. Use for "why does X work this way", "why did we pick Y", design rationale, regressions, postmortems, thresholds, and before changing code another team owns. Use orchestrator-kit:how for runtime behaviour.
---

# Why

Answer from the record, not the code: read the commits and PR discussions that introduced the target and each later change, and other sources if the trail is thin. Cite what the authors wrote, mark your own inferences as inferences, and say what the record does not answer.

Where to look:

- `git log --follow -p -- <path>` and `git blame -w -C -C <path>` for the commits that shaped the lines. `git log -S <symbol>` or `-G <regex>` finds when a name or value appeared or changed.
- `git show <sha>` for the full message. `gh pr list --state all --search <sha>` and `gh pr view <number> --comments` for the PR and its review discussion.
- Design docs, plans and ADRs in the repo, and the ticket the commit or PR names (through the tracker named in the kit's project file, if it's reachable).

Cite each claim with its source: a commit SHA, a PR number, or a doc `path:line`. Quote the author's words for a stated reason. When you're asked before changing code another team owns, end with what the record says must keep working.
