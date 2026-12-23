@echo off
rem How many tickets the orchestrator may have in flight at once: runs scripts\agent-limit.mjs.
rem Usage: orchestrator-kit-agent-limit [NUMBER, or default]
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\agent-limit.mjs" %*
