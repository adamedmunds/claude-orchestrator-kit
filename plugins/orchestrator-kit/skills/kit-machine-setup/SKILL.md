---
name: kit-machine-setup
description: Once-per-device setup for the orchestrator kit. Shows the change to Claude Code's user settings (the Fable orchestrator's effort level, and deny rules so Claude's file tools can't read real .env files), and writes it only after the user says yes. Also checks that Node on PATH is new enough for the kit's hooks. Use when the user asks to set up the orchestrator kit on this machine, or when the kit doctor says to run /kit-machine-setup.
---

# Orchestrator kit: machine setup

Plugins can't set `modelSettings` or permissions, so this writes two things into Claude Code's user settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`):

- `modelSettings["claude-fable-5-2"].effortLevel = "high"`: the orchestrator session's effort (`claude --agent orchestrator` ignores the agent file's `effort:` line).
- `permissions.deny`: `Read(**/.env)`, `Read(**/.env.local)` and the other real `.env` files, in every project.

The script merges: other keys stay as they are, deny rules already there aren't added twice, the file keeps its formatting, and running it again changes nothing. The old file is kept as `settings.json.bak-<timestamp>`.

## Steps

1. **Dry run.** Run `orchestrator-kit-machine-setup` (the plugin's command, on the PATH; `node <plugin folder>/scripts/machine-setup.mjs` is the same thing; run it from the Bash tool, with each argument in single quotes). It writes nothing.
2. **Show the user the output as it is**: the Node check, the settings file path, the list of changes and the diff. Don't summarise it away. Note the `File hash:` line: it pins the apply to the file the user saw.
   - If it refuses (the settings file isn't valid JSON, or a key has the wrong shape), tell the user what it said and stop. Don't fix the file yourself.
   - If it says "Nothing to change", say so and go to step 4.
   - If the Node check failed, say so plainly: the kit's hooks block every tool call without a new enough Node on PATH.
   - If the user already set a different Fable `effortLevel`, the script keeps it; mention that `--force` would set it to `high`.
3. **Ask once:** "Apply these changes to <settings file>?" Apply only on a clear yes: run the command the dry run printed, `orchestrator-kit-machine-setup --apply --expect <hash>` (add `--force` only if the user asked to replace their own effort level, and then run the dry run with `--force` first so they see that change). If it refuses because the file changed since the dry run, or the options differ from the dry run's, show a new dry run with the same options and ask again. On anything but a yes, stop without writing.
4. **Report** in a few lines: what was written (or that nothing needed writing), the Node result, and that a new Claude Code session picks up the settings.

Never edit the settings file by hand or with other tools, and never run `--apply` without the user's yes.
