#!/bin/sh
# Installs the extracted Ark Code agent release in this directory.
# Usage: ./install.sh [--prefix <path>] [--bin-dir <dir>] [--no-link] [--force]
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$script_dir/install.mjs" "$@"
