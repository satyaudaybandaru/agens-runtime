#!/usr/bin/env bash
# =============================================================================
# agens uninstaller launcher — Linux and macOS   (Windows: uninstall.ps1)
# -----------------------------------------------------------------------------
# Checks that Node.js is available, then hands the work to uninstall.mjs.
# Your environments, workspaces, and projects are kept.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE="$SCRIPT_DIR/uninstall.mjs"

if ! command -v node >/dev/null 2>&1; then
  printf '\n   [xx] Node.js is required to run the agens uninstaller.\n\n' >&2
  exit 1
fi

if [ ! -f "$CORE" ]; then
  printf '\n   [xx] uninstall.mjs is missing next to this launcher.\n' >&2
  printf '        Run the uninstaller from a clone of the agens repository.\n\n' >&2
  exit 1
fi

exec node "$CORE" "$@"
