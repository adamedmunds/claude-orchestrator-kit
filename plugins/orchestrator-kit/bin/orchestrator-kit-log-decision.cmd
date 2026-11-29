@echo off
rem Appends one row to a decision log, for Windows PowerShell and cmd: runs scripts\log-decision.mjs.
rem Usage: orchestrator-kit-log-decision LOGFILE PHASE DECISION WHY PRINCIPLE EVIDENCE RESULT
rem Limitation: cmd re-reads the arguments, so a double quote, percent sign, caret or ampersand in a cell may be mangled. Use Bash for text like that.
node "%~dp0..\scripts\log-decision.mjs" %*
