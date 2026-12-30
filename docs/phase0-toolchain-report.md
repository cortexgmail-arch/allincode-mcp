# Phase 0 Toolchain Inspection & Live Smoke-Test Report

**Date:** 2026-12-29  
**Workspace:** `C:\Projects\AgentWorkspace\AllInCode-MCP`  
**Scope:** Phase 0 only (git hygiene, binary/doc inspection, `mcp-proxy` + CBM loopback wiring, live MCP smoke test). No Cloudflare Worker, Durable Object SQLite, or `node-core-mcp` code created.

---

## 1. Git Hygiene

- Initialized Git repository (`git init`).
- Created [.gitignore](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/.gitignore) ignoring:
  - `tools/`
  - `node_modules/`, `dist/`, `coverage/`
  - `.wrangler/`, `.dev.vars`, `.env*`
  - `*.log`
  - Temporary SQLite test databases (`*.db`, `*.db-wal`, `*.db-shm`, `*.db-journal`, `*.sqlite`, `*.sqlite-wal`, `*.sqlite-shm`, `*.sqlite-journal`, `*.sqlite3`, `*.sqlite3-wal`, `*.sqlite3-shm`, `*.sqlite3-journal`)
- Verified via `git check-ignore -v tools/ tools/bin/mcp-proxy.exe` -> matched `.gitignore:2:tools/` (never staged or tracked).

---

## 2. Installed Binary & System Tool Versions

### Staged Binaries (`tools/bin/`, gitignored)

| Binary | Version | Size (bytes) | MotW (`Zone.Identifier`) | Notes |
| --- | --- | ---: | --- | --- |
| `mcp-proxy.exe` | `1.8.0` | 10,179,072 | Clean | Go aggregator (`tbxark/mcp-proxy`) |
| `codebase-memory-mcp.exe` | `0.13.0` | 352,054,272 | Clean | Pure C binary with embedded grammars + UI + embeddings; `--version` cold `393ms`, warm `119ms` |
| `cloudflared.exe` | `2026.12.2 (built 2026-12-17T05:15 UTC)` | 56,006,800 | Clean | Newer than system-installed `cloudflared` (`2026.12.0`) |
| `ast-grep.exe` | `0.51.4` | 57,635,840 | Clean | **Not on system `PATH`**; warm `--version` `95–151ms` |
| `sg.exe` | `0.51.4` (deprecated alias) | 57,636,864 | Clean | Prints stderr warning: ``WARNING: `sg` is deprecated. Use `ast-grep` instead.`` — always invoke `ast-grep.exe` |

### Cloned Reference Repos (`tools/repos/`, gitignored)

| Repo | HEAD Commit |
| --- | --- |
| `mcp-proxy` | `dba5ac1` |
| `codebase-memory-mcp` | `59ae66b` |
| `ast-grep` | `d8492df` |
| `serena` | `8fbaa08` |

### System Tools

| Tool | Version | Resolved Path |
| --- | --- | --- |
| `rg` (ripgrep) | `15.2.0 (rev e89fff89ac)` (`+pcre2`, PCRE2 10.45 w/ JIT, runtime AVX2) | `C:\Users\M\bin\rg.exe` |
| `fd` | `10.5.0` | `C:\Users\M\bin\fd.exe` |
| `node` | `v24.18.1` | `C:\Program Files\nodejs\node.exe` |
| `npm` | `12.0.2` | `C:\Program Files\nodejs\npm.ps1` |
| `python` | `Python 3.14.5` | `C:\msys64\ucrt64\bin\python.exe` (MSYS2 UCRT64 shadows Windows `py`) |
| `py` | `Python 3.14.6` | `C:\Windows\py.exe` |
| `git` | `2.55.0.windows.3` | `C:\Program Files\Git\cmd\git.exe` |
| `cloudflared` (system) | `2026.12.0 (built 2026-12-03T06:32 UTC)` | `C:\Program Files (x86)\cloudflared\cloudflared.exe` |
| `ast-grep` / `sg` | Not on `PATH` | Use `tools/bin/ast-grep.exe` |

