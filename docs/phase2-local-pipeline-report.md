# Phase 2 Local Coding Node & Pipeline E2E Report

**Date:** 2026-12-29  
**Workspace:** `C:\Projects\AgentWorkspace\AllInCode-MCP`  
**Scope:** Additive error codes in `@allincode/shared`, full `packages/node-core` stdio MCP server, `configs/mcp-proxy.local.json` standardized on `127.0.0.1:8788`, unit tests, and live practical E2E verification over Streamable HTTP. No `/admin` UI, remote GitHub/GitLab proxying, `cloudflared`, or Docker runtime implemented yet.

---

## 1. Verified Worker-to-Local HTTP Pipeline Contract

Local topology behind `tbxark/mcp-proxy` v1.8.0 (bound strictly to loopback `127.0.0.1:8788`, never `0.0.0.0`, never `8787`):

| Route | Backend Process | Transport | Protocol | Tool Count | Auth Note |
| --- | --- | --- | --- | ---: | --- |
| `GET /_healthz` | `mcp-proxy` | HTTP | JSON | — | Unauthenticated liveness |
| `GET /_readyz` | `mcp-proxy` | HTTP | JSON | — | Unauthenticated readiness (`200` when both `node` & `cbm` mounted; `startupGracePeriod: "60s"`) |
| `POST /node/mcp` | `node packages/node-core/dist/index.js` | stdio → stateless Streamable HTTP | `2025-11-25` | **6** | Add `options.authTokens` via env var before tunnel exposure |
| `POST /cbm/mcp` | `tools/bin/codebase-memory-mcp.exe` | stdio → stateless Streamable HTTP | `2025-11-25` | **16** | `options.toolFilter` blocks `search_code` (`mode: "block"`) |

- **Total combined tools exposed:** `6 + 16 = 22` (**0 duplicate tool names** verified live).
- **Required HTTP headers:** `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-11-25` (`Mcp-Session-Id` is not returned by `mcp-proxy` stateless mode).

### `node-core-mcp` Tier-1 Tool Surface (`6` tools)

| Tool | `readOnlyHint` | Purpose |
| --- | :---: | --- |
| `node_status` | `true` | Hostname, OS/platform, `workspace_root`, runtime detection (`native`, `docker`), binary availability (`rg`, `ast-grep`, `codebase-memory-mcp`, `uv`, `serena`), active session state |
| `session_init` | `false` | Validates `project_dir` inside `WORKSPACE_ROOT`, falls back cleanly `docker` → `native` with warning when Docker is absent, and enforces `local_tool_policies` (`ai_locked` + manual-only) |
| `fs_tree` | `true` | Clean workspace directory tree (ignores `.git`, `node_modules`, `tools`, `dist`, `.wrangler`; depth/entry caps) |
| `fs_read` | `true` | UTF-8 read with optional 1-indexed line slicing, full-file SHA-256, `total_lines`, and `size_bytes` |
| `fs_edit_safe` | `false` | Atomic temp-file + rename `write` / unique `replace`, mandatory `request_id` idempotency (`IDEMPOTENCY_CONFLICT`), optional `expected_sha256` (`SHA256_MISMATCH`) |
| `search_code` | `true` | Live workspace search via `rg --json` (`mode: "text"`) or `tools/bin/ast-grep.exe` (`mode: "ast"`, 1-indexed line numbers) |

### Additive Shared Error Codes (`@allincode/shared`)
Added to `packages/shared/src/errors.ts` (preserving all 7 Phase 1 codes → **10 total**):
- `PATH_OUTSIDE_WORKSPACE` (HTTP `403`, RPC `-32012`)
- `SHA256_MISMATCH` (HTTP `409`, RPC `-32013`)
- `TOOL_DISABLED_BY_POLICY` (HTTP `403`, RPC `-32014`)

---

## 2. Live Practical E2E Latency Benchmark (`scripts/phase2-e2e-local-test.ps1`)

Executed against `127.0.0.1:8788` (exit code `0`, total wall-clock `28 s`, **0 orphans** remaining after stopping 5-PID tree `[4512, 3744, 7900, 6088, 3644]`):

