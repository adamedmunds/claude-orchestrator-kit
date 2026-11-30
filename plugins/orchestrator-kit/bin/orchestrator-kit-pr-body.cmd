@echo off
rem Prints a ticket's PR body from its evidence.json: runs scripts\pr-body.mjs.
rem Usage: orchestrator-kit-pr-body EVIDENCE.JSON [--page URL-OR-PATH] [--out FILE]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\pr-body.mjs" %*
