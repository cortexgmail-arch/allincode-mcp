#!/usr/bin/env bash
set -euo pipefail

# One-command setup & update launcher for Linux / macOS.
# Automatically runs scripts/install.sh and scripts/deploy-cloudflare.sh on first run
# or whenever a new Git commit is detected after `git pull`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAMP_FILE="$SCRIPT_DIR/logs/.last-built-commit"

CURRENT_COMMIT=""
if command -v git >/dev/null 2>&1; then
  CURRENT_COMMIT="$(git -C "$SCRIPT_DIR" rev-parse HEAD 2>/dev/null || true)"
fi

LAST_BUILT_COMMIT=""
if [[ -f "$STAMP_FILE" ]]; then
  LAST_BUILT_COMMIT="$(tr -d '[:space:]' < "$STAMP_FILE" 2>/dev/null || true)"
fi

COMMIT_CHANGED=0
if [[ -n "$CURRENT_COMMIT" && "$CURRENT_COMMIT" != "$LAST_BUILT_COMMIT" ]]; then
  COMMIT_CHANGED=1
fi

NEED_INSTALL=0
if [[ ! -f "$SCRIPT_DIR/configs/mcp-proxy.local.json" || ! -x "$SCRIPT_DIR/tools/bin/mcp-proxy" || "$COMMIT_CHANGED" -eq 1 ]]; then
  NEED_INSTALL=1
fi

if [[ "$COMMIT_CHANGED" -eq 1 && -f "$SCRIPT_DIR/configs/mcp-proxy.local.json" ]]; then
  echo "[UPDATE DETECTED] New commit (${CURRENT_COMMIT:0:7}) detected. Rebuilding & redeploying..."
fi

if [[ "$NEED_INSTALL" -eq 1 ]]; then
  echo "[Step 1/2] Running local install..."
  "$SCRIPT_DIR/scripts/install.sh" "$@"
fi

echo "[Step 2/2] Deploying Cloudflare Gateway..."
"$SCRIPT_DIR/scripts/deploy-cloudflare.sh"

if [[ -n "$CURRENT_COMMIT" ]]; then
  mkdir -p "$SCRIPT_DIR/logs"
  printf '%s\n' "$CURRENT_COMMIT" > "$STAMP_FILE"
fi
