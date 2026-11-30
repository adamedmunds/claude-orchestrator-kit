@echo off
rem The evidence.json format, checking a file and building one: runs scripts\evidence.mjs.
rem Usage: orchestrator-kit-evidence format, or check FILE, or ready FILE --head SHA, or draft-format, or build --draft FILE --worktree DIR --evidence-dir DIR ...
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\evidence.mjs" %*