---

## 3. Verified `mcp-proxy` Configuration, Endpoints & Protocol

Source-verified against `tools/repos/mcp-proxy/docs/CONFIGURATION.md`, `docs/USAGE.md`, `config.go`, `http.go`, `client.go`, and live HTTP calls.

### Local Wiring Config
- Path: [configs/mcp-proxy.local.json](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/configs/mcp-proxy.local.json)
- Bind address: `127.0.0.1:8787` (strictly loopback; never `0.0.0.0` or `:8787`)
- `baseURL`: `http://127.0.0.1:8787`
- `type`: `streamable-http` (default in v1.8.0)
- `startupGracePeriod`: `"60s"` (raised from default `"30s"` after measuring 23–28s CBM startup latency; see Section 5)
- Downstream backend `cbm`:
  - `command`: `"tools/bin/codebase-memory-mcp.exe"` (relative to repo root working directory)
  - `args`: `[]`
  - `timeout`: `"30s"` (must be a Go duration string — bare numbers are rejected by `Duration.UnmarshalJSON`)
  - `env`: `{ "CBM_LOG_LEVEL": "warn" }`
  - `options`: `{ "panicIfInvalid": true, "logEnabled": true }`
- Config validation: `mcp-proxy.exe -config configs\mcp-proxy.local.json -check-config` -> `Config OK: 1 MCP server(s) configured`.

### HTTP Endpoints & Transport Mode

| Purpose | URL (configured default) | Method(s) | Auth | Verified Behavior |
| --- | --- | --- | --- | --- |
| Liveness probe | `http://127.0.0.1:8787/_healthz` | `GET`, `HEAD` | Never required | HTTP `200`, `{"name":"allincode-local-mcp-proxy","serverCount":1,"status":"ok","version":"0.1.0"}` |
| Readiness probe | `http://127.0.0.1:8787/_readyz` | `GET`, `HEAD` | Never required | `503` `"initializing"` until backends mount or `startupGracePeriod` elapses; `200` `"ok"` once CBM initialized; `503` `"degraded"` (+ `unhealthy` array) after 3 consecutive failed keepalive probes (`pingInterval`, default `30s`); `503` `"unavailable"` if 0 enabled backends mounted |
| CBM MCP endpoint (Streamable HTTP) | `http://127.0.0.1:8787/cbm/mcp` | `POST` | `options.authTokens` when configured | Route prefix `/cbm/` mounted in `http.go:mountRoute`. Served in **stateless Streamable HTTP mode** (`server.WithStateLess(true)` in `client.go:1602-1606`) |
| SSE alternative (if `type: "sse"`) | `http://127.0.0.1:8787/cbm/sse` | `GET` / `POST` | `options.authTokens` when configured | Not active in current config; documented for completeness |

### Required & Observed Headers

- `Content-Type: application/json`
- `Accept: application/json, text/event-stream`
- `MCP-Protocol-Version: 2025-11-25` (negotiated version returned by `initialize`; recommended on subsequent requests)
- `Mcp-Session-Id`: **Not returned** (`mcp-proxy` v1.8.0 wraps Streamable HTTP servers with `server.WithStateLess(true)`).
- `Authorization: Bearer <token>` (or bare `<token>`, case-insensitive scheme): Checked in constant time by `newAuthMiddleware` **only when `options.authTokens` is non-empty**. Omitted for the Phase 0 loopback-only smoke test; **Phase 3 must enable `authTokens` via env-var expansion** (enabled by default via `-expand-env=true`) before routing traffic from `cloudflared`.
- `Host`: On loopback listeners, `hostGuardMiddleware` enforces DNS-rebinding protection — `Host` must be `localhost`, `127.0.0.0/8`, `::1`, or match the hostname of `mcpProxy.baseURL`.

