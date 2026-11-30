@echo off
rem Moves a repo from the old per-repo kit to the plugin: runs scripts\kit-migrate.mjs inside the repo.
rem Usage: orchestrator-kit-migrate, then --mode just-me or --mode whole-repo, --proof-pages local or publish; --apply --expect <plan id>; claude-md; commit
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\kit-migrate.mjs" %*
