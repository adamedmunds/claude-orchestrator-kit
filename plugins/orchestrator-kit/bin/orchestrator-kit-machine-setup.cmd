@echo off
rem Machine setup for the orchestrator kit: runs scripts\machine-setup.mjs.
rem Usage: orchestrator-kit-machine-setup, then --dry-run (the default) or --apply, and --force
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\machine-setup.mjs" %*
