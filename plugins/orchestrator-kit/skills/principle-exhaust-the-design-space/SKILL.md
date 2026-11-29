---
name: principle-exhaust-the-design-space
description: "Apply when facing a novel UI interaction or architectural decision with no precedent in the codebase. Build 2-3 competing prototypes and compare side by side before committing."
---

# Exhaust the Design Space

When a decision has no precedent in the codebase, don't build the first design that works. Build two or three competing prototypes that differ in the way that decides the question, compare them side by side, and only then build one for real.

It also applies to product design decisions where the user experience depends on feel, not logic.

**When it applies:** a new kind of interaction, a new architectural shape (a new data flow, a new boundary, a new way state is stored), or a choice the owner will judge by using it. It does not apply when the codebase already has a pattern for this. Follow the precedent.

- Make the options really differ. Three variations of one idea are one option. Vary the deciding thing: where the state lives, what the user does first, which side owns the rule.
- Keep each prototype throwaway and just big enough to judge the question: a local HTML mockup, a scratch script, a spike branch. Never polish one before the comparison.
- Compare them on the same task, side by side. Write down what decided it and what each option lost on.
- For a choice the owner sees, show them the options with your recommendation first. They pick by using them, not by reading about them.
- Delete the losing prototypes. Keep the comparison note with the decision.

The test: can you name the alternatives you rejected and what each one lost on? If only one design was ever on the table, you haven't applied this.
