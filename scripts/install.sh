#!/usr/bin/env bash
set -euo pipefail

# One-command Linux/macOS local installer for AllInCode MCP Gateway & Local Coding Node.
# Usage:
#   ./scripts/install.sh [--with-serena] [--force] [--dry-run]

WITH_SERENA=false
FORCE=false
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --with-serena) WITH_SERENA=true ;;
    --force) FORCE=true ;;
    --dry-run) DRY_RUN=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BIN_DIR="$REPO_ROOT/tools/bin"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

echo "=== AllInCode Local Installer ($OS/$ARCH) ==="
echo "RepoRoot : $REPO_ROOT"
echo "BinDir   : $BIN_DIR"

if [[ "$DRY_RUN" == true ]]; then
  echo ""
  echo "[DRY RUN] Would run: npm install && npm run build"
  echo "[DRY RUN] Would fetch latest cloudflared, mcp-proxy, codebase-memory-mcp, ast-grep -> $BIN_DIR"
  if [[ "$WITH_SERENA" == true ]]; then
    echo "[DRY RUN] Would run: uv tool install -p 3.13 serena-agent && serena init"
  fi
  exit 0
fi

mkdir -p "$BIN_DIR"
(cd "$REPO_ROOT" && npm install && npm run build)

fetch_release_bin() {
  local bin_name="$1"
  local repo="$2"
  local pattern="$3"
  local dest="$BIN_DIR/$bin_name"

  if [[ -f "$dest" && "$FORCE" != true ]]; then
    echo "  [SKIP] $bin_name already exists (use --force to re-download)."
    return
  fi

  local api_url="https://api.github.com/repos/$repo/releases/latest"
  local dl_url
  dl_url="$(curl -fsSL "$api_url" | node -e "
    const fs = require('fs');
    const rel = JSON.parse(fs.readFileSync(0,'utf8'));
    const re = new RegExp(process.argv[1], 'i');
    const hit = (rel.assets || []).find(a => re.test(a.name));
    if (!hit) process.exit(1);
    console.log(hit.browser_download_url);
  " "$pattern")"

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN
  local archive="$tmp_dir/$(basename "$dl_url")"
  curl -fsSL "$dl_url" -o "$archive"

  case "$archive" in
    *.tar.gz|*.tgz) tar -xzf "$archive" -C "$tmp_dir" ;;
    *.zip) unzip -q "$archive" -d "$tmp_dir" ;;
    *) cp "$archive" "$dest"; chmod +x "$dest"; echo "  [OK] Installed $bin_name"; return ;;
  esac

  local found
  found="$(find "$tmp_dir" -type f -name "$bin_name" | head -n 1 || true)"
  if [[ -z "$found" ]]; then
    echo "Could not locate '$bin_name' inside $archive" >&2
    exit 1
  fi
  cp "$found" "$dest"
  chmod +x "$dest"
  echo "  [OK] Installed $bin_name"
}

fetch_release_bin "cloudflared" "cloudflare/cloudflared" "cloudflared-${OS}-${ARCH}$"
fetch_release_bin "mcp-proxy" "tbxark/mcp-proxy" "${OS}.*${ARCH}.*\.tar\.gz$"
fetch_release_bin "codebase-memory-mcp" "DeusData/codebase-memory-mcp" "${OS}.*${ARCH}.*\.tar\.gz$"
fetch_release_bin "ast-grep" "ast-grep/ast-grep" "app-.*${ARCH}.*\.zip$"

if [[ "$WITH_SERENA" == true ]]; then
  command -v uv >/dev/null 2>&1 || { echo "uv is required for --with-serena." >&2; exit 1; }
  uv tool install -p 3.13 serena-agent
  serena init
fi

echo "Done. Next: run ./scripts/deploy-cloudflare.sh (or see docs/DEPLOYMENT.md)."
