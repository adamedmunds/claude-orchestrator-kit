# Feature map

One file per main user-facing feature: what a user can do with it, how they reach it, how to drive it, and what proves it works. Read this index, then the feature's file, before driving it. Launch, health check, sign-in, evidence and cleanup are in `../SKILL.md`; the feature files don't repeat them.

## Feature file shape

Copy `_template.md` to `<feature>.md` (lower case, hyphens). Use the same name as the feature's folder in `acceptance/`, so `acceptance/<feature>/` holds the scripted cases for what `features/<feature>.md` describes. Each file starts with a title and one paragraph on what the user sees, then these four headings, in this order:

1. `Sub-features`: a short id and one line for each behaviour.
2. `How to get to it (user's view)`: every way a user reaches it (a menu item, a button, a URL, a keyboard shortcut, an API call).
3. `Driving it`: starts with `Preconditions:`, then one bullet per step pairing the user's action with the exact locator or request and the result to check.
4. `Gotchas`: traps that waste or spoil a run (timing, focus, data it needs, what looks like a pass but isn't).

Keep implementation details out: name only what a user sees and does, stable handles, the data a step needs, and what proves it. If the test data lacks something a step needs, the step fails and the reason goes in `Gotchas`; never weaken a step to make it pass.

## Features

- [Example feature](./example-feature.md): replace this line with one per feature file.
