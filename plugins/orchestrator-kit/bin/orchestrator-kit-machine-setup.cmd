@echo off
rem Machine setup for the orchestrator kit for Windows PowerShell and cmd: runs scripts\machine-setup.mjs.
rem Usage: orchestrator-kit-machine-setup, then --dry-run (the default) or --apply, and --force
node "%~dp0..\scripts\machine-setup.mjs" %*
