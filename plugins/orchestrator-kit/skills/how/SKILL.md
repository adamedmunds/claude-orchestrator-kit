---
name: how
description: Explains how part of the codebase works, with file:line citations. Use for "how does X work", walking through code before changing it, and placement questions ("where should this live", "which module owns this", "is this the right layer"). Covers subsystem architecture, runtime flow and the mental model a newcomer needs. Use orchestrator-kit:why for the reasons behind it.
---

# How

Explore the codebase to answer "how does X work?".

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

## 1. Explain

Spawn one `Explore` agent (Agent tool, `subagent_type: "Explore"`, thoroughness "very thorough") that explores and explains in one pass. Give it the user's question and this brief:

> You are writing an architectural explanation for a senior engineer. Explore the codebase and write an explanation that a senior engineer unfamiliar with this area could read and walk away with a solid mental model. They should understand the architecture well enough to start working in it confidently. Follow the real path the code takes, and cite each claim with a real `path:line`. Never name a file, function or caller you did not open. Say where the trail ends or what you could not find. You have read-only access to the codebase.

If you can't spawn agents (you are a subagent yourself), do the same exploration with Read, Grep and Glob, and hold yourself to the same brief.

## 2. Present

Present the agent's output. Light edits for clarity or context from the conversation are fine. Do not substantially rewrite it. Keep every `path:line` citation.
