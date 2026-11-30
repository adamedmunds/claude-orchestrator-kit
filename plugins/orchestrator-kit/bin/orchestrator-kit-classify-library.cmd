@echo off
rem Sorts the failures of a whole acceptance-library run: runs scripts\classify-library.mjs.
rem Usage: orchestrator-kit-classify-library --worktree DIR --report FILE --ticket KEY --branch-url URL --base-url URL-or-none ...
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\classify-library.mjs" %*
