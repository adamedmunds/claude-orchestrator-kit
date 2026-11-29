@echo off
rem The orchestrator's ticket worktree command for Windows PowerShell and cmd: runs scripts\worktree.mjs.
rem Usage: orchestrator-kit-wt add TICKET SLUG [--base REF], list, or remove TICKET
rem Limitation: cmd re-reads the arguments, so an ampersand, caret, percent sign or double quote in one (only a --base REF could have them) may be mangled.
node "%~dp0..\scripts\worktree.mjs" %*
