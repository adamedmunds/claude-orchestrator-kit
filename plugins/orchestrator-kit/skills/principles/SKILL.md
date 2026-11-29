---
name: principles
description: Index of the kit's 24 engineering principles, grouped by who carries them (everyone, shaping code, stuck or measuring, product and UX, running agents), each with the trigger that says when it applies. Use at the start of an orchestrator, implementer, reviewer or verifier run, or when a decision, review finding or design choice should name the principle behind it.
---

# Principles

Each entry below names a principle and the trigger that says when it applies. When a trigger matches what you are doing, read that principle in full before you act on it: invoke its skill with the Skill tool, `orchestrator-kit:principle-<name>` (the name in brackets below). Use the Skill tool, not a file read: the plugin's folder is usually outside the repo, where reads need permission.

**Naming rule.** Name each principle that shaped a decision and the specific choice it changed. Cite only principles read in full this session. A trigger line here is not the principle: open the full text before you cite it. Example: "Kept refunds in the payments module, not a new service. Subtract before you add: no new layer until a second caller needs it."

Your agent prompt says which groups you carry. Read the others only when one plainly applies.

## Everyone

All agents.

- **Prove It Works** (`principle-prove-it-works`). After a task, before declaring done. Verify against the real artifact, not a proxy or "it compiles".
- **Test Behavior, Not Implementation** (`principle-test-behavior-not-implementation`). Writing, changing, keeping or reviewing a test. Assert what the code's users can observe, so the test fails when that behavior breaks and keeps passing when only the internals change.
- **Fix Root Causes** (`principle-fix-root-causes`). Debugging. Trace each symptom back to the first place the system went wrong and fix it there. A guard is a fix only when the state it handles is legitimate.
- **Sequence Work into Verifiable Units** (`principle-sequence-verifiable-units`). Multi-step work (sweeps, migrations, runs of similar edits) and how you stack commits and PRs. Small units that each end in a check, verified before the next. The failing test lands before the fix.
- **Laziness Protocol** (`principle-laziness-protocol`). Refactoring, sizing a diff, or tempted to add abstractions, layers, or signal threading. Bias to deletion and the smallest change that solves the problem.
- **Subtract Before You Add** (`principle-subtract-before-you-add`). Sequencing an addition, refactor, or rewrite. Remove dead weight first, then build on the simpler base.
- **Encode Lessons in Structure** (`principle-encode-lessons-in-structure`). You catch yourself writing the same instruction a second time. Encode it as a lint, test, hook, runtime check, or script instead of more text.

## Shaping code

Orchestrator, implementer, reviewer.

- **Foundational Thinking** (`principle-foundational-thinking`). Before writing logic: core types and data structures, scaffold-vs-feature sequencing, what concurrent actors share.
- **Model the Domain** (`principle-model-the-domain`). Writing stateful logic, or code that branches a lot or repeats a shape assumption across files. Encode the domain in a structure (state machine, typed model, table or registry, reducer) instead of scattered conditionals.
- **Boundary Discipline** (`principle-boundary-discipline`). Wiring validation, error handling, or framework adapters. Guards at system boundaries, trust internal types, keep business logic pure.
- **Type System Discipline** (`principle-type-system-discipline`). Designing types or a signature in any typed language. Make illegal states unrepresentable, brand primitives, parse external data at boundaries.
- **Minimize Reader Load** (`principle-minimize-reader-load`). Reviewing or shaping code that's hard to trace. Count layers and hidden state, collapse one-caller wrappers, shrink mutable scope.
- **Redesign from First Principles** (`principle-redesign-from-first-principles`). Integrating a new requirement into an existing design. Redesign as if it had been foundational from day one.
- **Migrate Callers Then Delete Legacy APIs** (`principle-migrate-callers-then-delete-legacy-apis`). Introducing a new internal API while old callers exist. Migrate and delete in one wave.
- **Make Operations Idempotent** (`principle-make-operations-idempotent`). Designing commands, lifecycle steps, or loops that run amid crashes and retries. Converge to the same end state.
- **Separate Before Serializing Shared State** (`principle-separate-before-serializing-shared-state`). Concurrent actors might write the same file, branch, key, or object. Eliminate the sharing first.

## Stuck or measuring

Orchestrator, implementer.

- **Attack the Premise** (`principle-attack-the-premise`). Two or more fixes that share one premise have failed the same gate. Write the premise down and test it directly before you write another fix that assumes it.
- **Explain the Number** (`principle-explain-the-number`). Before you measure, and before you trust, report, or act on a number you measured (a speedup, a regression, a latency, an eval result). Find what limits it, and rule out that it measured something other than the work you think.
- **Build the Lever** (`principle-build-the-lever`). Any non-trivial work. Build the tool that does or proves it (codemod, script, generator), not by hand. The tool is the artifact a reviewer reruns.
- **Outcome-Oriented Execution** (`principle-outcome-oriented-execution`). Planned rewrites and migrations with explicit phase boundaries. Converge on the target architecture, don't preserve throwaway compatibility states.

## Product and UX

Orchestrator, and ticket refinement.

- **Experience First** (`principle-experience-first`). Product, UX, or feature-scope tradeoffs. Choose user delight over implementation convenience.
- **Exhaust the Design Space** (`principle-exhaust-the-design-space`). A novel interaction or architectural decision with no precedent. Build 2-3 competing prototypes and compare before committing.

## Running agents

Orchestrator.

- **Guard the Context Window** (`principle-guard-the-context-window`). Context fills up: large outputs, long files, repeated reads, fan-out planning. Route bulk to subagents, keep summaries in the main thread.
- **Never Block on the Human** (`principle-never-block-on-the-human`). Tempted to ask "should I do X?" on reversible work. Proceed, present the result, let the human course-correct. Irreversible actions still ask.
