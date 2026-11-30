@echo off
rem Re-verifying a ticket after a new commit: runs scripts\reverify.mjs.
rem Usage: orchestrator-kit-reverify --worktree DIR --evidence-dir DIR --app-url URL --app-pid PID --runner node-test (or --command TEMPLATE) ...
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\reverify.mjs" %*
