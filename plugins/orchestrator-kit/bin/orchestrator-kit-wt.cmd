@echo off
rem The orchestrator's ticket worktree command for Windows PowerShell and cmd: runs scripts\worktree.mjs.
rem Usage: orchestrator-kit-wt add TICKET SLUG [--base REF], list, or remove TICKET
node "%~dp0..\scripts\worktree.mjs" %*
