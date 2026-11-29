---
name: principle-encode-lessons-in-structure
description: "Apply when you catch yourself writing the same instruction a second time, or notice a recurring correction. Encode the rule as a lint, metadata flag, runtime check, or script instead of more text."
---

# Encode Lessons in Structure

When the same mistake or correction comes up a second time, put the rule where it fails loudly at the moment the mistake is made: a lint rule, a type, a test, a hook, a metadata flag, a runtime check, or a script. An instruction gets skipped. A failing check doesn't.

**When it applies:** you are about to write an instruction you have written before, a review finding repeats across tickets, or a prompt keeps growing with "remember to..." lines.

- Pick the cheapest structure that catches it earliest. A type error beats a failing test, a failing test beats a review comment, and a hook beats a line in a prompt.
- Make the failure message state the rule and the fix, so whoever hits it can act without asking.
- Delete the instruction the structure replaces.

If the lesson needs judgment and cannot be encoded, make the instruction more prominent and add an example of the failure mode.

**Corollary:** If the fix is structural, only use the structural fix. The instruction is the symptom.

The test: if the same mistake were made tomorrow, what would stop it? If the answer is "someone remembers", the lesson isn't encoded.
