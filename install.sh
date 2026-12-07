#!/usr/bin/env bash
set -eu

REPO_URL="${KITTO_REPO_URL:-https://github.com/phyzess/kitto.git}"
KITTO_HOME_DIR="${KITTO_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/kitto}"
CONFIG_DIR="$KITTO_HOME_DIR/config"

if ! command -v git >/dev/null 2>&1; then
  echo "kitto install: git is required." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "kitto install: Node.js >=26 is required." >&2
  exit 1
fi

NODE_VERSION="$(node -v 2>/dev/null || echo v0)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if [ "$NODE_MAJOR" -lt 26 ] 2>/dev/null; then
  echo "kitto install: Node.js >=26 is required (found $NODE_VERSION)." >&2
  exit 1
fi

mkdir -p "$KITTO_HOME_DIR"

if [ ! -d "$CONFIG_DIR/.git" ]; then
  if [ -e "$CONFIG_DIR" ]; then
    echo "kitto install: $CONFIG_DIR already exists and is not a Git repository." >&2
    exit 1
  fi
  echo "Cloning Kitto into $CONFIG_DIR..."
  git clone "$REPO_URL" "$CONFIG_DIR"
  printf '{"url":"%s","ref":null}\n' "$REPO_URL" > "$CONFIG_DIR/.git/kitto-bootstrap.json"
else
  echo "Using existing Kitto checkout at $CONFIG_DIR..."
fi

"$CONFIG_DIR/setup.sh" "$@"

case ":${PATH:-}:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    echo ""
    echo "kitto install: add ~/.local/bin to your PATH to run \`kitto\` globally:"
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac
