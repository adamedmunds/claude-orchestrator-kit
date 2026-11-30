@echo off
rem Writes a ticket's proof page from its evidence.json: runs scripts\proof-page.mjs.
rem Usage: orchestrator-kit-proof-page EVIDENCE.JSON [--out FILE] [--files-json]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\proof-page.mjs" %*
