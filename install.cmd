@echo off
rem Installs the extracted Ark Code agent release in this directory.
rem Usage: install.cmd [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]
setlocal
node "%~dp0install.mjs" %*
exit /b %ERRORLEVEL%
