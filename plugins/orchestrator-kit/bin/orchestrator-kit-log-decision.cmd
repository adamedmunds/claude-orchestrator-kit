@echo off
rem Appends one row to a decision log: runs scripts\log-decision.mjs.
rem Usage: orchestrator-kit-log-decision LOGFILE PHASE DECISION WHY PRINCIPLE EVIDENCE RESULT
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\log-decision.mjs" %*
