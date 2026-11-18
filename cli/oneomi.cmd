@echo off
rem OneOmi CLI entry for Windows. Add this folder to PATH to run `oneomi watch --agent claude`.
rem `oneomi watch` also puts this folder on the agent's PATH so the agent can run `oneomi say`.
node "%~dp0oneomi.mjs" %*