| Step | Latency | Result / Details |
| --- | ---: | --- |
| `/_healthz` | `357 ms` | HTTP `200` (`serverCount: 2`, `version: "0.2.0"`) |
| `/_readyz` (`node` + `cbm`) | `15,708 ms` | HTTP `200` (`node` mounted immediately; `cbm` ~13.4 s) |
| `node initialize` | `72 ms` | `protocolVersion: "2025-11-25"` |
| `node tools/list` | `9 ms` | 6 tools |
| `cbm initialize` | `4 ms` | `protocolVersion: "2025-11-25"` |
| `cbm tools/list` | `14 ms` | 16 tools (`search_code` blocked) |
| `node: node_status` | `3,392 ms` | `docker=False`, `rg=True`, `ast-grep=True`, `uv=True`, `serena=False` |
| `node: session_init` | `23 ms` | `effective=native` (fallback warning emitted), `locked_overrides_ignored: ["git_push"]` |
| `node: fs_tree` | `54 ms` | `packages/shared` → `entries=13` |
| `node: search_code (text/rg)` | `123 ms` | `resolveSessionToolPolicies` → `matches=8` |
| `node: search_code (ast-grep)` | `192 ms` | `function $NAME($$$ARGS): $RET { $$$BODY }` → `matches=8` |
| `node: fs_edit_safe (write)` | `25 ms` | `.tmp-phase2-e2e/sample.txt` created atomically |
| `node: fs_read` | `10 ms` | Full-file SHA-256 matched write response (`36` bytes) |
| `node: fs_edit_safe (SHA mismatch)` | `30 ms` | Rejected with `SHA256_MISMATCH` |
| `node: fs_edit_safe (replace)` | `14 ms` | Unique replace succeeded with new SHA-256 |
| `node: fs_edit_safe (replay)` | `7 ms` | Same `request_id` + same args → `replayed=true` |
| `node: fs_edit_safe (idem conflict)` | `9 ms` | Same `request_id` + different args → `IDEMPOTENCY_CONFLICT` |
| `cbm: list_projects` | `879 ms` | HTTP `200`, OK |

---

## 3. Build, Typecheck & Unit Test Verification

- `npm run build`: exit **`0`**
  - `@allincode/gateway`: `wrangler deploy --dry-run --outdir dist` (`816.75 KiB` / `129.76 KiB` gzip; DO binding `GATEWAY_STATE`)
  - `@allincode/node-core`: `tsc -p tsconfig.build.json` (`dist/index.js`)
  - `@allincode/shared`: `tsc -p tsconfig.build.json` (`dist/index.js`)
- `npm run typecheck`: exit **`0`** across all 3 workspaces.
- `npm test`: exit **`0`** — **6 test files, 62 tests passed** (`54` Phase 1 + `8` new `node-core` tests covering workspace jail, symlink escape, `node_status`, `session_init` Docker→native fallback + `ai_locked`, `fs_tree`, `fs_read`, atomic `fs_edit_safe` + SHA-256 + idempotency, and live `rg` + `ast-grep` search).
- `tools/bin/mcp-proxy.exe -check-config -config configs/mcp-proxy.local.json`: `Config OK: 2 MCP server(s) configured` (exit `0`).

---

## 4. `Serena` & Host Tool Status

| Tool | Status on This Host | Details |
| --- | --- | --- |
| `uv` / `uvx` | **Installed** | `uv 0.12.10` at `C:\Users\M\AppData\Local\hermes\bin\uv.exe` |
| `docker` | **Not installed** | `session_init` falls back cleanly to `runtime: "native"` with warning |
| `serena` | **Not installed** | Reference repo cloned at `tools/repos/serena` (`8fbaa08`); CLI not on `PATH` |

**Exact Serena Install Command (when ready for optional LSP editing; GPL-3.0-or-later standalone external process):**
```powershell
uv tool install -p 3.13 serena-agent
serena init
```
Per `tools/repos/serena/README.md`, Serena's overlapping basic tools (`search_for_pattern`, `replace_content`, `list_dir`, `find_file`, `read_file`, `execute_shell_command`) should be disabled via Serena context/mode config or `mcp-proxy` `options.toolFilter` before enabling alongside `node-core-mcp`.

---

## 5. Observed Windows Quirks & Notes

1. **`node_status` latency (`3.39 s`):** Dominated by the `docker info` probe timing out/failing when Docker is absent plus 5 parallel `--version` subprocess spawns. Fine for status checks; consider caching `docker` probe briefly if polled frequently.
2. **Workspace ESM export fix (`@allincode/shared`):** Updated `packages/shared/package.json` `exports` so `import`/`default` resolve to `./dist/index.js` (keeping `types` at `./src/index.ts`). This lets raw Node 24 execute `node packages/node-core/dist/index.js` directly without `.js`/`.ts` resolution errors. Ensure `@allincode/shared` is built before running `node-core` standalone.
3. **`ast-grep 0.51.4` JSON lines are 0-indexed:** `search_code` (`mode: "ast"`) converts `range.start.line` / `range.end.line` to 1-indexed line numbers and normalizes Windows `\` paths to POSIX `/`.
4. **`git_push` default `ai_locked` semantics:** `git_push` defaults to `enabled: false, auto_ai_detect: false, ai_locked: true` per Phase 1's contract (where `disable: ["git_push"]` is tested as a no-op in `packages/shared/test/shared.test.ts`). The Phase 2 E2E script therefore sends `enable: ["git_push"]` to verify `locked_overrides_ignored` blocks flipping a locked-OFF tool ON.
5. **First E2E launch transient exit:** An initial run of `scripts/phase2-e2e-local-test.ps1` exited prematurely with `mcp-proxy` code `1` (before stderr tail logging was added to the script). Adding stderr tail output and re-running immediately passed end-to-end (`E2E_EXIT=0`, `15.7 s` readiness, `0` orphans). Keep `startupGracePeriod: "60s"` and stderr logging enabled in scripts.
6. **Non-blocking `npm install` warning:** npm 12 warned about blocked postinstall scripts for `esbuild@0.28.2` and `workerd@1.20261217.1`; builds, Vitest, and `mcp-proxy` E2E all passed without approving them.
