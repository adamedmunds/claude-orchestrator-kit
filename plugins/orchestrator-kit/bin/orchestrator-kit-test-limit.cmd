@echo off
rem How many acceptance cases may run at once on this computer: runs scripts\test-limit.mjs.
rem Usage: orchestrator-kit-test-limit [NUMBER, or default]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\test-limit.mjs" %*
