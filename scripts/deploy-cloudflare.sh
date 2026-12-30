#!/usr/bin/env bash
set -euo pipefail

# One-command Cloudflare Worker + Durable Object SQLite deployer (Linux/macOS).
# Supports CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (env or masked prompt)
# OR browser OAuth via `npx wrangler login`. Generates strong random secrets locally
# and uploads them via `wrangler secret put` without writing secrets to git.

USE_BROWSER_LOGIN=false
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --browser-login) USE_BROWSER_LOGIN=true ;;
    --dry-run) DRY_RUN=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GATEWAY_DIR="$REPO_ROOT/packages/gateway"

echo "=== AllInCode One-Command Cloudflare Deployer ==="
echo "GatewayDir : $GATEWAY_DIR"

if [[ "$DRY_RUN" == true ]]; then
  echo ""
  echo "[DRY RUN] Would authenticate via CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID or npx wrangler login"
  echo "[DRY RUN] Would generate random MASTER_KEY, MCP_CLIENT_TOKEN, ADMIN_SECRET_PATH, ADMIN_PASSWORD"
  echo "[DRY RUN] Would run inside packages/gateway:"
  echo "  1. npx wrangler deploy (auto-provisions GatewayStateDO SQLite; zero KV)"
  echo "  2. npx wrangler secret put MASTER_KEY / MCP_CLIENT_TOKEN / ADMIN_SECRET_PATH / ADMIN_PASSWORD"
  echo "  3. Print MCP Endpoint URL, /admin URL, and credentials ONCE on screen."
  exit 0
fi

cd "$GATEWAY_DIR"

if [[ "$USE_BROWSER_LOGIN" == true ]]; then
  npx wrangler login
elif [[ -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  echo ""
  echo "How to get your Cloudflare API Token & Account ID (takes ~30 seconds):"
  echo "  1. Open: https://dash.cloudflare.com/profile/api-tokens"
  echo "  2. Click \"+ Create token\" -> choose the \"Edit Cloudflare Workers\" template"
  echo "  3. Copy the generated API Token and your Account ID (from Workers & Pages sidebar or dashboard URL)"
  echo ""
  read -r -s -p "Paste CLOUDFLARE_API_TOKEN (or press Enter for browser OAuth login): " TOKEN_INPUT
  echo ""
  if [[ -z "$TOKEN_INPUT" ]]; then
    npx wrangler login
  else
    export CLOUDFLARE_API_TOKEN="$TOKEN_INPUT"
    if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
      read -r -p "CLOUDFLARE_ACCOUNT_ID: " ACCT_INPUT
      export CLOUDFLARE_ACCOUNT_ID="$ACCT_INPUT"
    fi
  fi
fi

MASTER_KEY="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")"
MCP_CLIENT_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
ADMIN_SECRET_PATH="$(node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")"
ADMIN_PASSWORD="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))")"

DEPLOY_OUT="$(npx wrangler deploy 2>&1)"
echo "$DEPLOY_OUT"
WORKER_URL="$(echo "$DEPLOY_OUT" | grep -Eo 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -n 1 || true)"
WORKER_URL="${WORKER_URL:-https://<your-worker>.workers.dev}"

printf '%s' "$MASTER_KEY" | npx wrangler secret put MASTER_KEY >/dev/null
printf '%s' "$MCP_CLIENT_TOKEN" | npx wrangler secret put MCP_CLIENT_TOKEN >/dev/null
printf '%s' "$ADMIN_SECRET_PATH" | npx wrangler secret put ADMIN_SECRET_PATH >/dev/null
printf '%s' "$ADMIN_PASSWORD" | npx wrangler secret put ADMIN_PASSWORD >/dev/null

echo ""
echo "================================================================"
echo "DEPLOYMENT COMPLETE — SAVE THESE CREDENTIALS NOW (shown once):"
echo "  MCP Endpoint URL  : ${WORKER_URL}/mcp"
echo "  Admin UI URL      : ${WORKER_URL}/${ADMIN_SECRET_PATH}/admin"
echo "  MCP_CLIENT_TOKEN  : ${MCP_CLIENT_TOKEN}"
echo "  ADMIN_PASSWORD    : ${ADMIN_PASSWORD}"
echo "  ADMIN_SECRET_PATH : ${ADMIN_SECRET_PATH}"
echo "  MASTER_KEY        : ${MASTER_KEY}"
echo "================================================================"
