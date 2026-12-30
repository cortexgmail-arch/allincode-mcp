#!/usr/bin/env bash
set -euo pipefail

# One-command Cloudflare Worker + Durable Object SQLite deployer (Linux/macOS).
# Supports CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (env or masked prompt)
# OR browser OAuth via `npx wrangler login`. Preserves existing secrets on redeploy
# unless --rotate-secrets is passed.

USE_BROWSER_LOGIN=false
ROTATE_SECRETS=false
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --browser-login) USE_BROWSER_LOGIN=true ;;
    --rotate-secrets) ROTATE_SECRETS=true ;;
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
  echo "[DRY RUN] Would inspect existing secrets via \`wrangler secret list --format json\`."
  if [[ "$ROTATE_SECRETS" == true ]]; then
    echo "[DRY RUN] --rotate-secrets passed: would regenerate ALL 5 secrets."
  else
    echo "[DRY RUN] Would preserve existing secrets and generate ONLY missing secrets among:"
  fi
  echo "  - MASTER_KEY, MCP_CLIENT_TOKEN, NODE_BRIDGE_TOKEN, ADMIN_SECRET_PATH, ADMIN_PASSWORD"
  echo "[DRY RUN] Would run inside packages/gateway:"
  echo "  1. npx wrangler deploy (auto-provisions GatewayStateDO SQLite; zero KV)"
  echo "  2. printf '%s' <val> | npx wrangler secret put <key>"
  echo "  3. Print MCP Endpoint URL, /admin URL, and ONLY newly generated credentials."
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
  fi
fi

# Always validate/prompt CLOUDFLARE_ACCOUNT_ID independently when using API token auth
if [[ -n "${CLOUDFLARE_API_TOKEN:-}" && -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  read -r -p "CLOUDFLARE_ACCOUNT_ID: " ACCT_INPUT
  export CLOUDFLARE_ACCOUNT_ID="$ACCT_INPUT"
fi

DEPLOY_OUT="$(npx wrangler deploy 2>&1)"
echo "$DEPLOY_OUT"
WORKER_URL="$(echo "$DEPLOY_OUT" | grep -Eo 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -n 1 || true)"
WORKER_URL="${WORKER_URL:-https://<your-worker>.workers.dev}"

EXISTING_SECRETS=""
if [[ "$ROTATE_SECRETS" != true ]]; then
  LIST_RAW="$(npx wrangler secret list --format json 2>/dev/null || true)"
  if [[ -n "$LIST_RAW" ]]; then
    EXISTING_SECRETS="$(printf '%s' "$LIST_RAW" | node -e '
      const raw = require("fs").readFileSync(0, "utf8");
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) process.exit(1);
      for (const item of arr) {
        if (item && typeof item.name === "string") console.log(item.name);
      }
    ')"
  fi
fi

has_secret() {
  local target="$1"
  [[ -n "$EXISTING_SECRETS" ]] && printf '%s\n' "$EXISTING_SECRETS" | grep -Fxq "$target"
}

gen_val() {
  local kind="$1"
  case "$kind" in
    MASTER_KEY) node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))" ;;
    MCP_CLIENT_TOKEN|NODE_BRIDGE_TOKEN) node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))" ;;
    ADMIN_SECRET_PATH) node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))" ;;
    ADMIN_PASSWORD) node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))" ;;
  esac
}

NEW_REPORT=""
NEW_ADMIN_PATH=""
USER_CHOSE_ADMIN_PW=false
for key in MASTER_KEY MCP_CLIENT_TOKEN NODE_BRIDGE_TOKEN ADMIN_SECRET_PATH ADMIN_PASSWORD; do
  if [[ "$ROTATE_SECRETS" != true ]] && has_secret "$key"; then
    echo "  [KEEP] Secret already set: $key"
    continue
  fi
  if [[ "$key" == "ADMIN_PASSWORD" && -t 0 ]]; then
    echo ""
    echo "Create your Admin UI password (min 8 chars, or press Enter to auto-generate):"
    while true; do
      read -r -s -p "  New ADMIN_PASSWORD: " PW1
      echo ""
      if [[ -z "$PW1" ]]; then
        val="$(gen_val "$key")"
        break
      fi
      if [[ "${#PW1}" -lt 8 ]]; then
        echo "  Password must be at least 8 characters. Try again (or press Enter to auto-generate)."
        continue
      fi
      read -r -s -p "  Confirm ADMIN_PASSWORD: " PW2
      echo ""
      if [[ "$PW1" != "$PW2" ]]; then
        echo "  Passwords did not match. Try again."
        continue
      fi
      val="$PW1"
      USER_CHOSE_ADMIN_PW=true
      break
    done
  else
    val="$(gen_val "$key")"
  fi
  printf '%s' "$val" | npx wrangler secret put "$key" >/dev/null
  echo "  [OK]   Secret uploaded: $key"
  if [[ "$key" == "ADMIN_PASSWORD" && "$USER_CHOSE_ADMIN_PW" == true ]]; then
    NEW_REPORT="${NEW_REPORT}    $(printf '%-18s: %s' "$key" '<saved — your chosen password>')"$'\n'
  else
    NEW_REPORT="${NEW_REPORT}    $(printf '%-18s: %s' "$key" "$val")"$'\n'
  fi
  if [[ "$key" == "ADMIN_SECRET_PATH" ]]; then
    NEW_ADMIN_PATH="$val"
  fi
done

echo ""
echo "================================================================"
echo "DEPLOYMENT COMPLETE:"
echo "  MCP Endpoint URL  : ${WORKER_URL}/mcp"
if [[ -n "$NEW_ADMIN_PATH" ]]; then
  echo "  Admin UI URL      : ${WORKER_URL}/${NEW_ADMIN_PATH}/admin"
else
  echo "  Admin UI URL      : ${WORKER_URL}/<existing ADMIN_SECRET_PATH>/admin"
fi
if [[ -z "$NEW_REPORT" ]]; then
  echo "  All 5 secrets were preserved (pass --rotate-secrets to rotate)."
else
  echo "  NEWLY CONFIGURED SECRETS (save now — shown once):"
  printf '%s' "$NEW_REPORT"
fi
echo ""
echo "NEXT STEPS:"
echo "  1. Open your Admin UI URL in a browser and sign in with your ADMIN_PASSWORD."
echo "  2. In Admin UI, copy your MCP Endpoint URL and OAuth Client ID / Secret (or MCP_CLIENT_TOKEN) into your AI client."
echo "  3. Start your local node (mcp-proxy + scripts/poll-bridge.mjs or cloudflared tunnel)."
echo "================================================================"
