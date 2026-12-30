#!/usr/bin/env bash
set -euo pipefail

# Zero Trust outbound Cloudflare Tunnel launcher for Linux VPS.
# Forwards strictly to local loopback http://127.0.0.1:8788 (zero open inbound ports).
#
# Passes the tunnel token via TUNNEL_TOKEN env var (never --token on CLI)
# and places --protocol, --ha-connections, and --retries strictly before `run`.
#
# Usage:
#   ./scripts/setup-tunnel-linux.sh --dry-run
#   CLOUDFLARE_TUNNEL_TOKEN="<token>" ./scripts/setup-tunnel-linux.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCAL_ORIGIN="${LOCAL_ORIGIN:-http://127.0.0.1:8788}"
PROTOCOL="${CLOUDFLARED_PROTOCOL:-http2}"
HA_CONNECTIONS="${CLOUDFLARED_HA_CONNECTIONS:-4}"
RETRIES="${CLOUDFLARED_RETRIES:-0}"
DRY_RUN=false
PRINT_SYSTEMD=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=true; shift ;;
    --print-systemd) PRINT_SYSTEMD=true; shift ;;
    --protocol)
      PROTOCOL="${2:-}"
      shift 2
      ;;
    --protocol=*)
      PROTOCOL="${1#*=}"
      shift
      ;;
    --ha-connections)
      HA_CONNECTIONS="${2:-}"
      shift 2
      ;;
    --retries)
      RETRIES="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "$PROTOCOL" in
  http2|quic|auto) ;;
  *)
    echo "Invalid --protocol '$PROTOCOL'. Expected http2, quic, or auto." >&2
    exit 2
    ;;
esac

if [[ ! "$LOCAL_ORIGIN" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]; then
  echo "Refusing non-loopback LOCAL_ORIGIN '$LOCAL_ORIGIN'. Expected http://127.0.0.1:<port>." >&2
  exit 2
fi

CLOUDFLARED_BIN=""
if [[ -x "$REPO_ROOT/tools/bin/cloudflared" ]]; then
  CLOUDFLARED_BIN="$REPO_ROOT/tools/bin/cloudflared"
else
  CLOUDFLARED_BIN="$(command -v cloudflared || true)"
fi

if [[ "$PRINT_SYSTEMD" == true ]]; then
  UNIT_BIN="${CLOUDFLARED_BIN:-$REPO_ROOT/tools/bin/cloudflared}"
  cat <<EOF
# Save to /etc/systemd/system/allincode-cloudflared.service
# Store TUNNEL_TOKEN=<your-token> inside /etc/allincode/cloudflared.env (chmod 600, root-owned).
[Unit]
Description=AllInCode MCP Zero Trust Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/allincode/cloudflared.env
ExecStart=$UNIT_BIN tunnel --protocol $PROTOCOL --ha-connections $HA_CONNECTIONS --retries $RETRIES run --url $LOCAL_ORIGIN
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
EOF
  exit 0
fi

if [[ -z "$CLOUDFLARED_BIN" ]]; then
  if [[ "$DRY_RUN" == true ]]; then
    CLOUDFLARED_BIN="$REPO_ROOT/tools/bin/cloudflared"
  else
    echo "cloudflared binary not found at $REPO_ROOT/tools/bin/cloudflared or on PATH." >&2
    exit 1
  fi
fi

if [[ "$DRY_RUN" == true ]]; then
  echo "[DRY RUN] Would export TUNNEL_TOKEN=<from CLOUDFLARE_TUNNEL_TOKEN env> and execute:"
  echo "  $CLOUDFLARED_BIN tunnel --protocol $PROTOCOL --ha-connections $HA_CONNECTIONS --retries $RETRIES run --url $LOCAL_ORIGIN"
  echo "Tip: pass --print-systemd to emit the hardened systemd unit template."
  exit 0
fi

if [[ -z "${TUNNEL_TOKEN:-}" ]]; then
  if [[ -z "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
    echo "CLOUDFLARE_TUNNEL_TOKEN (or TUNNEL_TOKEN) environment variable is required (or pass --dry-run)." >&2
    exit 1
  fi
  export TUNNEL_TOKEN="$CLOUDFLARE_TUNNEL_TOKEN"
fi

exec "$CLOUDFLARED_BIN" tunnel --protocol "$PROTOCOL" --ha-connections "$HA_CONNECTIONS" --retries "$RETRIES" run --url "$LOCAL_ORIGIN"
