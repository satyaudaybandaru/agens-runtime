#!/usr/bin/env bash
# =============================================================================
# agens installer launcher — Linux and macOS       (Windows: install.ps1)
# -----------------------------------------------------------------------------
# This file only checks that Node.js can run the shared installer core. All
# dependency checks, modes, MCP registration, shortcuts, and the engine service
# live in install.mjs so every platform behaves the same way.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE="$SCRIPT_DIR/install.mjs"
MIN_MAJOR=22
MIN_MINOR=12

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n   [xx] %s\n\n' "$*" >&2; exit 1; }

if ! command -v node >/dev/null 2>&1; then
  bold "Node.js 22.12 or newer is required."
  printf '\n   Node.js was not found on PATH. Install it, then run this again.\n'
  printf '     Linux:  https://nodejs.org/  (or nvm install 24)\n'
  printf '     macOS:  https://nodejs.org/  (or: brew install node)\n\n'
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
NODE_MINOR="$(node -p 'Number(process.versions.node.split(".")[1])' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt "$MIN_MAJOR" ] || { [ "$NODE_MAJOR" -eq "$MIN_MAJOR" ] && [ "$NODE_MINOR" -lt "$MIN_MINOR" ]; }; then
  fail "Node $(node --version 2>/dev/null) is too old; agens needs ${MIN_MAJOR}.${MIN_MINOR}+.
     Install a newer Node and run this again. With nvm: nvm install 24 && nvm use 24"
fi

if [ ! -f "$CORE" ]; then
  REPO_URL="${AGENS_REPO:-}"
  INTO=""
  ARGS=("$@")
  for ((i = 0; i < ${#ARGS[@]}; i++)); do
    case "${ARGS[$i]}" in
      --repo) REPO_URL="${ARGS[$((i + 1))]:-}" ;;
      --repo=*) REPO_URL="${ARGS[$i]#--repo=}" ;;
      --into) INTO="${ARGS[$((i + 1))]:-}" ;;
      --into=*) INTO="${ARGS[$i]#--into=}" ;;
    esac
  done
  [ -n "$REPO_URL" ] || fail "install.mjs is missing next to this launcher.
     Run the installer from a clone of the repository, or pass --repo <git-url>."
  command -v git >/dev/null 2>&1 || fail "Git is required to clone agens. Install Git, or run from a clone."
  DEST="${INTO:-$HOME/agens}"
  if [ -d "$DEST/.git" ]; then
    bold "Updating $DEST"
    git -C "$DEST" pull --ff-only || fail "could not update $DEST"
  elif [ -e "$DEST" ]; then
    fail "$DEST exists but is not a git repository. Choose another location with --into."
  else
    bold "Cloning agens into $DEST"
    mkdir -p "$(dirname "$DEST")"
    git clone --depth 1 "$REPO_URL" "$DEST" || fail "could not clone $REPO_URL"
  fi
  CORE="$DEST/scripts/install/install.mjs"
  [ -f "$CORE" ] || fail "the cloned checkout has no scripts/install/install.mjs"
fi

exec node "$CORE" "$@"