### Live Smoke-Test Results

Script: [scripts/phase0-smoke-test.ps1](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/scripts/phase0-smoke-test.ps1) (Windows PowerShell 5.1 compatible).

Because an unrelated local `python.exe` (PID `10620`) was already listening on `127.0.0.1:8787` (see Section 5), the live smoke tests ran via `-Port 8788` (using a temporary config copy in `$env:TEMP`, cleaned up automatically on exit):

| Metric | Run 1 (Cold) | Run 2 (Warm) |
| --- | --- | --- |
| Exit code | `0` | `0` |
| `/_healthz` HTTP `200` | `1,189 ms` | `1,612 ms` |
| `/_readyz` HTTP `200` | `29,034 ms` | `24,415 ms` |
| CBM `Connecting` -> `Successfully initialized` | `28.03 s` | `22.96 s` |
| `POST /cbm/mcp` `initialize` | HTTP `200` (`146 ms`), `application/json` | HTTP `200` (`89 ms`), `application/json` |
| Negotiated `protocolVersion` | `2025-11-25` | `2025-11-25` |
| `serverInfo` | `cbm v0.1.0` | `cbm v0.1.0` |
| `capabilities` | `{"prompts":{"listChanged":true},"resources":{"listChanged":true},"tools":{"listChanged":true}}` | Same |
| `Mcp-Session-Id` | None (stateless mode) | None (stateless mode) |
| `POST /cbm/mcp` `notifications/initialized` | HTTP `202` | HTTP `202` |
| `POST /cbm/mcp` `tools/list` | HTTP `200` (`20 ms`), 1 page, **17 tools** | HTTP `200` (`6 ms`), 1 page, **17 tools** |
| `rg --version` | `ripgrep 15.2.0 (rev e89fff89ac)` | Same |
| `tools/bin/ast-grep.exe --version` | `ast-grep 0.51.4` (`95 ms`) | `ast-grep 0.51.4` (`142 ms`) |
| Process cleanup | 4 PIDs stopped `[1580, 9496, 8456, 5764]`, **0 orphans** | 4 PIDs stopped `[5716, 9584, 12200, 7632]`, **0 orphans** |

---

## 4. Complete CBM Tool Catalog (17 Tools) & Phase 3 Overlap Analysis

All 17 tools returned by `tools/list` in a single page through `mcp-proxy` (zero pagination cursor). CBM v0.13.0 exposes **no shell execution tools and no arbitrary file-write/edit tools** — only code-graph, indexing, ADR, and trace tools.

