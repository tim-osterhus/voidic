@echo off
setlocal DisableDelayedExpansion
node "%~dp0bin\voidic.mjs" %*
exit /b %errorlevel%
