@echo off
rem Checks the orchestrator kit setup of the repo it runs in: runs scripts\doctor.mjs.
rem Usage: orchestrator-kit-doctor, optionally --skip-verify
rem For a person at a cmd or PowerShell prompt. cmd re-reads the arguments, so & | < > ^ %% and double quotes in one are unsafe: & or | can run the rest as a separate command.
rem Agents run the kit's commands from the Bash tool (the sh form), with each argument in single quotes.
node "%~dp0..\scripts\doctor.mjs" %*
