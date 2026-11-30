@echo off
rem Repo setup for the orchestrator kit: runs scripts\kit-init.mjs inside the repo.
rem Usage: orchestrator-kit-init, then --mode just-me (the default) or --mode whole-repo, --dry-run, --force
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\kit-init.mjs" %*
