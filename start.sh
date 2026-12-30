#!/usr/bin/env bash
set -euo pipefail

# One-command setup launcher for Linux / macOS.
# Runs scripts/install.sh (if not yet installed) and scripts/deploy-cloudflare.sh.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ ! -f "$SCRIPT_DIR/configs/mcp-proxy.local.json" || ! -x "$SCRIPT_DIR/tools/bin/mcp-proxy" ]]; then
  echo "[Step 1/2] Running local install..."
  "$SCRIPT_DIR/scripts/install.sh" "$@"
fi

echo "[Step 2/2] Deploying Cloudflare Gateway..."
"$SCRIPT_DIR/scripts/deploy-cloudflare.sh"
