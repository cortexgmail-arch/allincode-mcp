# Production Deployment Guide — AllInCode MCP Gateway & Local Coding Node

This runbook deploys the Cloudflare Worker Gateway + SQLite Durable Object (`GatewayStateDO`), secures your local Windows or Linux VPS node behind Cloudflare Tunnel + Zero Trust (zero open inbound ports), and connects any remote MCP client.

---

## 1. Generate Secrets (Never Commit to Git)

Run locally (PowerShell or bash) to generate cryptographically random values:

```bash
# MASTER_KEY (must decode to exactly 32 bytes for AES-GCM-256)
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"

# MCP_CLIENT_TOKEN (Bearer token for remote MCP clients)
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

# ADMIN_SECRET_PATH (non-guessable URL path prefix)
node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))"

# ADMIN_PASSWORD (only required if CF_ACCESS_ENABLED is not "true")
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
```

---

## 2. Configure Cloudflare Worker Secrets & Deploy `packages/gateway`

> **Important:** Never set `ALLOW_LOOPBACK_DEV="true"` in production or in `wrangler.toml`.

```bash
cd packages/gateway

# Set encrypted Worker secrets
npx wrangler secret put MASTER_KEY
npx wrangler secret put MCP_CLIENT_TOKEN
npx wrangler secret put NODE_BRIDGE_TOKEN
npx wrangler secret put ADMIN_SECRET_PATH
npx wrangler secret put ADMIN_PASSWORD
# Optional: set CF_ACCESS_ENABLED="true" if protecting /<ADMIN_SECRET_PATH>/admin with Cloudflare Access

# Deploy Worker + Durable Object SQLite migrations (v1 + v2)
npx wrangler deploy
```

Note your deployed Worker URL: `https://<worker>.<subdomain>.workers.dev` (or custom domain).
Verify liveness: `GET https://<worker>.<subdomain>.workers.dev/health` → `{"ok":true,"service":"allincode-mcp"}`.

### Zero-Downtime `MASTER_KEY` Rotation
1. `npx wrangler secret put PREVIOUS_MASTER_KEY` (paste current `MASTER_KEY`).
2. `npx wrangler secret put MASTER_KEY` (paste new 32-byte base64 key).
3. Open `/<ADMIN_SECRET_PATH>/admin` → **Settings & Security** → click **Re-Encrypt All Connectors**.
4. Verify all connectors show `key v2`, then optionally clear `PREVIOUS_MASTER_KEY`.

---

## 3. Create Cloudflare Tunnel + Zero Trust Service Token

1. In **Cloudflare Zero Trust → Networks → Tunnels**, create a remotely-managed Tunnel.
2. Add a Public Hostname (e.g., `node-win.yourdomain.com`) with ingress pointing **strictly** to:
   ```
   http://127.0.0.1:8788
   ```
   *(Zero inbound firewall/router ports need to be opened.)*
3. In **Access → Service Auth → Service Tokens**, create a Service Token and copy:
   - `CF-Access-Client-Id`
   - `CF-Access-Client-Secret`
4. In **Access → Applications**, add a Self-Hosted application for `node-win.yourdomain.com` with a **Service Auth** policy allowing that Service Token.
5. Build the monorepo and start `mcp-proxy` + `cloudflared`:

**Windows (PowerShell 5.1):**
```powershell
npm run build
# Start local aggregator (strictly 127.0.0.1:8788)
.\tools\bin\mcp-proxy.exe -config .\configs\mcp-proxy.local.json
# Optional: run Serena 2.1+ LSP natively over Streamable HTTP (protocol 2025-11-25,
# recommended when mcp-proxy 1.8.0 stdio rejects 2025-11-25) and expose via a tunnel route or connector:
# serena start-mcp-server --transport streamable-http --host 127.0.0.1 --port 8791 --agent-interface tools --project-from-cwd --enable-web-dashboard false --open-web-dashboard false

# In a second terminal, start outbound Cloudflare Tunnel:
$env:CLOUDFLARE_TUNNEL_TOKEN = "<YOUR_TUNNEL_TOKEN>"
.\scripts\setup-tunnel-windows.ps1
```

**Linux VPS (bash + optional systemd):**
```bash
npm run build
./tools/bin/mcp-proxy -config ./configs/mcp-proxy.local.json &
CLOUDFLARE_TUNNEL_TOKEN="<YOUR_TUNNEL_TOKEN>" ./scripts/setup-tunnel-linux.sh
# Or emit a hardened systemd unit template:
./scripts/setup-tunnel-linux.sh --print-systemd
```

