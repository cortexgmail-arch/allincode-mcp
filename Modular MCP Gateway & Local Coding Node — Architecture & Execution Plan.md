# **Modular MCP Gateway & Local Coding Node — Architecture & Execution Plan**

**Date:** December 29, 2026  
**Status:** Architecture Audited & Refined (v1.3 — Contradictions Resolved, Tabbed Admin UI/AI-Lock & Unstable-Network Resilience Blueprint Added)  
**Scope:** Remote MCP Gateway on Cloudflare Edge \+ Dynamic Token/Connector Admin UI \+ Cross-Platform Local/VPS Coding Node (Windows & Linux) \+ Commercialization Blueprint

# **1\. Executive Summary & Core Principle**

This project builds a fast, secure, model-agnostic **Hub-and-Spoke MCP Gateway** where **the remote AI client connected via MCP is the sole reasoning brain**, and all local/VPS components act as high-speed, zero-login, open-source developer tools.

* **Cloudflare-Only Boundary:** The remote MCP client only ever communicates with the Cloudflare Worker gateway. The local workstation or VPS only communicates with Cloudflare via an encrypted outbound tunnel/polling channel (zero open inbound ports, zero exposed IPs).  
* **Zero Lock-In & Zero Ban Risk:** No proprietary IDE login workarounds, no OAuth token extraction, and no running a redundant LLM loop inside local tools.  
* **Commercial Readiness:** All core proprietary code resides in the Cloudflare Gateway & Control Plane, while local tooling relies primarily on permissive open-source licenses (MIT / Apache-2.0) to support future monetization (1–2 year SaaS/BYO-Account horizon).

# **2\. High-Level Architecture (Hub-and-Spoke)**

All traffic flows through a single Cloudflare Worker endpoint that routes requests cleanly by workload type:

1. **Remote AI Client (MCP Client)** connects via HTTPS to `https://<worker>.<domain>/<SECRET_PATH>`.  
2. **Cloudflare Worker Gateway (Control Plane & Router)** handles authentication, connector routing, namespace prefixing, per-connector Read-Only mode, Kill Switch, audit logging, and caching.  
3. **Cloud Connectors (Direct from Edge — Available 24/7):** Cloud API MCP servers (GitHub MCP Server, GitLab MCP Server, Notion, Slack, etc.) connect directly from Cloudflare Edge without passing through the local PC/VPS. If the home PC or VPS is offline, cloud repositories and issues remain fully accessible.  
4. **Cloud Scratchpad (Optional Working Memory):** Lightweight optional storage backed by Durable Objects (SQLite) and R2 for plans, checklists, patches, and test outputs when the local node is offline or between sessions.  
5. **Cloudflare Tunnel \+ Zero Trust (`cloudflared`)** provides a locked-down Service Token tunnel to each registered **Windows PC or Linux VPS node**.  
6. **Local/VPS Coding Node (Tool Aggregator \+ Open-Source Developer Stack):** A lightweight MCP aggregator exposing structural code intelligence, fast search, file editing, unified build/verify checks, and sandboxed shell execution.

# **3\. Compliance, Terms of Service & Licensing Guardrails**

## **3.1 Google Antigravity Policy Compliance (Optional Adapter Only)**

