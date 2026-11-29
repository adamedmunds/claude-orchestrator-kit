@echo off
rem Repo setup for the orchestrator kit for Windows PowerShell and cmd: runs scripts\kit-init.mjs inside the repo.
rem Usage: orchestrator-kit-init, then --mode just-me (the default) or --mode whole-repo, --dry-run, --force
node "%~dp0..\scripts\kit-init.mjs" %*
