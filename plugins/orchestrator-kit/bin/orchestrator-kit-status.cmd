@echo off
rem Records where a ticket is, and prints the board: runs scripts\status.mjs.
rem Usage: orchestrator-kit-status, or orchestrator-kit-status TICKET --step STEP ...
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\status.mjs" %*
