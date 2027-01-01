# AllInCode-MCP — Modular Cloud MCP Gateway & Local Coding Node

[![Release: v1.1.2](https://img.shields.io/badge/Release-v1.1.2-brightgreen.svg)](https://github.com/cortexgmail-arch/allincode-mcp/releases/tag/v1.1.2)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cortexgmail-arch/allincode-mcp)

**Turn any cloud AI client (Gemini, Claude, ChatGPT, or any Streamable HTTP MCP client) into a full-power, sandboxed software engineer connected directly to your local machine — with one double-click and zero open ports.**

AllInCode-MCP pairs a **Cloudflare Workers + Durable Objects (SQLite)** Hub-and-Spoke MCP Gateway with a hardened, zero-open-port **Local/VPS Coding Node** (`node-core-mcp`, `codebase-memory-mcp`, `ripgrep`, `ast-grep`, and `Serena` LSP), plus direct Edge proxying to remote MCP servers like **GitHub MCP** — all behind **one single endpoint**.

---

## Why AllInCode-MCP?

- **One-Click Setup & Auto-Updates:** Double-click **`Start-AllInCode.bat`** on Windows (or run `./start.sh` on Linux/macOS). It installs and SHA-256 verifies every native binary, builds the monorepo, compiles a tiny `~21 KB` native Windows System Tray supervisor (zero Electron), deploys your Cloudflare Worker, configures secrets, and auto-registers all local MCP connectors. After a `git pull`, running it again automatically rebuilds, redeploys without overwriting secrets, and relaunches.
- **Precision Over Guesswork (4-Layer Tooling):** Instead of dumping raw files into context, your AI gets surgical tools: **SHA-256 guarded atomic edits**, **ripgrep + AST structural search**, a **persistent code knowledge graph (`codebase-memory-mcp`)**, **semantic LSP symbol navigation (`Serena`)**, and **24/7 Cloud Scratchpad + Remote MCPs** (such as GitHub `gh_*`).
- **Hardened Security by Design:**
  - **Zero open inbound ports** — outbound HTTPS-443 Poll Bridge or HTTP/2 Cloudflare Tunnel only.
  - **Gateway-enforced `*.local.json` secret boundary** across **every** connector (blocking secret config leaks even through third-party local servers like Serena or CBM).
  - **Real Linux Docker/WSL2 Sandboxing** via `wsl.exe --exec` (immune to WSL2 host shell expansion), `--network=none`, `--cap-drop=ALL`, `no-new-privileges`, non-root `uid=1000`, CPU/RAM caps, strict timeouts, and guaranteed zero orphan containers.
  - **AI-Lock (`ai_locked`) & Kill Switch** — lock sensitive tools (like `git_push`) from AI overrides, flip connectors to `read_only`, or cut all traffic instantly from the `/admin` UI.
- **Built for Speed & Real-World Networks:** Non-blocking parallel dispatch (`MAX_IN_FLIGHT = 24`), fair Round-Robin channel draining, gzip-compressed replies, automatic dead `127.0.0.1` proxy bypass, circuit breakers, idempotent retries with jitter, and DO SQLite offline async queueing.
- **Model-Agnostic & Zero Ban Risk:** Your remote AI client is the sole brain — no local LLM loop, no OAuth scraping, and 100% MIT-licensed core.

---

## What's New in v1.1.2

- **Next-Gen Cloud Scratchpad & Anti-Rot Safeguards (Gateway):**
  - Added **`scratch_append`** for incremental logs/checklists without rewriting entire documents (supports custom `separator`, preserves existing TTL, enforces 256 KB UTF-8 cap, `expected_sha256`, `request_id`, and `kill_switch`).
  - Added **`scratch_search`** for fast text search across active scratchpad entries (`prefix`, `case_sensitive`, `max_results`, `include_stale`) returning 1-based line numbers and compact snippets.
  - Added **`expected_sha256`** optimistic concurrency control to `scratch_write` and `scratch_append` (throws `SHA256_MISMATCH` on concurrent edits).
  - Upgraded **`scratch_list`** with newest-first sorting (`updated_at DESC`), `age_hours`, `is_stale` (default `168h` / 7 days), `stale_count`, and `include_stale: false` filtering to prevent multi-month/multi-agent clutter.
  - Extended **`scratch_delete`** to support bulk cleanup by `prefix` and safe stale-only pruning (`only_stale: true`), plus refreshed MCP `instructions` for handoff briefs (`<project>/handoff.md`) and compaction-resistant decisions (`<project>/decisions.md`).
- **Hardened `job_run` / `job_logs` & New `job_list` Tool (Local Node):**
  - Ordered **`commands[]`** array with fail-fast `stop_on_error` (default `true`) preserving exact non-zero exit codes, eliminating fragile Windows shell chaining.
  - Auto-prefers **`pwsh` (PowerShell 7)** on Windows when installed (falling back to Windows PowerShell 5.1) and injects `PYTHONUNBUFFERED=1` + `NO_COLOR=1` for instant unbuffered streaming.
  - Default **ANSI escape stripping** (`strip_ansi: true`) in `job_run` and `job_logs` while keeping exact raw byte offsets, plus **`wait_seconds`** long-polling on `job_logs` (0–15 s) to eliminate busy-polling.
  - Fixed late stdout/stderr chunk race after timeout markers and added **`job_list`** (`status`, `limit`) so agents can inspect active or recent background jobs.

### Highlights from v1.1.0

- **Eliminated WSL2 Host Shell Expansion (`P0`):** Switched Docker-over-WSL2 execution to `wsl.exe --exec` so shell expressions (`$?`, `$(...)`, `$VAR`) never evaluate on the WSL2 host before reaching the container.
- **Gateway-Level Secret Boundary Across All Connectors (`P0`):** `*.local.json` protection is now enforced centrally at the Cloudflare Gateway across `node-core`, `Serena`, and `CBM`, alongside `search_code` glob-bypass blocking and `literal: true` fixed-string search.
- **Remote MCP Text Resource Normalization & Cold-Start Resilience (`P1`):** Normalized embedded `{ type: "resource", resource: { text } }` blocks from remote MCP servers, added non-blocking WSL2 Docker warm-up with `15 s` cold probe + `1x` retry, forced UTF-8 in PowerShell, and fixed HTTP 500 on `poll://` connectors after `MASTER_KEY` rotation.

---

## 4-Layer Tooling Stack (One Endpoint, 60–100+ Tools)

| Layer | Engine | What It Gives Your AI |
| --- | --- | --- |
| **1. Core Execution & Files** | `node-core-mcp` | Jailed `fs_tree`, `fs_read`, atomic SHA-256 `fs_edit_safe`, `ripgrep` text/literal + `ast-grep` AST search, hardened Docker/WSL2 or native `job_run` / `job_logs` / `job_stop`, and `verify_project` (Node/Vitest, Python, Rust) |
| **2. Code Knowledge Graph** | `codebase-memory-mcp` | Indexed repo architecture, caller/callee tracing, impact analysis (`detect_changes`), and multi-hop Cypher queries without re-reading entire codebases |
| **3. Semantic LSP** | `Serena` (optional, default ON) | Symbol-level outlines, declarations, implementations, referencing symbols, and safe symbol-aware edits across languages |
| **4. Edge & Remote MCPs** | Cloudflare Gateway + DO SQLite | 24/7 Cloud Scratchpad (`256 KB` UTF-8, TTL, SHA-256), Offline Async Queue (`24h` TTL), and direct Edge proxying to remote MCP servers (e.g. GitHub `gh_*`, GitLab) with AES-GCM-256 encrypted headers |

---

## Hub-and-Spoke Architecture

```text
Remote AI Client (Streamable HTTP + Bearer / OAuth)
   │
   ▼
Cloudflare Worker Gateway + GatewayStateDO (SQLite, zero KV)
   ├── Gateway Security Policy (*.local.json boundary, AI-Lock, Read-Only, Kill Switch)
   ├── Cloud Scratchpad (scratch_write / read / list / delete — 256 KB UTF-8, TTL, SHA-256)
   ├── Offline Async Queue (queue_status / queue_drain, 24h TTL)
   ├── Remote Cloud MCP Connectors (GitHub gh_*, GitLab, etc. — 24/7 direct from Edge)
   ├── 3-Tab /admin UI (AES-GCM-256 vault, tool policies, live circuit-breaker telemetry, audit logs)
   └── Outbound HTTPS-443 Poll Bridge (6 staggered pollers, gzip) or Cloudflare Tunnel (HTTP/2)
          │
          ▼
Local / VPS Node (127.0.0.1:8788, never 0.0.0.0)
   └── tbxark/mcp-proxy
          ├── node-core-mcp (fs_*, search_code, session_init, job_*, verify_project, Docker/WSL2)
          ├── codebase-memory-mcp (CBM code knowledge graph)
          └── Serena LSP (optional standalone GPL-3.0 external process)
```

---

## Download Size, Disk Footprint & Install Time

| Component | Download Size | Disk Footprint | Install Time |
| --- | ---: | ---: | ---: |
| `git clone` (source & docs) | `< 2 MB` | `< 5 MB` | `< 10 sec` |
| `npm install` + build (`wrangler`, `vitest`, `zod`, `@modelcontextprotocol/sdk`) | `~80–120 MB` | `~250–350 MB` | `1–3 min` |
| Native binaries (`cloudflared`, `mcp-proxy`, `codebase-memory-mcp`, `ast-grep`, `ripgrep`, `uv`) | `~160–250 MB` | `~460–530 MB` | `1–3 min` |
| **Total (default stack)** | **`~240–370 MB`** | **`~710 MB – 1 GB`** | **`3–8 min`** |

*(Serena LSP is installed by default via `uv` unless `-SkipSerena` / `--skip-serena` is passed; language-server runtime RAM/disk depends on enabled languages.)*

---

## Quick Start

### Fastest Way (One-Click Setup)
1. **Clone** (or download & extract the Source Code zip from [Releases](https://github.com/cortexgmail-arch/allincode-mcp/releases)):
   ```bash
   git clone https://github.com/cortexgmail-arch/allincode-mcp.git
   cd allincode-mcp
   ```
2. **Run the one-click launcher:**
   - **Windows:** Double-click **`Start-AllInCode.bat`** in the repository root folder. It runs the entire setup in one window: installs & verifies tools, safely detects any existing Docker Engine (native runtime is active by default — pass `-WithDocker` to opt into pre-flight checked WSL2 + Docker Desktop auto-install without risking Hyper-V/driver freezes), compiles `AllInCodeTray.exe` in the repo root, deploys your Cloudflare Worker (reusing any saved Wrangler session or opening browser OAuth automatically with retries), lets you set your own **Admin Password** on first setup, auto-fills `configs/tray.local.json`, and launches **`AllInCodeTray.exe`** automatically. Re-running `Start-AllInCode.bat` after a `git pull` automatically detects the new commit, stops any running Tray, rebuilds, redeploys (preserving your secrets — with zero Enter prompts), and relaunches.
   - **Linux / macOS:** Run `./start.sh` (also auto-detects new commits after `git pull`).
3. **Connect your AI Client:** On first launch, all 3 local connectors (**Local Node**, **Local CBM**, **Local Serena**) auto-register and auto-probe automatically. Right-click the blue **AI** tray icon → **Open Admin UI**, sign in with the **Admin Password** you created, and copy your **MCP Endpoint URL** and **OAuth Client ID / Client Secret** (or `MCP_CLIENT_TOKEN`) into Gemini, Claude, or your MCP client.
4. *(Optional)* **Add Remote MCP Servers (e.g., GitHub):** In the `/admin` UI → **MCP Servers**, add `https://api.githubcopilot.com/mcp/` with prefix `gh_` and your GitHub PAT to combine remote GitHub tools seamlessly with your local coding node.

---

### Manual Step-by-Step (Power Users)

#### 1. Local Install
Installs npm dependencies, builds in dependency order (`shared → node-core → gateway`), downloads & SHA-256 verifies all companion binaries (`cloudflared`, `mcp-proxy`, `codebase-memory-mcp`, `ast-grep`, `rg`, `uv`), installs Serena LSP by default, safely detects an existing Docker Engine on Windows without touching Hyper-V/WSL2 unless `-WithDocker` is explicitly passed (with pending-reboot, `HypervisorPresent` + `SLAT`, BIOS VT-x/AMD-V, antivirus conflict, and `.wslconfig` memory-cap guards), and generates a random `LOCAL_PROXY_AUTH_TOKEN` for `configs/mcp-proxy.local.json`. On Windows, this step also compiles `AllInCodeTray.exe` right into the **repository root** plus a Desktop shortcut (`AllInCode MCP Tray.lnk` — gitignored):

**Windows (PowerShell 5.1):**
```powershell
.\scripts\install.ps1
# Optional: opt-in WSL2 + Docker Desktop auto-install (with pre-flight safety guards)
# .\scripts\install.ps1 -WithDocker
# Optional: skip Serena LSP or all Docker checks
# .\scripts\install.ps1 -SkipSerena -SkipDocker
```
**Linux / macOS (Bash):**
```bash
./scripts/install.sh
# Optional: ./scripts/install.sh --skip-serena
```

#### 2. Cloudflare Deploy (Set Your Admin Password & Auto-Configure)
Supports `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (env or masked prompt) **or** browser OAuth (`npx wrangler login`). During first-time setup, you **choose and confirm your own `ADMIN_PASSWORD`** (or press Enter to auto-generate one). All other secrets (`MASTER_KEY`, `MCP_CLIENT_TOKEN`, `NODE_BRIDGE_TOKEN`, `ADMIN_SECRET_PATH`) are generated and uploaded automatically (preserving existing secrets on re-deploy unless `-RotateSecrets` / `--rotate-secrets` is passed), `GatewayStateDO` SQLite is provisioned (zero KV), and **`configs/tray.local.json`** (gitignored) is populated automatically:

**Windows (PowerShell 5.1):**
```powershell
.\scripts\deploy-cloudflare.ps1
```
**Linux / macOS (Bash):**
```bash
./scripts/deploy-cloudflare.sh
```

#### 3. Launch Local Node, Log In to Admin UI & Connect Your AI Client
- **Windows:** Double-click **`AllInCodeTray.exe`** in the repository root folder (or `AllInCode MCP Tray` on your Desktop). Right-click the blue tray icon → **Open Admin UI**, sign in with your **Admin Password**, and copy your **MCP Endpoint URL** and **OAuth Client ID / Client Secret** (or `MCP_CLIENT_TOKEN`) into your AI client.
- **Linux / macOS:** Open the printed **Admin UI URL**, sign in with your chosen **Admin Password**, and start your local node (`mcp-proxy` + `scripts/poll-bridge.mjs` or Cloudflare Tunnel).

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for Cloudflare Tunnel setup, Zero Trust Service Tokens, key rotation, and Windows/Linux autostart.

---

## 3-Tab `/admin` Control Plane

Self-contained zero-CDN Vanilla HTML/CSS/JS protected by Cloudflare Access or HMAC-SHA256 `HttpOnly; Secure; SameSite=Strict` session cookies, brute-force rate limiting, and session-bound CSRF tokens:

1. **MCP Servers** — Add/edit/delete cloud MCP connectors and tunnel nodes, Bearer or Zero Trust headers (`CF-Access-Client-Id` / `CF-Access-Client-Secret`), inline **Enabled** & **Read-Only** switches, **Test Connection** diagnostics, **Rotate Token**, and live telemetry pills (`CB: CLOSED/HALF_OPEN/OPEN`, `RTT`, failure count).
2. **Local Tools** — Toggle Default-ON local tools/bundles (`cbm`, `serena`, `playwright`, `python_bundle`, `rust_bundle`, `fs_edit_safe`, `job_run`, `verify_project`, `git_push`), control **Auto-AI-Detect**, and check **Lock from AI (`ai_locked`)** to prevent AI sessions from enabling or disabling specific tools.
3. **Settings & Security** — Global **Kill Switch**, zero-downtime `MASTER_KEY` **Re-Encrypt All Connectors**, runtime/resource limits (`docker`/`native`, `MAX_CPU`, `MAX_RAM`, `MAX_DISK`, `15%` RAM safety margin), live Audit Log viewer, and secret-free metadata backup export/import.

---

## Unstable, Slow & Flaky Internet Resilience

- **HTTP/2 Redundant Tunnel:** `setup-tunnel-windows.ps1` and `setup-tunnel-linux.sh` default to `cloudflared tunnel --protocol http2 --ha-connections 4 --retries 0 run --url http://127.0.0.1:8788` (token passed via `TUNNEL_TOKEN` env var) to survive UDP/QUIC throttling and packet loss.
- **HTTPS-443 Outbound Poll Bridge:** `scripts/poll-bridge.mjs` runs **6 staggered outbound HTTPS-443 pollers** against `/node-poll/*` with **non-blocking parallel dispatch (`MAX_IN_FLIGHT = 24`)** (zero Head-of-Line Blocking), **fair Round-Robin channel draining** across `node`, `cbm`, and `serena`, **immediate aborted-poller eviction + LIFO freshest-waiter selection + retryable `poll://` probes** (surviving `ECONNRESET` drops cleanly), Windows System Proxy auto-detection with dead `127.0.0.1` loopback bypass (`400 ms` TCP probe), gzip-compressed replies, local readiness gating, Serena `notifications/initialized` handshake completion, and tuned Gateway timeouts (`45 s` `tools/list`, `60 s` `tools/call`).
- **Smart Concurrency Backpressure, Async Verification & Clean Windows Logs:** Under heavy parallel bursts, `job_run` automatically clamps `wait_seconds` to `<= 1 s` when 2+ jobs are already running and `verify_project` clamps to `<= 2 s` when another verification is running (returning `status: "running"`, `ok: null`, and ANSI-stripped Vitest/Node/Python/Rust diagnostics once complete) so MCP clients never hit `DEADLINE_EXCEEDED`. `job_run` / `job_logs` also force UTF-8 in PowerShell 5.1 and auto-normalize mixed **UTF-16LE** output from native Windows tools (such as `wsl.exe`) to clean UTF-8 with zero `\u0000` artifacts.
- **Workspace Secret & Runtime Guardrails:** The Cloudflare Gateway and `node-core` jointly block `*.local.json` secret configs (`ACCESS_DENIED` / HTTP 403) across all connectors, while `node_status` reports exact host shell syntax (`windows-powershell-5.1` with `;` vs `bash` with `&&`), Serena LSP availability/version, and granular Docker state (`docker_status`: `ready` | `daemon_stopped` | `not_installed`, `docker_detail`, background WSL2 warm-up, `15 s` cold probe + `1x` retry, and direct Windows `docker.exe` path fallback).
- **Windows System Tray Supervisor:** `AllInCodeTray.exe` (compiled via built-in .NET `csc.exe`, ~21 KB, zero Electron) runs `mcp-proxy`, `Serena`, and `poll-bridge.mjs` completely hidden with a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object so exiting guarantees zero orphan processes. Optional `Start with Windows` toggle is **OFF by default**.
- **Safe Adaptive Retry with Jitter:** Transient `502`/`503`/`504` and network/timeout errors retry up to 2 times (`~250 ms` → `~750 ms`) **only** on read-only tools (`readOnlyHint: true`) or calls carrying a `request_id` — never auto-retrying non-idempotent mutations.
- **Per-Connector Circuit Breaker:** Opens after 3 consecutive network/timeout failures for `20 s` (fast-failing with `NODE_OFFLINE` in `< 5 ms`), then probes once in `HALF_OPEN`.
- **Automatic `job_id` Owner Routing:** `job_logs` and `job_stop` automatically route to the tunnel node that owns `job_id` even when `node_id` is omitted.
- **DO SQLite Offline Async Queue:** Interactive tools fail fast with `NODE_OFFLINE`; `job_run(queue_if_offline: true)` buffers with 24h TTL and drains automatically on reconnect (`POST /test` or `queue_drain`).
- **Self-Healing Watchdog:** `scripts/node-watchdog.ps1` + `scripts/install-autostart-windows.ps1` (or `systemd` `Restart=always` on Linux) restart `mcp-proxy` on crash and prune expired job logs (`> 7 days`).

---

## License & Commercial Hygiene

- **Core Monorepo:** [MIT License](LICENSE) — safe for personal, team, and commercial BYO-Account SaaS deployments.
- **Bundled / Referenced Tools:** `cloudflared` (Apache-2.0), `tbxark/mcp-proxy` (MIT), `codebase-memory-mcp` (MIT), `ripgrep` (MIT/Unlicense), `ast-grep` (MIT).
- **Optional / External Add-on & Sandbox Image:** `Serena` (`GPL-3.0-or-later`) is **not** bundled in the repository; it is installed separately as an external process by default unless `-SkipSerena` / `--skip-serena` is passed. `docker/Dockerfile.devnode` provides the lightweight **Python sandbox image** for `v1.1.2` (add Rust/Node/CBM toolchains separately if needed inside containers).