Per the revised December 2026 Antigravity terms documented in [Sharkly's policy breakdown](https://sharkly.ai/blog/antigravity-third-party-tools-policy/), calling Antigravity is optional and outside the core zero-login stack. If ever added as an optional BYO-Account adapter:

* **Allowed:** Calling the unmodified Antigravity CLI in headless mode (`agy -p`) or wrapping it via the Agent Client Protocol (ACP) over `stdin`/`stdout` where Antigravity manages its own sign-in and quota.  
* **Strictly Prohibited (Ban Risk):** Extracting/reusing Antigravity OAuth tokens outside the official runtime; patching the binary or turning it into a raw OpenAI-compatible model proxy; pooling or reselling a single individual subscription across multiple users or a team.  
* **Note:** Attempting to run Antigravity CLI without logging in purely for its internal tools is impractical and unnecessary—native open-source MCP tools are faster, cleaner, and completely free of vendor restrictions.  
* **Enforcement Scope:** Under the revised policy, Terms of Service violations suspend only Antigravity access (with a single-use appeal path) and do not affect the broader Google account (Gmail, Drive, etc.).

## **3.2 Open-Source Component & License Matrix**

| Layer | Tool | Role | License | Commercial SaaS Notes |
| :---- | :---- | :---- | :---- | :---- |
| Gateway & Admin UI | Custom Cloudflare Worker | Hub-and-Spoke router, AES-GCM vault, RBAC, audit logs, optional scratchpad | Proprietary (100% Owned) | Core intellectual property for monetization |
| Secure Transport | `cloudflared` (Cloudflare Tunnel) | Outbound encrypted tunnel with Zero Trust Service Tokens | Apache-2.0 | Safe for commercial and personal deployments |
| Local MCP Aggregator | [tbxark/mcp-proxy](https://github.com/tbxark/mcp-proxy) (Go) or [sparfenyuk/mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) (Python) | Aggregates multiple local stdio/HTTP MCP servers behind one local endpoint | MIT | Safe for bundling and commercial use |
| Code Knowledge Graph | [DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) (CBM) | Pure C native binary (Windows/Linux/macOS); 17 MCP tools; 165 languages; persistent SQLite knowledge graph & blast-radius tracing | MIT | Safe for commercial use; zero Docker/Python runtime needed |
| Symbolic IDE Editing (Optional) | [oraios/serena](https://github.com/oraios/serena) (LSP) or SolidLSP | Symbol lookup, cross-file references, atomic symbol body replacement & rename across 40+ languages | Serena: GPL-3.0-or-later / SolidLSP: MIT | **Important: Keep Serena as a separate user-installed process (not statically bundled) if distributing closed-source software, or use SolidLSP directly under MIT** |
| Fast Search & AST | `ripgrep` \+ `ast-grep` / `tree-sitter` | Millisecond text search & structural AST search/refactor | MIT / Unlicense | Safe for commercial use |
| Browser/UI Testing (Optional) | Playwright MCP | Headless browser control, UI verification & screenshots | Apache-2.0 | Safe for commercial use |
| Shell & FS Safety | OS Sandbox / Docker Workspace Jail | Isolated command execution inspired by Codex CLI sandboxing | Apache-2.0 / OSS | Mandatory on shared or production VPS nodes |

## **3.3 Why Tool-Only MCP Servers Beat Stripping Model-Centric Harnesses**

Model-centric CLI harnesses are fundamentally designed around an internal LLM agent loop; attempting to strip out their internal model loop just to expose raw tools introduces substantial maintenance overhead without practical benefit. In contrast, purpose-built tool-only servers (such as CBM, Serena/SolidLSP, `ripgrep`, and `ast-grep`) are natively architected to be driven directly by an external MCP-connected reasoning brain.  
The following reference matrix highlights optional future reference and adapter harnesses:

| Harness | License / Type | Key Strength | Fit in This Architecture |
| :---- | :---- | :---- | :---- |
| **OpenCode** (`anomalyco/opencode`) | MIT | Provider-agnostic (75+ providers \+ local), built-in LSP & headless mode | Best optional BYO-Key harness adapter |
| **Codex CLI** | Apache-2.0 | Rust-based, lightweight, OS-level sandbox | Security pattern reference for VPS sandboxing |
| **Pi** | Open-source | Minimal, token-efficient, hackable | Lightweight optional agent reference |
| **DeepSeek Harness** | Open-source (developer preview) | Fully pluggable architecture | Watch/evaluate as optional plugin adapter |
| **Goose** | Linux Foundation OSS | General MCP-first agent | Reference for broad MCP ecosystem workflows |
| **OpenHands** | Open-source | Headless, sandboxed autonomous runner | Heavier CI/server automation reference |
| **Cline** | Open-source | Model-agnostic IDE/CLI/SDK with approval controls | Approval-workflow UX reference |
| **Aider** | Open-source | Git-native diffs & auto-commits | Git workflow/diff pattern reference |

# **4\. Cloudflare Dynamic Admin UI & Encrypted Token Vault**

To avoid redeploying the Worker whenever adding a new MCP server or rotating a token, build a lightweight vanilla JS/HTML Admin Control Plane served at /\<SECRET\_PATH\>/admin (or behind Cloudflare Access):

## **4.1 Connector Registry Schema (Durable Object SQLite)**

| Field | Type | Description |
| :---- | :---- | :---- |
| `id` | TEXT (UUID) | Unique connector identifier |
| `name` | TEXT | Human-readable name (e.g., `github`, `gitlab`, `vps-prod`) |
| `prefix` | TEXT | Required namespace prefix for `remote_http_mcp` connectors (e.g., `gh_`, `gl_`). For `tunnel_node`, tools use unified canonical names (`fs_read`, `verify_project`, etc.) routed via optional `node_id` (or session-bound node) to prevent tool-count bloat across multiple nodes |
| `type` | TEXT | `remote_http_mcp` (cloud API) or `tunnel_node` (local PC/VPS) |
| `endpoint_url` | TEXT | Target MCP server URL |
| `encrypted_auth_json` | TEXT | AES-GCM-256 encrypted JSON (`{ "headers": { ... } }`) in versioned envelope `v<key_version>:<iv_b64>:<ct_b64>` — supports both single Bearer tokens and multi-header Zero Trust tokens (`CF-Access-Client-Id` + `CF-Access-Client-Secret`) |
| `token_hint` | TEXT | Masked last 4 characters for display only (e.g., `••••8f2a`) |
| `key_version` | INTEGER | Encryption key version supporting zero-downtime `MASTER_KEY` rotation (default `1`) |
| `enabled` | INTEGER (0/1) | Instant toggle without deleting configuration |
| `read_only` | INTEGER (0/1) | Per-connector write-protection gate (Default-Deny policy on unknown tools) |
| `read_only_overrides_json` | TEXT | Optional JSON `{ "allow": [...], "deny": [...] }` overrides for per-connector read-only enforcement |
| `cached_tools_json` | TEXT | Cached `tools/list` JSON invalidated on Admin UI mutation |
| `last_seen_at` | INTEGER | Last successful health check / heartbeat epoch timestamp |
| `last_error` | TEXT | Last transport/auth error summary (never contains secrets) |
| `created_at` | INTEGER | Creation epoch timestamp |
| `updated_at` | INTEGER | Last update epoch timestamp for cache invalidation |

### **Local Tool Policy Table (`local_tool_policies` in Durable Object SQLite)**

| Field | Type | Description |
| :---- | :---- | :---- |
| `tool_key` | TEXT (PK) | Local tool or bundle identifier (e.g., `cbm`, `serena`, `playwright`, `python_bundle`, `rust_bundle`, `fs_edit_safe`, `job_run`, `verify_project`, `git_push`) |
| `enabled` | INTEGER (0/1) | Current user toggle state (Default-ON tools start checked as `1`; user can uncheck to disable manually) |
| `auto_ai_detect` | INTEGER (0/1) | Whether the AI agent may dynamically toggle/deactivate this tool during `session_init` (`1` = AI-managed, `0` = manual only) |
| `ai_locked` | INTEGER (0/1) | Explicit user lock (`1` = **Prevent AI Override**): cuts off AI permission to disable an enabled tool or enable a disabled tool during `session_init` |
| `updated_at` | INTEGER | Epoch timestamp for cache invalidation and policy sync |

## **4.2 Admin UI Core Features & Security Requirements**

* **Design Philosophy:** Modern, clean, intuitive, and **ultra-lightweight** Vanilla HTML/CSS/JS (zero heavy SPA bundles, instant load from Cloudflare Workers, crisp status badges and responsive cards).
* **Tabbed Control Plane Layout:**
  1. **Tab 1 ? MCP Servers (Remote & Tunnel Connectors):**
     * Ultra-simple Add/Edit form: enter Server Name, Endpoint URL, Namespace Prefix (for remote MCP), and Token / Zero Trust headers.
     * Instant **Connection Status & Diagnostics**: shows a clear **OK / Connected** badge (with discovered tool count & latency) on success, or a clear **Warning / Error** banner with the exact diagnostic reason (e.g., unreachable host, `401/403` invalid token, timeout, invalid MCP handshake, or SSRF block ? never exposing raw secrets).
     * Per-server quick actions: **Enable/Disable** toggle (checkbox/switch without deleting), **Read-Only** toggle, **Test Connection**, **Rotate Token**, and **Delete**.
  2. **Tab 2 ? Local Tools & AI Override Locks:**
     * Lists all local tools and dynamic bundles (`CBM`, `Serena LSP`, `Playwright`, Python/Rust bundles, `fs_edit_safe`, `job_run`, `verify_project`, `git_push`, etc.) with clear status indicators.
     * **Default-ON Controls:** Tools enabled by default appear checked (`ON`) so the user can intentionally uncheck/disable any tool at any time.
     * **Auto-AI-Detect & Lock from AI (`ai_locked`):** Tools eligible for dynamic `session_init` management show an **Auto-AI-Detect** indicator plus a dedicated **Lock from AI** checkbox. Checking **Lock from AI** cuts off the AI agent's ability to toggle that specific tool (e.g., if `CBM` is ON and locked, the AI cannot disable it; if a tool is OFF and locked, the AI cannot turn it on).
  3. **Tab 3 ? Settings, Security & Advanced:**
     * **Global Kill Switch** (immediate halt on all mutating calls across all connectors).
     * **Auth & Secrets Management:** Admin password / Cloudflare Access status, `MCP_CLIENT_TOKEN` hint & rotation helper, and zero-downtime `MASTER_KEY` re-encryption trigger.
     * **Runtime & Resource Guardrails:** Default runtime toggle (`docker` vs `native` opt-out), host ceilings (`MAX_CPU`, `MAX_RAM`, `MAX_DISK`), and RAM safety margin % (10?15%).
     * **Live Audit Log Viewer & Metadata Backup:** Filterable structured audit events and encrypted metadata export/import.
* **Security Controls:**  
  * Protect `/admin` with **Cloudflare Access** (preferred, zero-maintenance SSO/OTP on Free tier) or hashed password \+ `HttpOnly; Secure; SameSite=Strict` session cookies \+ brute-force rate limiting.  
  * Encrypt all stored secrets with **AES-GCM-256** using a `MASTER_KEY` stored strictly inside Cloudflare Worker Secrets (never in SQLite or logs).  
  * Enforce **Least Privilege** tokens (scoped PATs) and never expose decrypted tokens back to the UI or to the remote AI model.
  * **Dual MCP Auth & HTTP Hardening:** Authenticate MCP clients with constant-time `Authorization: Bearer <MCP_CLIENT_TOKEN>` verification (in addition to optional secret path prefix), enforce `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`, and CSRF protection on Admin state mutations.
  * **SSRF Guardrail:** Validate all Admin-configured `endpoint_url` values as HTTPS-only public endpoints (blocking `localhost`, `127.0.0.0/8`, RFC1918 private ranges, `169.254.0.0/16`, and IPv6 link-local/ULA).
  * **Deterministic `read_only` Gate (Default-Deny):** When `read_only = 1`, allow only tools with `annotations.readOnlyHint === true` or matching the explicit read-only allowlist (`get_*`, `list_*`, `search_*`, `read_*`, `describe_*`, `fs_tree`, `fs_read`, `search_code`, `verify_project`, `job_logs`) plus connector `read_only_overrides_json`. Block all other/unknown tools with `READ_ONLY_BLOCKED`.

# **5\. Cloudflare Free-Tier Limits & Storage Design**

Documented verified limits from [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Objects Limits](https://developers.cloudflare.com/durable-objects/platform/limits/):

| Cloudflare Service | Free-Tier Allowance | Recommended Role | Critical Caveat |
| :---- | :---- | :---- | :---- |
| Workers | 100,000 requests/day; 10 ms CPU time/invocation | Gateway routing, auth, header injection & response forwarding | Do **not** run heavy parsing/builds in Workers (10 ms CPU ceiling; 50 subrequests/invocation) |
| Durable Objects (SQLite) | 5 GB total storage; 100,000 requests/day; 5M row reads/day; 100,000 row writes/day | Primary state store, connector vault, offline message buffer & small scratchpad | Best free-tier choice for consistent state & write-heavy queues |
| R2 Object Storage | 10 GB-month storage; 1M Class A & 10M Class B ops/month; zero egress fee | Optional temporary buffer for large patches, logs, or snapshots | Requires activating R2 subscription on account (free tier applies) |
| Workers KV | 1 GB storage; 100,000 reads/day; **1,000 writes/day** | Rarely changing config snapshots only | **Avoid** KV for queues, heartbeats, or audit logs due to 1,000 writes/day cap |

* **Heavy Build Offloading:** Because Cloudflare Workers cap CPU time at 10 ms on Free tier, all compilation, tests, and indexing run on the local PC or VPS. When local/VPS nodes are offline, offload CI builds/tests to **GitHub Actions** via the direct GitHub MCP connector rather than attempting cloud builds inside Workers.

# **6\. Two-Hop Data Integrity, Reliability & Optional Scratchpad**

Because traffic traverses two hops (**AI Client ↔ Cloudflare Worker** and **Cloudflare Worker ↔ Local/VPS Node**), implement three lightweight guarantees:

1. **Idempotency & SHA-256 Verification:** Every mutating tool call carries a unique `request_id` scoped by `(connector_id, tool_name, request_id)` with `args_sha256` validation (replaying the same `request_id` with identical args returns the cached result; mismatched args return `IDEMPOTENCY_CONFLICT`), plus optional `expected_sha256` / payload `sha256` checked before writing to disk.
2. **Offline Buffer (Durable Object SQLite \+ TTL) vs. Synchronous Tools:** Interactive synchronous reads/edits (`fs_read`, `search_code`, `fs_edit_safe`) fail fast with `NODE_OFFLINE` when a target node is unreachable (never hanging an MCP HTTP call). Only explicitly asynchronous/deferred tasks (`job_run` with `queue_if_offline: true` or `queue_enqueue`) buffer in DO SQLite with a 24h TTL and drain automatically when the node reconnects (large payloads overflow to R2).
3. **Async Job Execution (`job_id` \+ Offset Streaming):** Any task exceeding a few seconds (tests, builds, indexing) immediately returns a `job_id` to stay well under timeout/CPU ceilings; output logs are read in resumable chunks via byte offset.  
4. **Lean Tool Surface & Dynamic Visibility:** Cache `tools/list` in the Worker (invalidating only on Admin UI changes) and omit tools belonging to disabled or offline connectors from the model's visible tool list. Fewer, crisper JSON schemas reduce latency and tool-selection errors.

## **Optional Cloud Scratchpad (Non-Mandatory Tooling)**

Expose 3–4 minimal tools (`scratch_write`, `scratch_read`, `scratch_list`, `scratch_delete`) backed by Durable Object SQLite (and optional R2 for larger payloads) with clear agent guidance:

* **Recommended Agent Tool Instruction (Embed in `scratch_*` Description):** *"Recommended temporary cloud workspace for storing execution plans (especially large multi-step plans), progress checklists, reusable prompts, compact patches, and temporary test notes. Prefer storing your active plan and checklist here so the local repository stays clean, execution remains fast, and task state persists seamlessly across sessions or when the local node is offline. Do not mirror full repositories here."*  
* **Why Encourage It (Without Hard-Forcing):** Even on lightweight tasks it remains non-blocking/optional, but nudging the agent to keep plans, checklists, and prompts in the Cloud Scratchpad prevents cluttering the user's Git repo, improves long-horizon accuracy, and speeds up multi-step execution.  
* Keeps upload/download traffic minimal while giving the remote agent persistent continuity across sessions and machines.

# **7\. Local/VPS Coding Node & Unified Python/Rust Verification**

The local node runs identically on **Windows** and **Linux VPS** (abstracting only path separators and shell binary `pwsh` vs `bash`). Keep the tool surface exposed to the model small and high-signal so the agent makes fewer errors and completes tasks faster.

## **7.1 Recommended Developer Stack**

* **Structural Intelligence:** [codebase-memory-mcp (CBM)](https://github.com/DeusData/codebase-memory-mcp) for instant knowledge-graph queries, callers/callees, and blast-radius checks before editing; paired with `ripgrep` / `ast-grep` for fast text/AST search (plus optional `Serena` where LSP atomic symbol refactoring is desired).  
* **Modern Python Stack** (per [2026 Python tooling conventions](https://pythonresources.com/guides/python-tooling-stack-2026/)): **`uv`** (10–100× faster virtualenv & package management), **`Ruff`** (lint \+ format), **`ty`** (or `mypy`) for fast static type checking, and **`pytest`** for tests.  
* **Modern Rust Stack:** **`cargo check`**, **`cargo clippy`**, **`cargo fmt`**, and **`cargo test`** for fast incremental verification without expensive full release builds.

## **7.2 High-Leverage Tool Consolidation: `verify_project`**

Instead of registering 8–10 separate CLI wrapper tools in `tools/list`, expose a single unified **`verify_project`** tool on the local node:

* Auto-detects project type from `pyproject.toml` (Python) or `Cargo.toml` (Rust) inside the workspace root.  
* Runs fast gates in sequence (format check → lint → typecheck/check → targeted tests).  
* Returns **only compact, actionable errors** (file, line, rule, message) truncated cleanly to protect model context tokens.

## **7.3 Baseline Comparison: Existing `MCP-Proxy` v2.0 vs. Greenfield Build**

The existing private repository (`ENMGhobadi/MCP-Proxy` v2.0) already validates core building blocks: Cloudflare Worker (`src/index.js`), SQLite Durable Object (`LocalBridge`), `/admin` panel, Read-Only/Kill Switch, and multi-node routing (Windows node `DESKTOP-6A0MJ8N`).

* **Transport Choice (Primary Tunnel, Clean Transport Interface):** Standardize v1 on **Cloudflare Tunnel (`cloudflared`) \+ Zero Trust Service Tokens** for both home PCs (works outbound behind strict NAT/firewalls with zero open ports) and always-on VPS nodes. Keep the transport layer behind a clean adapter interface so outbound long-polling (`active_pollers`) can be added later only if a network blocks QUIC/HTTP2 tunnels.  
* **Greenfield Benefit:** Starting clean lets us embed the Dynamic AES-GCM-256 Connector Vault, Namespace Prefixing, optional Cloud Scratchpad, CBM \+ `verify_project`, and clean MIT/Apache-2.0 boundaries from day one rather than retrofitting `local_mcp_server.py`.

# **8\. Phased Implementation Roadmap**

| Phase | Focus | Key Deliverables | Exit Criteria |
| :---- | :---- | :---- | :---- |
| Phase 0 (Day 1) | Local Toolchain Staging & Live Smoke-Test | Clean `tools/` directory (`tools/repos/` + `tools/bin/`) with latest `tbxark/mcp-proxy`, `codebase-memory-mcp` (CBM), `ast-grep`, `cloudflared` (plus optional `serena`); wire CBM behind `mcp-proxy` locally and verify live `initialize` + `tools/list` + sample graph query | Confirm exact CLI flags, stdio->HTTP bridging, and live tool schemas on Windows before writing Gateway/Node code |
| Phase 1 (Week 1) | Monorepo, Gateway Core, DO Vault & Scratchpad | TypeScript `npm workspaces` monorepo (`packages/shared`, `packages/gateway`, `packages/node-core`); `GatewayStateDO` SQLite migrations; AES-GCM-256 `encrypted_auth_json` vault + key rotation; MCP Streamable HTTP (`POST`/`GET`/`DELETE /mcp`, `Mcp-Session-Id`); built-in `scratch_*` tools + `request_id` idempotency; Vitest suite | `npm run typecheck` and `npm test` pass 100%; scratchpad CRUD, key rotation, SSRF & constant-time auth verified |
| Phase 2 (Week 1–2) | Dynamic Admin UI, Cloud Connectors & Security Gates | Vanilla JS/HTML `/admin` Control Plane; `remote_http_mcp` proxy (GitHub/GitLab) with `prefix` namespacing & DO in-memory `tools/list` cache; Default-Deny `read_only` gate; global Kill Switch; non-blocking audit logs (`ctx.waitUntil`) | Add/rotate/disable GitHub & GitLab connectors from `/admin` without redeploying; `read_only` & Kill Switch verified |
| Phase 3 (Week 2–3) | Local Node (`node-core-mcp`), `session_init` & Tunnel | `packages/node-core` (`fs_tree`, `fs_read`, `fs_edit_safe` w/ `expected_sha256`, `search_code` via `rg`/`ast-grep`, `session_init` with `RuntimeAdapter`); unified local routing via `node_id`; `cloudflared` Zero Trust tunnel wiring | Remote AI client queries CBM graph, searches, and safely edits a test repo through Cloudflare with zero open ports |
| Phase 4 (Week 3) | Reliability, Async Jobs & `verify_project` | Async `job_run`/`job_logs` (byte offset)/`job_stop`; DO SQLite offline queue (TTL) for deferred async tasks; unified `verify_project` supporting Python (`uv`/`Ruff`/`ty`/`pytest`) and Rust (`cargo check`/`clippy`/`fmt`/`test`) | Survive simulated disconnect cleanly; verify Python & Rust repos end-to-end in a single compact tool call |
| Phase 5 (Week 4+) | Docker Runtime Isolation, Hardening & VPS Rollout | `DockerRuntime` (non-root, `--cap-drop=ALL`, CPU/RAM+15% safety margin, persistent `uv`/`cargo` cache volumes) with automatic `native` fallback when Docker is absent; host-gated `git_push` boundary; cross-OS smoke tests & VPS deployment | All 6 Pre-Launch Acceptance checks pass across Windows workstation & Linux VPS 24/7 | Default-ON Docker per-project runtime with CPU/RAM+15% safety margin, disk/network quotas & native opt-out; per-node audit dashboards; automated smoke tests across Windows & Linux; optional Playwright MCP & optional BYO-Account harness adapters (`agy -p` / ACP) | Production-ready personal workstation \+ VPS setup running 24/7 behind Cloudflare Zero Trust |

# **9\. 1–2 Year Commercialization Strategy (BYO-Account SaaS)**

* **What to Sell:** Charge for the **Control Plane & Orchestration Layer**—hosted multi-tenant MCP Gateway, encrypted credential vault, team RBAC, Zero Trust node connectors, audit trails, usage analytics, and curated workflow/verification templates.  
* **What Never to Sell:** Never bundle, pool, or resell third-party AI subscriptions or OAuth tokens (e.g., individual Google AI / Anthropic / OpenAI plans). Customers always bring their own accounts or API keys (**BYO-Account / BYO-Key**).  
* **Licensing Hygiene:** Keep the gateway, desktop/VPS daemon, and bundled binaries strictly **MIT / Apache-2.0 / proprietary**. Keep any GPL-3.0 tools (like Serena) strictly optional and user-installed as standalone external processes.  
* **Key Competitive Edge:** Instant zero-redeploy MCP connector management, cross-OS (Windows/Linux) Zero Trust tunneling with zero open ports, unified code-graph intelligence (CBM), and compact single-call verification (`verify_project`).

# **10\. Integration Topology, Readiness Assessment & Operational Gotchas**

## **10.1 How the Tools Actually Connect Side by Side**

Because tools like CBM and Serena speak **stdio** (local subprocess pipes) while Cloudflare Tunnel forwards **HTTP / Streamable HTTP**, the local node connects as a clean three-step chain:

* **Step 1 (Tunnel Ingress):** `cloudflared` receives authenticated Zero Trust requests from Cloudflare Worker and forwards them locally to `http://127.0.0.1:8787` (never exposed to the public internet).  
* **Step 2 (Local Aggregator):** `tbxark/mcp-proxy` (Go) listens on `127.0.0.1:8787`, spawns each local MCP server as a managed `stdio` subprocess (or local HTTP), and unifies them behind one endpoint.  
* **Step 3 (Local Tool Backends):**  
  1. `codebase-memory-mcp` (CBM) — code knowledge graph, callers/callees, blast-radius checks.  
  2. `node-core-mcp` (small custom micro-server) — safe file read/write with `expected_sha256` & `request_id`, fast `ripgrep` / `ast-grep` search, async `job_run`/`job_logs`/`job_stop`, and unified **`verify_project`** (calling `uv`/`Ruff`/`ty`/`pytest` for Python or `cargo check`/`clippy`/`fmt`/`test` for Rust).  
  3. **Optional:** `Serena` (LSP atomic edits/renames) and **Playwright MCP** (headless browser/UI tests).

## **10.2 Readiness Assessment (How Ready Is This Today?)**

| Component | Readiness | Integration Effort | Notes |
| :---- | :---- | :---- | :---- |
| `cloudflared` \+ Cloudflare Zero Trust | Production-ready (95%) | Low (\~1–2 hours) | Mature, single binary on Windows & Linux |
| `tbxark/mcp-proxy` (Go Aggregator) | High (90%) | Low (\~1–2 hours) | Standard MIT aggregator for stdio → HTTP |
| `codebase-memory-mcp` (CBM) | High (85–90%) | Low (\~30–60 min) | Single C binary, zero Docker/runtime dependencies, Windows/Linux native |
| `uv`, `Ruff`, `ty`/`mypy`, `pytest`, `cargo` | Production-ready (95%+) | Low (standard CLI install) | Wrapped inside `verify_project` |
| GitHub / GitLab Remote MCP | High (90%) | Low | Connected directly from Cloudflare Worker Edge |
| Custom Cloudflare Worker \+ Admin UI \+ Vault \+ Scratchpad | Greenfield Build | Medium (1–2 weeks) | Core proprietary code you write from scratch |
| Custom `node-core-mcp` Micro-Server | Greenfield Build | Low–Medium (2–4 days) | Host Supervisor \+ focused wrapper (10 tools) for session\_init, node\_list, safe FS/SHA-256 edits, search, async jobs & verify\_project |

## **10.3 Real-World Complexities & Gotchas to Plan For**

7. **Tool Count & Context Bloat (Highest-Impact Gotcha):** Combining GitHub MCP (30–50+ tools), CBM (\~17 tools), Serena (\~20+ tools), Playwright, and local tools can easily exceed **80–100 tools**, inflating token cost and hurting model tool-selection accuracy. **Mitigation:** Disable overlapping basic file/shell tools inside CBM/Serena, keep `node-core-mcp` compact (`verify_project` instead of 8 separate CLI tools), and toggle inactive connectors off in the Admin UI so they are omitted from `tools/list`.  
8. **LSP Memory & Cold-Start Cost (Serena):** Running real LSP servers (e.g., `rust-analyzer`, `pyright`) via Serena uses notable RAM (often 500 MB–1.5 GB+ per large repo) and takes seconds to warm up. **Full-Power Default:** Because most modern workstations and mid-tier VPS nodes have ample RAM (8–32+ GB), **Serena (LSP) is enabled by default alongside CBM** for full IDE-grade atomic refactoring. Only auto-deactivate Serena (via the agent or Host Supervisor) on genuinely constrained VPS tiers (\<4 GB RAM) or single-file tasks where it is unnecessary.  
9. **Cloudflare Free-Tier 10 ms CPU Ceiling:** Decrypting AES-GCM-256 tokens and merging large `tools/list` JSON payloads on every request can approach the 10 ms CPU limit on Workers Free. **Mitigation:** Cache decrypted connector configs and merged `tools/list` in isolate/Durable Object memory, invalidating only on Admin UI updates.  
10. **Windows vs. Linux Friction:** Windows requires handling backslash paths, PowerShell vs. bash quoting, and occasional SmartScreen/antivirus prompts or `Unblock-File` for newly downloaded native binaries. Using `CBM` \+ `uv` \+ `cloudflared` (all native cross-platform binaries) keeps differences isolated to a thin shell/path adapter inside `node-core-mcp`.  
11. **Multi-Project Workspace Scoping:** A single running CBM/Serena instance targets one workspace root unless configured for multi-project switching. Always pass and validate explicit `workspace_root` boundaries inside `node-core-mcp` and keep separate project configs when managing multiple repos on the same VPS.

## **10.4 Final Component & Module Count Summary**

| Layer | Count | Breakdown |
| :---- | :---- | :---- |
| Cloudflare Edge (Custom Code) | 1 Worker (4 internal modules) | (1) Gateway Router & `tools/list` Cache, (2) Dynamic Admin UI \+ AES-GCM-256 Vault (DO SQLite), (3) Reliability Layer (`request_id`/SHA-256/offline TTL queue), (4) Optional Cloud Scratchpad (`scratch_*`) |
| Secure Transport | 1 Binary | `cloudflared` (Zero Trust Service Token tunnel) |
| Local / VPS Core (Required) | 1 Aggregator \+ 2 Tool Servers | `tbxark/mcp-proxy` (Go) \+ `codebase-memory-mcp` (CBM) \+ tiny custom `node-core-mcp` (safe FS/ripgrep/ast-grep/async jobs/`verify_project`) |
| Local / VPS Optional Add-ons | 2 Optional Servers | `Serena` (LSP atomic edits) \+ **Playwright MCP** (browser/UI testing) |
| Cloud Connectors (Direct from Worker) | 2+ (Dynamic via UI) | GitHub MCP, GitLab MCP, and any future remote HTTP MCP server |
| **Total Core Moving Parts** | **5 core pieces** | 1 Worker Gateway \+ 1 Tunnel \+ 1 Aggregator \+ 2 Local Servers (plus dynamic cloud connectors and optional add-ons) |

# **11\. Dynamic Tool Matrix & `session_init` Activation Protocol**

To keep `tools/list` lean while still giving agents full power on real multi-file projects, tool exposure is organized into three tiers and controlled through a single upfront **Session Handshake**.

## **11.1 Three-Tier Tool Exposure Matrix**

| Tier | Tools / Components | Activation Rule | Purpose |
| :---- | :---- | :---- | :---- |
| **Tier 1 — Default Always-On Core (14 tools)** | `scratch_write`, `scratch_read`, `scratch_list`, `scratch_delete` (Cloudflare); `session_init`, `node_list`, `fs_tree`, `fs_read`, `fs_edit_safe`, `search_code` (`ripgrep`/`ast-grep`), `job_run`, `job_logs`, `job_stop`, `verify_project` (`node-core-mcp`) | Always active on connection | Lean universal foundation for planning, safe SHA-256 edits, fast search, async jobs, and unified verification |
| **Tier 2 — Dynamic Project Bundles (Auto-Activated via `session_init`)** | **CBM (`codebase-memory-mcp`)** (ENABLED BY DEFAULT for full code-graph intelligence; deactivated only for trivial 1-file scripts); **Python Bundle** (`uv`, `Ruff`, `ty`/`mypy`, `pytest`); **Rust Bundle** (`cargo check`, `clippy`, `fmt`, `test`); **Playwright MCP** (optional web/UI); **Serena LSP** (ENABLED BY DEFAULT on capable hosts \>= 4–8 GB RAM; auto-deactivated only when unnecessary or on low-RAM VPS) | Full-Power Default: enabled up front; agent or Host Supervisor deactivates only truly unused backends (e.g., Playwright on pure CLI/backend repos, or Serena on \<4 GB VPS) | Avoids context bloat on tiny scripts while activating full power for real Python, Rust, or mixed-language repositories |
| **Tier 3 — Cloud & Optional BYO-Account Connectors** | GitHub MCP, GitLab MCP, Notion/Slack, and optional BYO-Account harness adapters (`agy -p` / `OpenCode`) | Toggled in `/admin` UI (off by default for harness adapters) | Controlled per connector with independent Read-Only switches and zero-redeploy updates |

## **11.2 Upfront `session_init` Handshake Flow**

On the very first interaction for a project or session, the remote agent calls **`session_init`** once to declare the project's languages and desired add-ons:  
Example payload:  
`{ "node_id": "desktop-6a0mj8n", "project_dir": "my-repo", "languages": ["python", "rust"], "runtime": "docker", "enable": ["cbm"], "disable": ["playwright"], "resources": { "cpu_cores": 2, "ram_gb_estimate": 2.0, "safety_margin_pct": 15, "network_mode": "scoped" } }`

* **Full-Power Opt-Out Philosophy (Respecting User Admin Locks):** Do not artificially throttle modern workstations to cater to rare low-spec machines. On `session_init`, enable the full capability set for the project's detected/declared stack by default (CBM \+ Serena LSP \+ full language bundles \+ Playwright when web files exist), and allow the agent to pass `disable: ["playwright"]` or `disable: ["serena"]` only when genuinely unnecessary **and only if that tool is not locked (`ai_locked = 0`) in Admin UI -> Local Tools**. User-locked settings (`ai_locked = 1`) always take strict precedence over AI `session_init` requests (returning a non-fatal notice in the `session_init` response if the AI tried to alter a locked tool).
* **Automatic Full Language Bundles:**  
  * Declaring `"python"` automatically activates the complete Python toolchain inside the node and `verify_project` (`uv`, `Ruff`, `ty`/`mypy`, `pytest`).  
  * Declaring `"rust"` automatically activates the complete Rust toolchain (`cargo check`, `clippy`, `fmt`, `test`).  
  * Declaring `["python", "rust"]` activates both bundles simultaneously with zero extra calls.  
* **Priority Placement for CBM:** Because nearly all real-world codebases exceed 15–20 files, `codebase-memory-mcp` (CBM) is prioritized as the default recommended add-on during `session_init` so the local knowledge graph is indexed up front.  
* **Sticky Session Persistence:** Once activated, the selected tools remain running and active for that project/session until the application closes or the workstation/VPS restarts—eliminating mid-task activation delays.

## **11.3 Dynamic MCP Client Refresh Compatibility**

* **Modern Clients (Streamable HTTP + SSE):** When a client maintains an active `Mcp-Session-Id` with an open `GET /mcp` SSE stream, the Cloudflare Worker emits **`notifications/tools/list_changed`** immediately after `session_init` updates the active toolset.  
* **Fallback for Static Clients:** Because some MCP clients snapshot `tools/list` only at initial connect, core universal tools (especially `verify_project`, `search_code`, and `job_run`) remain registered from the start so workflows never stall even without mid-session list reloads.

# **12\. Per-Project Isolated Runtime (Default-ON Docker & Resource Safety Margin)**

To deliver maximum safety, repeatability, and commercial differentiation, every project/cloned repository runs inside an **isolated Linux container by default (`runtime: "docker"`)**, with an explicit opt-out to **`runtime: "native"`** when host access is required.

## **12.1 Dual-Mode Execution Policy (`session_init` Integration)**

* **Default (`"runtime": "docker"` — Enabled by Default):** Spins up a clean, disposable Linux container from a standardized base image (pre-loaded with `CBM`, `ripgrep`, `ast-grep`, `uv`, `Ruff`, `ty`/`mypy`, `pytest`, and Rust toolchain as requested). Every tool sees the exact same Linux environment regardless of whether the host is Windows or Linux.  
* **Explicit Opt-Out (`"runtime": "native"`):** Available via user toggle or `session_init` override for lightweight personal tasks, native Windows `.exe` builds, GUI automation, USB/hardware access, or low-memory VPS instances.  
* **Host Supervisor Boundary & `RuntimeAdapter`:** `node-core-mcp` runs on the **host** (behind `cloudflared` and `mcp-proxy`) using a pluggable `RuntimeAdapter` (`NativeRuntime` vs. `DockerRuntime`). If Docker Engine is unavailable on a workstation, `session_init` cleanly falls back to `native` with an explicit warning (or honors `DEFAULT_RUNTIME=native`). In `native` mode, `mcp-proxy` bridges host-side `CBM`/`Serena`; in `docker` mode, the Host Supervisor owns container lifecycle and proxies container-scoped `verify_project`, `job_run`, and `CBM` without conflicting with host-level processes.

## **12.2 Dynamic Resource Reservation & 10–15% Safety Margin**

Because nearly all modern CPUs provide **2+ cores**, each project container enforces explicit resource quotas declared during `session_init` (and capped by host/admin limits):

* **Full-Capacity Policy (Never Artificially Starve Capable Hosts):** On modern multi-core workstations (e.g., 8–32+ GB RAM, 4–16+ cores), default to using full available project capacity—reserving only a clean host-OS buffer (e.g., 1 core and \~10–20% RAM) rather than locking containers to tiny static caps. Apply strict down-scaling only when running on genuinely constrained VPS nodes.  
* **CPU Reservation:** Minimum **1 vCPU core** (leaving host headroom), scaling upward by workload (e.g., Rust compilation).  
* **RAM Reservation with 10–15% Safety Margin:** The agent estimates required memory (e.g., 1 GB, 2 GB, 3 GB, or higher for large Rust/LSP builds) and applies an automatic **10–15% safety buffer** (e.g., 1.0 GB estimated → 1.10–1.15 GB reserved) to prevent mid-build OOM crashes.  
* **Disk Quota:** Isolated workspace volume and build-cache quota per project so stale artifacts never fill the host disk.  
* **Network, Port & Proxy Controls:** Scoped egress policy, explicit port forwarding only when requested (no unintended host port exposure), and optional outbound proxy routing per container.

## **12.3 Pros, Cons & Windows Performance Mitigation**

| Dimension | Benefit / Advantage | Trade-Off / Mitigation |
| :---- | :---- | :---- |
| **Cross-OS Determinism** | Eliminates Windows vs. Linux path, shell (`pwsh`/`bash`), and binary differences completely | Requires Docker Engine (or WSL2 \+ Docker Desktop on Windows) |
| **Security & Blast Radius** | Destructive commands or untrusted dependencies stay trapped inside one container | Requires proper volume scoping and non-root container user |
| **Resource Stability** | Prevents runaway Rust/Python builds from starving the host OS or sibling projects | Docker Engine itself consumes baseline RAM/disk; use `native` opt-out on 1–2 GB VPS tiers |
| **File I/O Speed on Windows** | Full native Linux speed when code lives inside WSL2 | **Mitigation:** Never bind-mount heavy repos from `C:\...` (`/mnt/c`); keep active repos inside the WSL2 Linux filesystem (`~/projects`) |

## **12.4 Commercial Positioning (Flagship Feature)**

In the 1–2 year SaaS roadmap, **"Isolated by Default, Native Opt-Out"** becomes a headline differentiator: users get reproducible Linux build sandboxes with guaranteed CPU/RAM/disk/network boundaries, automatic safety buffers, and one-click project teardown—while preserving an escape hatch for native hardware or OS-specific workflows.  
Example updated `session_init` payload:  
`{ "node_id": "desktop-6a0mj8n", "project_dir": "my-repo", "languages": ["python", "rust"], "runtime": "docker", "enable": ["cbm"], "disable": ["playwright"], "resources": { "cpu_cores": 2, "ram_gb_estimate": 2.0, "safety_margin_pct": 15, "network_mode": "scoped" } }`

# **13\. Production Hardening, Observability & Key Rotation**

* **Container Security Baseline:** Run project containers as a **non-root user**, drop Linux capabilities (`--cap-drop=ALL`), restrict outbound egress (`network_mode: "scoped"`), and enforce hard host-side `MAX_CPU` / `MAX_RAM` / `MAX_DISK` ceilings so an agent estimate can never exhaust the host machine.  
* **Kernel Boundary Note:** Docker containers provide a real isolated Linux userland, shell, filesystem, and package environment (running on a real Linux kernel via WSL2 on Windows), while sharing the host/WSL2 kernel—giving near-VM isolation at sub-second/few-second startup and minimal overhead. Full VMs are only required for kernel or hardware-driver development.  
* **Build Cache Persistence:** Mount dedicated named Docker volumes for `uv` and `cargo` caches per host (isolated from project source) so rebuilds stay fast across disposable project containers.  
* **Structured Audit Log Schema:** Record compact JSON events (`timestamp`, `request_id`, `node_id`, `connector`, `tool`, `duration_ms`, `status`, `bytes_in`, `bytes_out`)—never log decrypted tokens, secrets, or raw source file contents.  
* **Zero-Downtime Key Rotation & Backup:** Track `key_version` per connector row in DO SQLite so rotating `MASTER_KEY` re-encrypts secrets in place without downtime; support encrypted export/import of connector metadata (excluding raw secrets unless explicitly re-entered).  
* **Zero-Credential Container Policy for Git & GitHub:**  
  * **Inside the Docker Container:** Install `git` (for `status`, `diff`, `add`, `commit`, and branching), but **never store GitHub tokens or authenticated `gh` (GitHub CLI) credentials inside the project container**. Untrusted packages or scripts executed inside the sandbox can never exfiltrate GitHub credentials.  
  * **Remote GitHub Operations (PRs, Issues, Releases):** Handled exclusively via the direct **GitHub MCP connector on the Cloudflare Worker**, keeping `GITHUB_PAT` encrypted inside the AES-GCM-256 vault.  
  * **`git push` Boundary:** The container commits to the isolated workspace volume, and the **Host Supervisor (`node-core-mcp`)** exposes an explicitly gated, opt-in host-only `git_push` tool (disabled by default in read-only mode) that executes approved pushes using a repo-scoped **Fine-Grained PAT** (or optional host-side `gh` CLI). Containers remain strictly zero-credential by design.  
* **Pre-Launch Acceptance Checklist:** (1) Zero inbound ports open on PC/VPS; (2) `tools/list` contains only active Tier-1 \+ session-selected Tier-2/3 tools; (3) OOM safety margin verified under a heavy Rust build; (4) Duplicate `request_id` returns cached idempotent result; (5) Simulated offline drop recovers cleanly from DO SQLite buffer; (6) Disabling a connector in `/admin` immediately blocks new calls and removes its tools.
# **14\. Unstable, Slow & Flaky Network Resilience Blueprint (Lessons from `MCP-Proxy v2.0`)**

Based on a direct audit of the existing `ENMGhobadi/MCP-Proxy` v2.0 deployment (which runs `BRIDGE_POLL_WORKERS=4`, multi-PC routing, `job_id` owner-node routing, and Windows hidden autostart), this section captures the proven strengths to adopt, flaws to leave behind, and dedicated engineering upgrades for **slow, high-latency, filtered, or intermittently dropping internet connections**.

## **14.1 `MCP-Proxy v2.0` Comparative Audit (What to Keep vs. What We Replace)**

| Dimension | `MCP-Proxy v2.0` Strength / Flaw | Decision in New Architecture |
| :---- | :---- | :---- |
| **Multi-Poller Resilience (`BRIDGE_POLL_WORKERS=4`)** | Outbound TCP/443 long-polling survives NAT, DPI, and single-socket drops | **Adopt as Pluggable Fallback:** Keep `cloudflared` (HTTP/2 mode) primary, plus optional `outbound_poll` adapter for networks that throttle/drop tunnels |
| **`job_id` Auto-Routing & Default Active Node** | `job_logs`/`job_stop` automatically route to the exact PC owning `job_id`; `node_id` optional when 1 node or default is set | **Adopt:** Persist `job_id -> connector_id` in `GatewayStateDO` and support Default Active Node in `/admin` |
| **Windows Hidden Autostart & Concurrency Caps** | `install_autostart.ps1`, `run_hidden.vbs`, `MAX_CONCURRENT_JOBS=8`, `RETENTION_DAYS=7` | **Adopt:** Add self-healing watchdog + silent startup script and 7-day log pruning for `mcp-proxy` + `cloudflared` |
| **Hardcoded Secrets & Monolithic Files** | Single `GITHUB_PAT`, 54 KB `src/index.js` + 69 KB `local_mcp_server.py`, redeploy needed for token changes | **Replaced:** Modular TypeScript monorepo, DO SQLite AES-GCM-256 Vault, zero-redeploy 3-Tab `/admin` UI |
| **Chatty Multi-Step Local Tool Calls** | Running lint/typecheck/tests required 5?8 separate round-trips across slow links | **Replaced:** Single-call `verify_project` + `CBM` code-graph (cuts round-trips by 4?6x on high-RTT connections) |

## **14.2 Worker & Transport Upgrades for Slow / Dropping Internet**

1. **Safe Adaptive Retry with Jitter (Worker Upstream Proxy):**
   * Automatically retry **read-only** (`annotations.readOnlyHint === true`) and **`request_id`-idempotent** upstream calls up to **2 times** with jittered exponential backoff (`250 ms` -> `750 ms`) on transient `502`/`503`/`504` or TCP/TLS reset errors.
   * **Never** auto-retry non-idempotent mutations lacking a `request_id`.
2. **Per-Connector Circuit Breaker (Fast-Fail Under Outage):**
   * Track consecutive network/timeout failures per connector in `GatewayStateDO` memory.
   * After **3 consecutive failures**, transition the connector to `OPEN` for `15?30 s` (failing fast with `NODE_OFFLINE` in `< 5 ms` instead of stalling the AI client for `25 s` per call), then probe with a single `HALF_OPEN` request after cooldown.
3. **`cloudflared` Flaky-ISP Tuning & Pluggable `outbound_poll` Mode:**
   * On unstable or DPI-filtered ISPs, run `cloudflared` with `--protocol http2 --ha-connections 4 --retries 0` (avoids UDP/QUIC throttling and packet-loss stalls while maintaining 4 redundant edge connections).
   * Keep the transport layer behind a clean interface (`transport: "tunnel_http" | "outbound_poll"`) so high-packet-loss home nodes can optionally use 4 concurrent outbound HTTPS long-pollers when tunnels flap.
4. **Bandwidth Reduction & Resumable Transfers:**
   * Enable HTTP `gzip`/`br` compression between Worker and Tunnel Node (cuts `fs_read`, `search_code`, and `job_logs` payload size by ~70?85% on slow links).
   * Support resumable byte-offset reading (`offset` + `limit_kb` + `sha256`) on both `job_logs` and large `fs_read` files so a mid-transfer drop resumes from the exact byte offset without re-downloading.
   * Serve cached `tools/list` from DO memory immediately (`stale-while-revalidate` style) so slow upstream probes never stall tool discovery.
5. **High-RTT Round-Trip Minimization (Compound Tools):**
   * On 300?1000 ms RTT links, round-trip count dominates latency. Prefer compound single-call tools (`verify_project`, `session_init`, and optional `fs_read_batch` for up to 5 small files in one call) to avoid chatty back-and-forth loops.
6. **Connection Health Telemetry in `/admin` (Tab 1 ? MCP Servers):**
   * Display live **RTT (`ms`)**, **Circuit State (`CLOSED` / `HALF_OPEN` / `OPEN`)**, **Recent Success Rate %**, and **Last Seen** timestamp next to each connector so intermittent network degradation is visible at a glance.
7. **Self-Healing Local Node Watchdog & Retention Hygiene:**
   * Ship a lightweight Windows/Linux watchdog (`install-autostart.ps1` / `systemd` `Restart=always`) that monitors `mcp-proxy` (`/_healthz`) and `cloudflared`, automatically restarts crashed processes, enforces `MAX_CONCURRENT_JOBS=8`, and prunes job logs older than `7 days`.
