# Installs the extracted Ark Code agent release in this directory.
# Usage: powershell -ExecutionPolicy Bypass -File .\install.ps1 [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root 'install.mjs') @args
exit $LASTEXITCODE
