@echo off
rem The factory view, a local page of what is being worked on: runs scripts\factory.mjs.
rem Usage: orchestrator-kit-factory [on, or off [REPO FOLDER]] [--no-open]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\factory.mjs" %*
