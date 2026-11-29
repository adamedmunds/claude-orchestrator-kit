@echo off
rem Checks the orchestrator kit setup of the repo it runs in, for Windows PowerShell and cmd: runs scripts\doctor.mjs.
rem Usage: orchestrator-kit-doctor, optionally --skip-verify
node "%~dp0..\scripts\doctor.mjs" %*