| # | Tool Name | `readOnlyHint` | CBM `analysis` Profile | CBM `scout` Profile | Overlap with Planned Tier-1 Tools (`node-core-mcp` + Scratchpad) | Phase 3 Recommendation |
| ---: | --- | :---: | :---: | :---: | --- | --- |
| 1 | `check_index_coverage` | `true` | Yes | Yes | None | Keep |
| 2 | `compare_graphs` | `true` | Yes | No | None | Keep |
| 3 | `delete_project` | `false` | No | No | None (mutates CBM index only) | Keep (gated by Gateway `read_only` mode) |
| 4 | `detect_changes` | `true` | Yes | No | None | Keep |
| 5 | `get_architecture` | `true` | Yes | Yes | None | Keep |
| 6 | `get_code_snippet` | `true` | Yes | Yes | **Partial overlap with `fs_read`** (reads indexed symbol source vs. live file lines/SHA-256) | Keep, with clear description boundary: use `fs_read` before SHA-256 edits (`fs_edit_safe`) |
| 7 | `get_file_outline` | `true` | Yes | Yes | Minor overlap with `fs_tree`/`fs_read` (declaration outline of one indexed file) | Keep (cheaper than full-file `fs_read`) |
| 8 | `get_graph_schema` | `true` | Yes | No | None | Keep |
| 9 | `index_repository` | `false` | No | No | None (mutates CBM index only) | Keep (gated by Gateway `read_only` mode; consider `async: true` for large repos and `CBM_ALLOWED_ROOT` scoping) |
| 10 | `index_status` | `true` | Yes | Yes | None | Keep |
| 11 | `ingest_traces` | `false` | No | No | None (mutates CBM trace data) | Keep or optionally block via `toolFilter` unless runtime traces are used |
| 12 | `list_projects` | `true` | Yes | Yes | None | Keep |
| 13 | `manage_adr` | `false` | No | No | **Workflow overlap with `scratch_*`** (persists ADR inside CBM `<db>.adr.db` vs. DO SQLite scratchpad plans/notes; note `readOnlyHint=false` even though `outline`/`get`/`sections` are read modes) | Keep if ADR storage is desired, or block via `toolFilter` to keep planning unified in `scratch_*`; blocked automatically under `read_only=1` |
| 14 | `query_graph` | `true` | Yes | No | None | Keep |
| 15 | `search_code` | `true` | Yes | No | **DIRECT NAME COLLISION with `node-core-mcp`'s planned `search_code`** (CBM searches *indexed files only* with graph ranking; `node-core-mcp` searches live workspace files via `rg`/`ast-grep`) | **CRITICAL:** Either block CBM's `search_code` via `mcp-proxy` `options.toolFilter: { "mode": "block", "list": ["search_code"] }`, OR namespace CBM tools (e.g. `cbm_search_code`) in the Gateway so both can coexist cleanly |
| 16 | `search_graph` | `true` | Yes | Yes | None (structural / BM25 / semantic graph search) | Keep |
| 17 | `trace_path` | `true` | Yes | Yes | None | Keep |

