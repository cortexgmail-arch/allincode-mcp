#!/usr/bin/env bash
set -euo pipefail

# One-command Linux/macOS local installer for AllInCode MCP Gateway & Local Coding Node.
# Installs npm workspaces, builds in dependency order, downloads & SHA-256 verifies
# ALL companion binaries (cloudflared, mcp-proxy, codebase-memory-mcp, ast-grep, rg, uv)
# into tools/bin/, installs Serena LSP by default (--skip-serena to opt out), and
# generates configs/mcp-proxy.local.json with mandatory LOCAL_PROXY_AUTH_TOKEN.
#
# Usage:
#   ./scripts/install.sh [--skip-serena] [--force] [--dry-run]

SKIP_SERENA=false
FORCE=false
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --skip-serena) SKIP_SERENA=true ;;
    --with-serena) SKIP_SERENA=false ;; # Backward-compat alias (default is now on)
    --force) FORCE=true ;;
    --dry-run) DRY_RUN=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BIN_DIR="$REPO_ROOT/tools/bin"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS" in
  linux|darwin) ;;
  mingw*|msys*|cygwin*)
    if [[ "$DRY_RUN" == true ]]; then
      OS="linux"
    else
      echo "On Windows, use .\\scripts\\install.ps1 (PowerShell 5.1)." >&2
      exit 1
    fi
    ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64)
    ARCH="amd64"
    RUST_ARCH="x86_64"
    ;;
  arm64|aarch64)
    ARCH="arm64"
    RUST_ARCH="aarch64"
    ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

if [[ "$OS" == "linux" ]]; then
  RUST_TRIPLE="${RUST_ARCH}-unknown-linux-gnu"
  CLOUDFLARED_PATTERN="^cloudflared-linux-${ARCH}$"
else
  RUST_TRIPLE="${RUST_ARCH}-apple-darwin"
  CLOUDFLARED_PATTERN="^cloudflared-darwin-${ARCH}\\.tgz$"
fi

MCP_PROXY_PATTERN="^mcp-proxy_.*_${OS}_${ARCH}\\.tar\\.gz$"
CBM_PATTERN="^codebase-memory-mcp-${OS}-${ARCH}\\.tar\\.gz$"
AST_GREP_PATTERN="^app-${RUST_TRIPLE}\\.zip$"
RG_PATTERN="^ripgrep-.*-${RUST_TRIPLE}\\.tar\\.gz$"
UV_PATTERN="^uv-${RUST_TRIPLE}\\.tar\\.gz$"

CURL_AUTH_ARGS=()
if [[ -n "${GITHUB_TOKEN:-}" ]]; then
  CURL_AUTH_ARGS=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
fi

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print tolower($1)}'
  else
    echo ""
  fi
}

resolve_serena_bin() {
  if command -v serena >/dev/null 2>&1; then
    command -v serena
    return 0
  fi
  if [[ -x "${HOME}/.local/bin/serena" ]]; then
    echo "${HOME}/.local/bin/serena"
    return 0
  fi
  return 1
}

echo "=== AllInCode Local Installer ($OS/$ARCH, $RUST_TRIPLE) ==="
echo "RepoRoot : $REPO_ROOT"
echo "BinDir   : $BIN_DIR"

if [[ "$DRY_RUN" == true ]]; then
  echo ""
  echo "[DRY RUN] Would verify upfront tools: curl, tar, unzip, sha256sum/shasum, node, npm"
  echo "[DRY RUN] Would run: npm install && npm run build (shared -> node-core -> gateway)"
  echo "[DRY RUN] Asset patterns (all SHA-256 verified):"
  echo "  cloudflared         : /$CLOUDFLARED_PATTERN/ (GitHub API asset.digest)"
  echo "  mcp-proxy           : /$MCP_PROXY_PATTERN/ (checksums.txt / digest)"
  echo "  codebase-memory-mcp : /$CBM_PATTERN/ (checksums.txt / digest)"
  echo "  ast-grep            : /$AST_GREP_PATTERN/ (GitHub API asset.digest)"
  echo "  rg                  : /$RG_PATTERN/ (<asset>.sha256 / digest; if missing from PATH)"
  echo "  uv                  : /$UV_PATTERN/ (<asset>.sha256 / digest; if missing from PATH)"
  if [[ "$SKIP_SERENA" == false ]]; then
    echo "[DRY RUN] Would run: uv tool install -p 3.13 serena-agent && serena init"
  else
    echo "[DRY RUN] Skipping Serena LSP (--skip-serena)."
  fi
  if [[ -n "${LOCAL_PROXY_AUTH_TOKEN:-}" ]]; then
    echo "[DRY RUN] Would generate configs/mcp-proxy.local.json with authTokens (from LOCAL_PROXY_AUTH_TOKEN env)."
  else
    echo "[DRY RUN] Would generate a random 32-byte hex LOCAL_PROXY_AUTH_TOKEN in configs/.env.local-proxy and enforce authTokens."
  fi
  exit 0
