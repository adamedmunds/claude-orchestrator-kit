---
name: principle-migrate-callers-then-delete-legacy-apis
description: "Apply when introducing a new internal API while old callers still exist. Migrate callers and delete the old API in the same wave instead of preserving compatibility layers."
---

# Migrate Callers Then Delete Legacy APIs

When a new internal API replaces an old one, move every caller to the new API and delete the old one in the same wave of work. Don't leave a compatibility shim, an adapter, or a deprecated alias "for now". Two ways to do one thing means every reader has to learn both, and new code keeps copying the old one.

**When this applies:**
- No external users depend on backward compatibility
- The project can absorb coordinated breaking changes
- The new API is part of a simplification or refactor initiative

For a published API with outside users, this doesn't apply. Deprecate it with a date and a migration note instead.

- Find every caller before you start, with searches that would find them all: the exported name, re-exports, string uses, dynamic lookups, config and docs. Write the count down.
- Migrate the callers, then delete the old API, its tests and its docs in the same branch.
- Update tests to assert the new contract, and delete tests that only protect pre-refactor implementation details.
- If the wave is too big for one change, sequence it into verifiable units, with the deletion as the planned last unit, not "later".

The test: after the change, does a search for the old name find anything but history? If it does, the migration isn't done.
