@echo off
rem Changes to existing acceptance cases: runs scripts\changed-cases.mjs.
rem Usage: orchestrator-kit-changed-cases --worktree DIR --base REF [--evidence FILE] [--out FILE]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\changed-cases.mjs" %*