*(Reference locally-managed ingress template: [configs/cloudflared.example.yml](../configs/cloudflared.example.yml).)*

---

## 4. Configure Connectors & Policies in the 3-Tab `/admin` UI

Open `https://<worker>.<subdomain>.workers.dev/<ADMIN_SECRET_PATH>/admin` and sign in:

1. **Tab 1 — MCP Servers:**
   - **Local Tunnel Node:** Name `win-local`, Type `tunnel_node`, Endpoint URL `https://node-win.yourdomain.com`, open **Custom / Zero Trust Headers** and enter `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Click **Save Server**, then **Test Connection** (verifies `node` + `cbm` and populates cached tools).
   - **Remote Cloud Connectors (GitHub / GitLab):** Name `github`, Type `remote_http_mcp`, Prefix `gh_`, Endpoint URL `https://api.githubcopilot.com/mcp` (or your HTTPS MCP endpoint), Bearer Token = scoped fine-grained PAT. Enable **Read-Only** if desired.
2. **Tab 2 — Local Tools:**
   - Review Default-ON tools (`cbm`, `serena`, `python_bundle`, `rust_bundle`, `fs_edit_safe`, `job_run`, `verify_project`).
   - Keep **`git_push`** unchecked (`enabled=false`, **Lock from AI** checked) unless you explicitly intend to push from the Host Supervisor.
   - Check **Lock from AI** (`ai_locked`) on any tool you want to prevent AI sessions from toggling during `session_init`.
3. **Tab 3 — Settings & Security:**
   - Confirm Kill Switch is off, review `default_runtime` (`docker` with automatic `native` fallback when Docker is absent; on Windows, `scripts/install.ps1` safely detects existing Docker without modifying Hyper-V/WSL2 by default — pass `-WithDocker` to opt into pre-flight checked WSL2 + Docker Desktop setup) and host ceilings (`MAX_CPU`, `MAX_RAM`, `MAX_DISK`, `15%` RAM safety margin).
   - Export a metadata-only backup (`Export Metadata` never contains `encrypted_auth_json`).

---

## 5. Connect a Remote MCP Client

Configure any Streamable HTTP MCP client with:
- **URL:** `https://<worker>.<subdomain>.workers.dev/mcp` (or `/<ADMIN_SECRET_PATH>/mcp`)
- **Header:** `Authorization: Bearer <MCP_CLIENT_TOKEN>`

*(Optional Docker isolated project container image: `docker build -f docker/Dockerfile.devnode -t allincode-devnode:latest .`.)*

---

## 6. Windows Troubleshooting: WSL2 / Hyper-V Freeze or Unexpected Reboot (Kernel-Power 41)

On older Windows PCs whose CPU lacks **SLAT** (Second Level Address Translation / EPT / RVI, typically CPUs without SSE4.2/POPCNT) or where third-party antivirus software conflicts with Hyper-V, activating Windows `VirtualMachinePlatform` / Hyper-V / WSL2 can cause hard freezes or spontaneous Kernel-Power `Event ID 41` reboots. Modern CPUs with VT-x/AMD-V + SLAT work normally with `-WithDocker`.

`scripts/install.ps1` leaves WSL2/Hyper-V untouched by default (and when `-WithDocker` is passed, checks `HypervisorPresent`, SLAT, BIOS virtualization, pending reboots, and conflicting antivirus before proceeding). If you previously enabled WSL2/Hyper-V on an incompatible PC and experience freezes or unexpected reboots:

1. **Inspect the last reboot reasons and Hyper-V hardware support in PowerShell:**
   ```powershell
   Get-WinEvent -FilterHashtable @{LogName='System'; Id=41,1001,1074} -MaxEvents 5 | Format-Table TimeCreated, Id, Message -Wrap
   systeminfo | findstr /i "Hyper-V"
   ```
2. **Cleanly roll back WSL2 & Hyper-V in Administrator PowerShell**, then reboot once from the Start Menu:
   ```powershell
   dism.exe /online /disable-feature /featurename:VirtualMachinePlatform /norestart
   dism.exe /online /disable-feature /featurename:Microsoft-Windows-Subsystem-Linux /norestart
   dism.exe /online /disable-feature /featurename:Microsoft-Hyper-V-All /norestart
   dism.exe /online /disable-feature /featurename:HypervisorPlatform /norestart
   bcdedit /set hypervisorlaunchtype off
   ```
3. Continue running AllInCode on the stable native Windows runtime with `.\Start-AllInCode.bat` (or `.\Start-AllInCode.bat -SkipDocker`).
