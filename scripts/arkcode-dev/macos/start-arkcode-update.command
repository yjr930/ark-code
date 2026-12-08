#!/bin/sh
# Ark Code: starts the new latest version after stopping the running instance, with this folder as the workspace.
# Copy this file to the workspace root, next to the app folder. Finder runs .command files in Terminal.
# ARKCODE_NODE selects the Node.js binary; the default prefers Homebrew node@24, then node on PATH.
cd "$(dirname "$0")" || exit 1
ROOT="$(pwd)"
NODE="${ARKCODE_NODE:-}"
if [ -z "$NODE" ]; then
  for candidate in /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node; do
    [ -x "$candidate" ] && NODE="$candidate" && break
  done
fi
NODE="${NODE:-node}"
exec "$NODE" "$ROOT/app/scripts/arkcode-dev/arkcode.mjs" restart latest "$ROOT"
