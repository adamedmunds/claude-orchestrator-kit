@echo off
rem The evidence.json format, and checking a file against it: runs scripts\evidence.mjs.
rem Usage: orchestrator-kit-evidence format, or check FILE, or ready FILE --head SHA
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\evidence.mjs" %*