fi

for cmd in curl tar unzip node npm; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required tool: $cmd" >&2; exit 1; }
done
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  echo "Missing required checksum tool: sha256sum or shasum" >&2
  exit 1
fi

mkdir -p "$BIN_DIR"
(cd "$REPO_ROOT" && npm install && npm run build)

fetch_release_bin() {
  local bin_name="$1"
  local repo="$2"
  local pattern="$3"
  local checksum_pattern="$4"
  local skip_if_on_path="$5"
  local dest="$BIN_DIR/$bin_name"

  if [[ -f "$dest" && "$FORCE" != true ]]; then
    echo "  [SKIP] $bin_name already exists in tools/bin/ (use --force to re-download)."
    return
  fi
  if [[ "$skip_if_on_path" == true && "$FORCE" != true ]] && command -v "$bin_name" >/dev/null 2>&1; then
    echo "  [SKIP] $bin_name already available on PATH."
    return
  fi

  local api_url="https://api.github.com/repos/$repo/releases/latest"
  local meta
  meta="$(curl -fsSL "${CURL_AUTH_ARGS[@]}" -H "User-Agent: allincode-installer" "$api_url" | node -e "
    const fs = require('fs');
    const rel = JSON.parse(fs.readFileSync(0,'utf8'));
    const re = new RegExp(process.argv[1]);
    const csPat = process.argv[2];
    const hit = (rel.assets || []).find(a => re.test(a.name));
    if (!hit) process.exit(1);
    let csUrl = '';
    let csMode = '';
    if (csPat === 'per-asset') {
      const exact = (rel.assets || []).find(a => a.name === hit.name + '.sha256');
      if (exact) { csUrl = exact.browser_download_url; csMode = 'per-asset'; }
    } else if (csPat) {
      const csRe = new RegExp(csPat);
      const csHit = (rel.assets || []).find(a => csRe.test(a.name));
      if (csHit) { csUrl = csHit.browser_download_url; csMode = 'manifest'; }
    }
    const digest = typeof hit.digest === 'string' ? hit.digest : '';
    console.log(JSON.stringify({ tag: rel.tag_name, name: hit.name, url: hit.browser_download_url, csUrl, csMode, digest }));
  " "$pattern" "$checksum_pattern")"

  local dl_url asset_name cs_url cs_mode digest tag_name
  dl_url="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.url);")"
  asset_name="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.name);")"
  cs_url="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.csUrl||'');")"
  cs_mode="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.csMode||'');")"
  digest="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.digest||'');")"
  tag_name="$(echo "$meta" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.tag||'latest');")"

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir:-}"; trap - RETURN' RETURN
  local archive="$tmp_dir/$asset_name"
  curl -fsSL "${CURL_AUTH_ARGS[@]}" "$dl_url" -o "$archive"

  local expected="" source_label=""
  if [[ -n "$cs_url" ]]; then
    local cs_text
    cs_text="$(curl -fsSL "${CURL_AUTH_ARGS[@]}" "$cs_url")"
    if [[ "$cs_mode" == "per-asset" ]]; then
      expected="$(echo "$cs_text" | awk 'NR==1{gsub(/\*/,"",$1); print tolower($1)}')"
      source_label="${asset_name}.sha256"
    else
      expected="$(echo "$cs_text" | awk -v f="$asset_name" '{n=$2; sub(/^\*/,"",n); if(n==f) print tolower($1)}' | head -n 1)"
      source_label="checksum manifest"
    fi
    if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then
      echo "Could not extract valid SHA-256 hash for '$asset_name' from $source_label." >&2
      exit 1
    fi
  elif [[ "$digest" =~ ^sha256:([0-9a-fA-F]{64})$ ]]; then
    expected="$(echo "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')"
    source_label="GitHub API asset.digest"
  else
    echo "No SHA-256 checksum file or GitHub API digest available for '$asset_name'." >&2
    exit 1
  fi

  local actual
  actual="$(sha256_file "$archive")"
  if [[ "$actual" != "$expected" ]]; then
    echo "SHA-256 mismatch for '$asset_name': expected $expected ($source_label), got $actual" >&2
    exit 1
  fi
  echo "    [OK] SHA-256 verified via $source_label (${actual:0:12}...)"

  case "$archive" in
    *.tar.gz|*.tgz) tar -xzf "$archive" -C "$tmp_dir" ;;
    *.zip) unzip -q "$archive" -d "$tmp_dir" ;;
    *) cp "$archive" "$dest"; chmod +x "$dest"; echo "  [OK] Installed $bin_name ($tag_name)"; return ;;
  esac

  local found
  found="$(find "$tmp_dir" -type f -name "$bin_name" | head -n 1 || true)"
  if [[ -z "$found" ]]; then
    echo "Could not locate '$bin_name' inside $archive" >&2
    exit 1
  fi
  cp "$found" "$dest"
  chmod +x "$dest"
  echo "  [OK] Installed $bin_name ($tag_name)"
}

