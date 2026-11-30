@echo off
rem The tests-fail-before check: runs scripts\prove-tests.mjs.
rem Usage: orchestrator-kit-prove-tests --worktree DIR --base REF (--runner node-test or --command TEMPLATE) [--out FILE]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\prove-tests.mjs" %*
