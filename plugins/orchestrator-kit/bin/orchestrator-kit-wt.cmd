@echo off
rem The ticket worktree command: runs scripts\worktree.mjs.
rem Usage: orchestrator-kit-wt add TICKET SLUG [--base REF], list, or remove TICKET
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\worktree.mjs" %*