fetch_release_bin "cloudflared" "cloudflare/cloudflared" "$CLOUDFLARED_PATTERN" "" "false"
fetch_release_bin "mcp-proxy" "tbxark/mcp-proxy" "$MCP_PROXY_PATTERN" 'checksums\.txt$' "false"
fetch_release_bin "codebase-memory-mcp" "DeusData/codebase-memory-mcp" "$CBM_PATTERN" '^checksums\.txt$' "false"
fetch_release_bin "ast-grep" "ast-grep/ast-grep" "$AST_GREP_PATTERN" "" "false"
fetch_release_bin "rg" "BurntSushi/ripgrep" "$RG_PATTERN" "per-asset" "true"
fetch_release_bin "uv" "astral-sh/uv" "$UV_PATTERN" "per-asset" "true"

if [[ "$SKIP_SERENA" == false ]]; then
  UV_BIN="$BIN_DIR/uv"
  if [[ ! -x "$UV_BIN" ]]; then
    UV_BIN="$(command -v uv || true)"
  fi
  [[ -n "$UV_BIN" ]] || { echo "uv not found in tools/bin or on PATH." >&2; exit 1; }
  SERENA_BIN="$(resolve_serena_bin || true)"
  if [[ -z "$SERENA_BIN" || "$FORCE" == true ]]; then
    "$UV_BIN" tool install -p 3.13 serena-agent
    SERENA_BIN="$(resolve_serena_bin || true)"
    if [[ -n "$SERENA_BIN" ]]; then
      "$SERENA_BIN" init || true
    fi
  else
    echo "  [SKIP] serena already installed at $SERENA_BIN (use --force to reinstall)."
  fi
else
  echo "  [SKIP] --skip-serena passed; skipping Serena LSP."
fi

# Ensure LOCAL_PROXY_AUTH_TOKEN exists (persisted in gitignored configs/.env.local-proxy)
ENV_FILE="$REPO_ROOT/configs/.env.local-proxy"
PROXY_TOKEN="${LOCAL_PROXY_AUTH_TOKEN:-}"
if [[ -z "$PROXY_TOKEN" && -f "$ENV_FILE" ]]; then
  PROXY_TOKEN="$(grep -E '^LOCAL_PROXY_AUTH_TOKEN=' "$ENV_FILE" | head -n 1 | cut -d= -f2- || true)"
fi
if [[ -z "$PROXY_TOKEN" ]]; then
  PROXY_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  (umask 077 && printf 'LOCAL_PROXY_AUTH_TOKEN=%s\n' "$PROXY_TOKEN" > "$ENV_FILE")
  echo "  [OK] Generated LOCAL_PROXY_AUTH_TOKEN in $ENV_FILE (chmod 600, gitignored)."
fi

# Generate configs/mcp-proxy.local.json from template (always enforces authTokens)
node -e '
  const fs = require("fs");
  const path = require("path");
  const root = process.argv[1];
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "configs/mcp-proxy.example.json"), "utf8"));
  cfg.mcpServers.cbm.command = "tools/bin/codebase-memory-mcp";
  cfg.mcpServers.node.env.WORKSPACE_ROOT = root.replace(/\\/g, "/");
  cfg.mcpProxy.options.authTokens = ["${LOCAL_PROXY_AUTH_TOKEN}"];
  fs.writeFileSync(path.join(root, "configs/mcp-proxy.local.json"), JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "$REPO_ROOT"
echo "  [OK] Generated $REPO_ROOT/configs/mcp-proxy.local.json (authTokens enforced)."

echo "Done. Source configs/.env.local-proxy (export LOCAL_PROXY_AUTH_TOKEN) before starting mcp-proxy, then run ./scripts/deploy-cloudflare.sh."
