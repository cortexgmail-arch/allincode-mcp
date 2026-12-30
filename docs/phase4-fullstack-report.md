# Phase 4 Full-Stack Live E2E & Report

**Date:** 2026-12-29  
**Workspace:** `C:\Projects\AgentWorkspace\AllInCode-MCP`  
**Scope:** Async job runner (`job_run`, `job_logs`, `job_stop`), unified `verify_project`, DO SQLite `v2` `offline_queue` + `queue_status`/`queue_drain`/auto-drain, Windows & Linux `cloudflared` Zero Trust setup scripts + reference ingress YAML, unit tests, and live two-hop full-stack E2E verification (`wrangler dev` ↔ `mcp-proxy` ↔ `node-core` + `cbm`). No `DockerRuntime` spawning or host `git_push` implemented (Phase 5).

---

## 1. Host Tool Matrix Verified

| Tool | Status | Version / Path |
| --- | --- | --- |
| `node` | Installed | `v24.18.1` (`C:\Program Files\nodejs\node.exe`) |
| `ruff` | Installed | `ruff 0.16.8` |
| `ty` | Installed | `ty 1.5.0 (0942e1bcb 2026-12-17)` |
| `mypy` | Not installed | `verify_project` uses `ty` primary, `mypy` fallback |
| `pytest` | Installed | `pytest 9.1.1` |
| `uv` | Installed | `uv 0.12.10` |
| `cargo` | Not installed | `verify_project` skips Rust gates cleanly with reason |
| `serena` | Installed | `Serena 2.1.0` (`C:\Users\M\.local\bin\serena.exe`) |
| `rg` | Installed | `ripgrep 15.2.0` |
| `ast-grep` | Installed | `0.51.4` (`tools/bin/ast-grep.exe`) |
| `mcp-proxy` | Installed | `1.8.0` (`tools/bin/mcp-proxy.exe`) |
| `codebase-memory-mcp` | Installed | `0.13.0` (`tools/bin/codebase-memory-mcp.exe`) |
| `cloudflared` | Installed | `2026.12.2` (`tools/bin/cloudflared.exe`) |
| `docker` | Not installed | Phase 5 scope |

---

## 2. Full-Stack Tool Surface (`33` Unique Tools, `0` Duplicates)

- **Cloudflare Worker Gateway Built-ins (`7`):** `scratch_write`, `scratch_read`, `scratch_list`, `scratch_delete`, `gateway_status`, `queue_status`, `queue_drain`
- **`node-core-mcp` (`10`):** `node_status`, `session_init`, `fs_tree`, `fs_read`, `fs_edit_safe`, `search_code`, `job_run`, `job_logs`, `job_stop`, `verify_project`
- **`codebase-memory-mcp` (`16`):** full catalog minus `search_code` (blocked via `mcp-proxy` `options.toolFilter`)

---

## 3. Live Two-Hop E2E Benchmark (`scripts/phase4-e2e-fullstack-test.ps1`)

Chain tested end-to-end on real `workerd` (Cloudflare Durable Object SQLite) + `tbxark/mcp-proxy` + `node-core-mcp` + `codebase-memory-mcp`:

`MCP Client → Worker (127.0.0.1:8789) → mcp-proxy (127.0.0.1:8788) → node-core / cbm`