### Built-In CBM Filtering vs. `mcp-proxy` Filtering
- **CBM launch flags:** No flag disables individual tools by name. `--tool-profile=analysis` restricts to the **13** `readOnlyHint=true` tools above; `--tool-profile=scout` restricts to **8** tools. *(Doc drift note: CBM's README states 11 for `analysis` and 7 for `scout`, whereas v0.13.0 `src/mcp/mcp.c:1010-1020` actually allows 13 and 8.)*
- **`CBM_IN_PROCESS=1`:** Forces standalone read-only mode (no coordination daemon, no `index_repository`/`delete_project`/`manage_adr`/`ingest_traces`). Do **not** set if indexing over MCP is needed.
- **`mcp-proxy` `options.toolFilter`:** Supports exact per-tool `mode: "allow"` or `mode: "block"` — ideal in Phase 3 for hiding `search_code` (or optionally `ingest_traces` / `manage_adr`).
- **Gateway `read_only` compatibility:** All 13 read tools accurately set `annotations.readOnlyHint = true`, and all 4 mutating tools set `annotations.readOnlyHint = false` — cleanly aligned with the plan's Default-Deny `read_only` gate.

---

## 5. Windows-Specific Quirks & Phase 3 Action Items

1. **Port `127.0.0.1:8787` Already Occupied on This Host:**
   - `Get-NetTCPConnection -LocalPort 8787` showed an existing `python.exe` (PID `10620`, `C:\msys64\ucrt64\bin\python.exe`) bound to `127.0.0.1:8787`. It was **not** probed or terminated.
   - `configs/mcp-proxy.local.json` remains set strictly to `127.0.0.1:8787` per spec; `scripts/phase0-smoke-test.ps1` now fails fast via a `TcpListener` check if the port is occupied and accepts `-Port <free-port>` (e.g. `-Port 8788`) to test on a free loopback port without touching the base config.
   - **Phase 3:** Confirm which process owns `8787` (or standardize the tunnel origin port to an unused port such as `8788`/`8790`).
2. **Consistent 23–28 s CBM Startup Latency:**
   - Not solely a cold-start Defender scan: Run 1 took `28.0 s` and Run 2 took `23.0 s` for CBM MCP handshake; even `codebase-memory-mcp.exe daemon status` took `~13 s` when no daemon was running.
   - **Mitigation:** Raised `mcpProxy.startupGracePeriod` to `"60s"` (and smoke-test default `-TimeoutSeconds` to `60`). In long-running Phase 3 node operation, keeping `mcp-proxy` running continuously (or running `codebase-memory-mcp.exe daemon start`) amortizes this one-time startup cost.
3. **Multi-Process CBM Daemon Tree on Exit:**
   - Each smoke-test run produced a 4-PID tree (`mcp-proxy.exe` + `codebase-memory-mcp.exe` frontend/daemon/worker). Force-stopping only `mcp-proxy.exe` risks leaving child/daemon processes alive.
   - `scripts/phase0-smoke-test.ps1` snapshots pre-existing PIDs, walks `Win32_Process.ParentProcessId` children-first, waits briefly for any session-managed daemon to self-exit, sweeps newly spawned survivors, and verifies zero orphans.
4. **Cold-Start Delay on `ast-grep.exe` (57 MB) & `sg.exe` Deprecation:**
   - First-ever execution of `tools/bin/ast-grep.exe --version` stalled briefly (~20+ s combined with `sg.exe`, consistent with Windows Defender scanning new unsigned binaries); subsequent warm runs complete in **`95–151 ms`**. No Defender false-positive quarantine occurred.
   - Always invoke `tools/bin/ast-grep.exe`, never `sg.exe` (deprecation warning on stderr).
5. **Spaces in Workspace Path & Relative Paths:**
   - `C:\Projects\AgentWorkspace\AllInCode-MCP` contains spaces. In PowerShell `Start-Process -ArgumentList`, config paths must be explicitly quoted (`"`"$EffectiveConfigPath`""`).
   - Forward-slash relative `"command": "tools/bin/codebase-memory-mcp.exe"` resolves cleanly via Go `os/exec` on Windows when `mcp-proxy.exe` is started with `WorkingDirectory` set to the repo root.
6. **Binary Resolution & Duplicate Tools on `PATH`:**
   - `ast-grep` is not on `PATH` — `node-core-mcp` should resolve `tools/bin/ast-grep.exe` (with `PATH` fallback for Linux/VPS).
   - Two `cloudflared` versions exist (`tools/bin/cloudflared.exe` `2026.12.2` vs. system `2026.12.0`). Prefer `tools/bin/cloudflared.exe` for consistency.
   - `python` resolves to MSYS2 UCRT64 `3.14.5`, while `py` resolves to `3.14.6`. In Phase 4 (`verify_project`), prefer `uv` / explicit venv resolution over bare `python`.
7. **PowerShell 5.1 Compatibility Notes:**
   - `Invoke-WebRequest` requires `-UseBasicParsing` and lacks `-SkipHttpErrorCheck`; `System.Net.HttpWebRequest` gives reliable UTF-8 decoding, numeric status codes, and response headers (`Mcp-Session-Id`).
   - Touch `$proc.Handle` immediately after `Start-Process -PassThru` so `.ExitCode` is populated after premature exit.
   - `Get-NetTCPConnection` took ~13 s on this host; `System.Net.Sockets.TcpListener` bind checks are near-instant.
8. **Upstream CBM Windows Notes (`docs/WINDOWS_TROUBLESHOOTING.md`):**
   - Non-ASCII `CBM_CACHE_DIR` / `CBM_ALLOWED_ROOT` issues were fixed in `v0.10.0`.
   - If `%LOCALAPPDATA%` has capability-SID ACEs granting mutation rights, CBM may refuse daemon creation; set `CBM_RUNTIME_DIR` to an owner-only directory if that ever occurs (did **not** occur on this host).
   - Always pass explicit `CBM_ALLOWED_ROOT` in Phase 3 to confine `index_repository` to approved workspace roots.
