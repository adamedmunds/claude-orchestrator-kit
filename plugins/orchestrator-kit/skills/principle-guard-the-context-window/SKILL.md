---
name: principle-guard-the-context-window
description: "Apply when context is filling up: large outputs, long files, repeated reads, fan-out planning. Route bulk to subagents; keep summaries in the main thread, not raw payloads."
---

# Guard the Context Window

**Why:** Context overflow degrades reasoning quality, creates compression artifacts, and halts progress.

**Rule:** Keep the main thread for decisions. Send bulk reading, wide searches and long outputs to subagents, and keep only what they conclude.

**When it applies:** a long-running session that coordinates others, such as the orchestrator, and any moment you are about to read something large to learn one fact from it.

**Pattern:**
- **Size phases and cap scope.** Limit files per phase, set turn budgets, account for mechanism costs.
- **Delegate the bulk.** Give wide searches to an `Explore` agent and ask for conclusions with `path:line` pointers, not file dumps. Give subagents file paths, not pasted content.
- **Read the part you need.** Search first, then read a range of lines. Don't reread a file you already have.
- **Cap command output.** Keep the tail of a long log, or write it to a file and read the failing part.
- **Keep state on disk.** Notes that a fresh agent could resume from (in the kit: the board, the brief and the ledger) beat memory of the conversation.

The test: if your context were compacted now, could you carry on from what's on disk? And is anything in your context a raw payload you only needed one fact from?