| Step | Latency | Result |
| --- | ---: | --- |
| `mcp-proxy /_readyz` (initial) | `28,616 ms` | HTTP `200` (`node` + `cbm`) |
| `wrangler dev /health` | `15,314 ms` | HTTP `200` (local DO SQLite) |
| Admin `/api/connectors/:id/test` | `491 ms` | `status=OK`, `tools=26` (`10` node + `16` cbm) |
| 2-hop `initialize` | `123 ms` | `Mcp-Session-Id` returned |
| 2-hop `tools/list` | `57 ms` | **`33` unique tools**, **`0` duplicates** |
| 2-hop `search_code` (`rg`) | `322 ms` | `matches=8` |
| 2-hop `verify_project` (`python`) | `6,001 ms` | `ok=true`, `gates=4` (`ruff_format`, `ruff_check`, `ty_check`, `pytest`) |
| 2-hop `job_run` + `job_logs` (async) | `775 ms` | Initial async dispatch + byte-offset streaming to EOF (`24` bytes, both chunks captured) |
| Offline sync `fs_read` | `2,186 ms` | Failed fast with `NODE_OFFLINE` |
| Offline `job_run(queue_if_offline: true)` | `2,141 ms` | Enqueued (`status=queued`, `queue_id=q_5856218c7f1d4ef0`) |
| Restarted `mcp-proxy /_readyz` | `25,763 ms` | HTTP `200` |
| `queue_drain` | `1,932 ms` | `completed=1` |
| `queue_status(queue_id)` | `48 ms` | `status=completed`, output contains `offline-recovered` |
| Teardown | Clean | **0 orphan processes** (`mcp-proxy`, `codebase-memory-mcp`, `workerd`), temp `.dev.vars` & `.tmp-phase4-e2e/` deleted |

---

## 4. Build, Typecheck, Unit Tests & Tunnel Scripts

- `npm run build`: exit **`0`** (`@allincode/gateway` `943.31 KiB` / `158.31 KiB` gzip; `@allincode/node-core` and `@allincode/shared` compiled cleanly).
- `npm run typecheck`: exit **`0`** across all 3 workspaces.
- `npm test`: exit **`0`** — **10 test files, 74 tests passed** (`32.43s`), including:
  - `packages/node-core/test/jobs-and-verify.test.ts` (5 tests: fast `job_run`, replay/`IDEMPOTENCY_CONFLICT`, path jail, async `job_logs` byte-offset streaming + `job_stop` process-tree kill, real Python `ruff`/`ty`/`pytest` fail + pass, missing `cargo` graceful skip, `pytest_target` path-jail check).
  - `packages/gateway/test/offline-queue.test.ts` (1 test: sync `fs_read` fails fast with `NODE_OFFLINE`, async `job_run(queue_if_offline: true)` buffers in `offline_queue`, TTL expiry, `queue_drain`, and `POST /api/connectors/:id/test` auto-drain).
- Tunnel artifacts (zero hardcoded secrets, all target strictly `http://127.0.0.1:8788`):
  - [setup-tunnel-windows.ps1](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/scripts/setup-tunnel-windows.ps1) — PS 5.1 parse `0` errors; `-DryRun` exit **`0`**.
  - [setup-tunnel-linux.sh](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/scripts/setup-tunnel-linux.sh) — `bash -n` exit **`0`**; `--dry-run` exit **`0`**.
  - [cloudflared.example.yml](file:///C:/Projects/AgentWorkspace/AllInCode-MCP/configs/cloudflared.example.yml) — catch-all `http_status:404`.

---

## 5. Observed Quirks & Notes

1. **Direct `node.exe` launch for `wrangler.js` on Windows:** Invoking `wrangler.cmd` through `cmd.exe /c` failed prematurely (`code=1`) due to Windows quote-stripping when multiple paths contain spaces (`AllInCode-MCP`). Launching `node.exe node_modules\wrangler\bin\wrangler.js dev ...` directly resolved it cleanly.
2. **Non-fatal `workerd` stderr warning:** `wrangler` logged one `Uncaught TypeError: Can't read from request stream after response has been sent.` — likely from `POST /api/connectors/:id/test` returning immediately without draining the empty `{}` request body. Worth draining/ignoring unused request bodies in Phase 5 cleanup.
3. **Loopback refusal latency (`~2.1 s`):** Windows TCP loopback SYN refusal on a closed port (`127.0.0.1:8788`) takes ~2 seconds per connection attempt before returning `NODE_OFFLINE`.
4. **CBM startup latency remains `25–28 s`** across restarts (consistent with Phase 0). Keeping `mcp-proxy` running continuously amortizes this cost.
5. **Note:** `ALLOW_LOOPBACK_DEV="true"` was written only to a temporary `.dev.vars` during the E2E run and deleted in `finally`; it is never set in `wrangler.toml`.
