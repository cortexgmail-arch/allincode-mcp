import { describe, expect, it } from "vitest";
import { ERROR_CODES, SCRATCH_MAX_BYTES, SCRATCHPAD_GUIDANCE } from "@allincode/shared";
import worker from "../src/index.js";
import { runMigrations } from "../src/do/migrations.js";
import { GatewayStore } from "../src/do/store.js";
import { FakeSqlStorage, createTestGatewayHarness } from "./helpers/sqlite-fake.js";

function mcpPost(
  path: string,
  body: unknown,
  options?: { token?: string; sessionId?: string }
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream"
  };
  if (options?.token !== undefined) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options?.sessionId) {
    headers["Mcp-Session-Id"] = options.sessionId;
  }
  return new Request(`https://gateway.example.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

describe("DO SQLite migrations & schema constraints", () => {
  it("creates all 8 required tables (v3) and seeds default local_tool_policies idempotently", () => {
    const sql = new FakeSqlStorage();
    try {
      const v = runMigrations(sql, 1_000);
      expect(v).toBe(3);
      expect(sql.listTables()).toEqual([
        "audit_logs",
        "connectors",
        "idempotency_cache",
        "job_owners",
        "local_tool_policies",
        "offline_queue",
        "scratchpad",
        "settings"
      ]);

      const store = new GatewayStore(sql, () => 2_000);
      const policies = store.listLocalToolPolicies();
      expect(policies.map((p) => p.tool_key)).toEqual([
        "cbm",
        "fs_edit_safe",
        "git_push",
        "job_run",
        "playwright",
        "python_bundle",
        "rust_bundle",
        "serena",
        "verify_project"
      ]);

      const gitPush = policies.find((p) => p.tool_key === "git_push")!;
      expect(gitPush.enabled).toBe(false);
      expect(gitPush.auto_ai_detect).toBe(false);
      expect(gitPush.ai_locked).toBe(true);

      const cbm = policies.find((p) => p.tool_key === "cbm")!;
      expect(cbm.enabled).toBe(true);
      expect(cbm.auto_ai_detect).toBe(true);
      expect(cbm.ai_locked).toBe(false);

      // Mutate a policy and verify re-running migrations does not overwrite it
      store.upsertLocalToolPolicy({
        tool_key: "cbm",
        enabled: true,
        auto_ai_detect: true,
        ai_locked: true
      });
      expect(runMigrations(sql, 3_000)).toBe(3);
      const afterRerun = store.listLocalToolPolicies().find((p) => p.tool_key === "cbm")!;
      expect(afterRerun.ai_locked).toBe(true);

      // Verify SQL CHECK constraints
      expect(() =>
        sql.exec(
          `INSERT INTO connectors (id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint, created_at, updated_at)
           VALUES ('1', 'bad', 'gh_', 'invalid_type', 'https://example.com', 'v1:a:b', '••••', 1, 1)`
        )
      ).toThrow();

      expect(() =>
        sql.exec(
          `INSERT INTO connectors (id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint, created_at, updated_at)
           VALUES ('2', 'gh', '', 'remote_http_mcp', 'https://api.github.com/mcp', 'v1:a:b', '••••', 1, 1)`
        )
      ).toThrow();

      // Empty prefix is permitted for tunnel_node
      sql.exec(
        `INSERT INTO connectors (id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint, created_at, updated_at)
         VALUES ('3', 'pc', '', 'tunnel_node', 'https://pc.example.com/mcp', 'v1:a:b', '••••', 1, 1)`
      );
      expect(store.countConnectors()).toBe(1);
    } finally {
      sql.close();
    }
  });
});

describe("MCP Streamable HTTP gateway, scratchpad, idempotency & kill switch", () => {
  it("handles health, auth, secret path alias, initialize, notifications, ping, tools/list, and DELETE", async () => {
    const harness = createTestGatewayHarness({ ADMIN_SECRET_PATH: "s3cr3t-path" });
    try {
      // Unauthenticated health probe
      const healthResp = await worker.fetch(
        new Request("https://gateway.example.test/health"),
        harness.env
      );
      expect(healthResp.status).toBe(200);
      expect(healthResp.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(healthResp.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(healthResp.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(await healthResp.json()).toEqual({ ok: true, service: "allincode-mcp" });

      // Missing auth on /mcp -> 401 UNAUTHORIZED
      const unauth = await worker.fetch(
        mcpPost("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        harness.env
      );
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("X-Robots-Tag")).toBe("noindex");
      const unauthBody = (await unauth.json()) as { error: { data: { code: string } } };
      expect(unauthBody.error.data.code).toBe(ERROR_CODES.UNAUTHORIZED);

      // Wrong secret path -> 404
      const wrongAlias = await worker.fetch(
        mcpPost(
          "/wrong-secret/mcp",
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { token: harness.env.MCP_CLIENT_TOKEN }
        ),
        harness.env
      );
      expect(wrongAlias.status).toBe(404);

      // Initialize over /<ADMIN_SECRET_PATH>/mcp alias
      const initResp = await worker.fetch(
        mcpPost(
          "/s3cr3t-path/mcp",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {} }
          },
          { token: harness.env.MCP_CLIENT_TOKEN }
        ),
        harness.env
      );
      expect(initResp.status).toBe(200);
      const sessionId = initResp.headers.get("Mcp-Session-Id");
      expect(sessionId).toBeTruthy();
      const initBody = (await initResp.json()) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: { listChanged: boolean } };
        };
      };
      expect(initBody.result.protocolVersion).toBe("2025-11-25");
      expect(initBody.result.serverInfo).toEqual({
        name: "allincode-mcp",
        version: "1.1.0"
      });
      expect(initBody.result.capabilities.tools.listChanged).toBe(false);

      // notifications/initialized -> 202 Accepted
      const notifResp = await worker.fetch(
        mcpPost(
          "/mcp",
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { token: harness.env.MCP_CLIENT_TOKEN, sessionId: sessionId! }
        ),
        harness.env
      );
      expect(notifResp.status).toBe(202);

      // ping -> {}
      const pingResp = await worker.fetch(
        mcpPost(
          "/mcp",
          { jsonrpc: "2.0", id: 2, method: "ping" },
          { token: harness.env.MCP_CLIENT_TOKEN, sessionId: sessionId! }
        ),
        harness.env
      );
      expect(pingResp.status).toBe(200);
      expect((await pingResp.json()) as { result: unknown }).toMatchObject({ result: {} });

      // tools/list -> built-in Tier-1 tools with scratchpad guidance embedded
      const listResp = await worker.fetch(
        mcpPost(
          "/mcp",
          { jsonrpc: "2.0", id: 3, method: "tools/list" },
          { token: harness.env.MCP_CLIENT_TOKEN, sessionId: sessionId! }
        ),
        harness.env
      );
      expect(listResp.status).toBe(200);
      const listBody = (await listResp.json()) as {
        result: { tools: Array<{ name: string; description: string }> };
      };
      expect(listBody.result.tools.map((t) => t.name)).toEqual([
        "scratch_write",
        "scratch_append",
        "scratch_read",
        "scratch_list",
        "scratch_search",
        "scratch_delete",
        "gateway_status",
        "queue_status",
        "queue_drain"
      ]);
      const scratchWriteTool = listBody.result.tools.find((t) => t.name === "scratch_write")!;
      expect(scratchWriteTool.description).toContain(SCRATCHPAD_GUIDANCE);

      // DELETE /mcp -> 204 No Content
      const delResp = await worker.fetch(
        new Request("https://gateway.example.test/mcp", {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${harness.env.MCP_CLIENT_TOKEN}`,
            "Mcp-Session-Id": sessionId!
          }
        }),
        harness.env
      );
      expect(delResp.status).toBe(204);
      expect(delResp.headers.get("Referrer-Policy")).toBe("no-referrer");
    } finally {
      harness.close();
    }
  });

  it("enforces scratchpad CRUD, SHA-256 integrity, 256 KB cap, TTL expiry, idempotency, kill_switch, and secret-free audit logs", async () => {
    const harness = createTestGatewayHarness();
    let fakeNow = 1_700_000_000_000;
    const store = harness.doInstance.getStore();
    // Override store clock for deterministic TTL expiry test
    Object.defineProperty(store, "nowFn", { value: () => fakeNow });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await worker.fetch(
        mcpPost(
          "/mcp",
          { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
          { token: harness.env.MCP_CLIENT_TOKEN }
        ),
        harness.env
      );
      expect(resp.status).toBe(200);
      return (await resp.json()) as {
        result?: {
          isError?: boolean;
          structuredContent: Record<string, unknown>;
        };
        error?: { code: number; message: string; data?: { code?: string } };
      };
    };

    try {
      const secretNote = "plan-content-do-not-leak-in-audit-logs";

      // 1. Write with TTL and request_id
      const writeRes = await callTool(10, "scratch_write", {
        key: "plans/phase1",
        content: secretNote,
        ttl_hours: 1,
        request_id: "req-write-1"
      });
      expect(writeRes.error).toBeUndefined();
      const sha = writeRes.result!.structuredContent.content_sha256 as string;
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      expect(writeRes.result!.structuredContent.size_bytes).toBe(secretNote.length);

      // 2. Idempotent replay with same request_id + same args (reordered keys) returns cached result
      const replayRes = await callTool(11, "scratch_write", {
        request_id: "req-write-1",
        ttl_hours: 1,
        content: secretNote,
        key: "plans/phase1"
      });
      expect(replayRes.error).toBeUndefined();
      expect(replayRes.result!.structuredContent.content_sha256).toBe(sha);

      // 3. Conflicting replay with same request_id + different args -> IDEMPOTENCY_CONFLICT
      const conflictRes = await callTool(12, "scratch_write", {
        key: "plans/phase1",
        content: "different-content",
        ttl_hours: 1,
        request_id: "req-write-1"
      });
      expect(conflictRes.error?.data?.code).toBe(ERROR_CODES.IDEMPOTENCY_CONFLICT);

      // 4. Reject payload exceeding 256 KB
      const tooBig = await callTool(13, "scratch_write", {
        key: "plans/too-big",
        content: "a".repeat(SCRATCH_MAX_BYTES + 1)
      });
      expect(tooBig.error?.data?.code).toBe(ERROR_CODES.INVALID_PARAMS);

      // Exactly 256 KB succeeds
      const exactMax = await callTool(14, "scratch_write", {
        key: "plans/exact-max",
        content: "b".repeat(SCRATCH_MAX_BYTES)
      });
      expect(exactMax.error).toBeUndefined();
      expect(exactMax.result!.structuredContent.size_bytes).toBe(SCRATCH_MAX_BYTES);

      // 5. Read & list before TTL expiry
      const readRes = await callTool(15, "scratch_read", { key: "plans/phase1" });
      expect(readRes.result!.structuredContent.found).toBe(true);
      expect(readRes.result!.structuredContent.content).toBe(secretNote);
      expect(readRes.result!.structuredContent.content_sha256).toBe(sha);

      const listRes = await callTool(16, "scratch_list", { prefix: "plans/" });
      expect(listRes.result!.structuredContent.count).toBe(2);

      // 6. Advance clock past 1h TTL -> plans/phase1 expires, plans/exact-max persists
      fakeNow += 3_600_001;
      const expiredRead = await callTool(17, "scratch_read", { key: "plans/phase1" });
      expect(expiredRead.result!.isError).toBeUndefined();
      expect(expiredRead.result!.structuredContent.found).toBe(false);
      expect(expiredRead.result!.structuredContent.error_code).toBe("NOT_FOUND");

      const listAfterExpiry = await callTool(18, "scratch_list", { prefix: "plans/" });
      expect(listAfterExpiry.result!.structuredContent.count).toBe(1);

      // 7. Delete with idempotency replay & conflict check
      const del1 = await callTool(19, "scratch_delete", {
        key: "plans/exact-max",
        request_id: "req-del-1"
      });
      expect(del1.result!.structuredContent.deleted).toBe(true);

      const delReplay = await callTool(20, "scratch_delete", {
        key: "plans/exact-max",
        request_id: "req-del-1"
      });
      // Replayed response keeps original deleted=true rather than re-running and seeing false
      expect(delReplay.result!.structuredContent.deleted).toBe(true);

      const delConflict = await callTool(21, "scratch_delete", {
        key: "plans/other",
        request_id: "req-del-1"
      });
      expect(delConflict.error?.data?.code).toBe(ERROR_CODES.IDEMPOTENCY_CONFLICT);

      // 8. Enable kill switch -> mutating tools blocked, read tools & gateway_status allowed
      store.setKillSwitch(true);
      const blockedWrite = await callTool(22, "scratch_write", {
        key: "plans/blocked",
        content: "nope"
      });
      expect(blockedWrite.error?.data?.code).toBe(ERROR_CODES.KILL_SWITCH_ACTIVE);

      const blockedDelete = await callTool(23, "scratch_delete", {
        key: "plans/blocked"
      });
      expect(blockedDelete.error?.data?.code).toBe(ERROR_CODES.KILL_SWITCH_ACTIVE);

      const statusRes = await callTool(24, "gateway_status", {});
      expect(statusRes.error).toBeUndefined();
      expect(statusRes.result!.structuredContent.kill_switch).toBe(true);
      expect(statusRes.result!.structuredContent.tool_count).toBe(9);
      const summary = statusRes.result!.structuredContent.local_tool_policies_summary as {
        total: number;
        enabled: number;
        disabled: number;
        ai_locked: number;
      };
      expect(summary.disabled).toBe(summary.total - summary.enabled);
      expect(JSON.stringify(statusRes.result!.structuredContent)).not.toContain(
        harness.env.MASTER_KEY
      );
      expect(JSON.stringify(statusRes.result!.structuredContent)).not.toContain(
        harness.env.MCP_CLIENT_TOKEN
      );

      // 9. Verify audit logs recorded events with ZERO secrets or scratchpad content
      const logs = store.listAuditLogs(50);
      expect(logs.length).toBeGreaterThanOrEqual(10);
      const serializedLogs = JSON.stringify(logs);
      expect(serializedLogs).not.toContain(harness.env.MASTER_KEY);
      expect(serializedLogs).not.toContain(harness.env.MCP_CLIENT_TOKEN);
      expect(serializedLogs).not.toContain(secretNote);
      expect(logs.some((l) => l.status === ERROR_CODES.IDEMPOTENCY_CONFLICT)).toBe(true);
      expect(logs.some((l) => l.status === ERROR_CODES.KILL_SWITCH_ACTIVE)).toBe(true);
      expect(logs.some((l) => l.status === "ok_idempotent_replay")).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("supports scratch_append, expected_sha256 concurrency, scratch_search, anti-rot staleness, and prefix/stale bulk delete", async () => {
    const harness = createTestGatewayHarness();
    let fakeNow = 1_700_000_000_000;
    const store = harness.doInstance.getStore();
    Object.defineProperty(store, "nowFn", { value: () => fakeNow });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = await worker.fetch(
        mcpPost(
          "/mcp",
          { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
          { token: harness.env.MCP_CLIENT_TOKEN }
        ),
        harness.env
      );
      expect(resp.status).toBe(200);
      return (await resp.json()) as {
        result?: {
          isError?: boolean;
          structuredContent: Record<string, unknown>;
        };
        error?: { code: number; message: string; data?: { code?: string } };
      };
    };

    try {
      // 1. scratch_write + expected_sha256 optimistic concurrency
      const w1 = await callTool(100, "scratch_write", {
        key: "proj/handoff.md",
        content: "# Handoff v1\nStatus: Phase 1 done"
      });
      expect(w1.error).toBeUndefined();
      const sha1 = w1.result!.structuredContent.content_sha256 as string;

      const badShaWrite = await callTool(101, "scratch_write", {
        key: "proj/handoff.md",
        content: "# Handoff v2",
        expected_sha256: "0".repeat(64)
      });
      expect(badShaWrite.error?.data?.code).toBe(ERROR_CODES.SHA256_MISMATCH);

      const goodShaWrite = await callTool(102, "scratch_write", {
        key: "proj/handoff.md",
        content: "# Handoff v2\nStatus: Phase 2 done",
        expected_sha256: sha1
      });
      expect(goodShaWrite.error).toBeUndefined();
      const sha2 = goodShaWrite.result!.structuredContent.content_sha256 as string;
      expect(sha2).not.toBe(sha1);

      // 2. scratch_append (creates missing, appends with separator, preserves TTL, checks expected_sha256, idempotency)
      const appCreate = await callTool(103, "scratch_append", {
        key: "proj/log.md",
        content: "Step 1: init",
        ttl_hours: 48,
        request_id: "req-app-1"
      });
      expect(appCreate.error).toBeUndefined();
      expect(appCreate.result!.structuredContent.created).toBe(true);
      const logExpiresAt = appCreate.result!.structuredContent.expires_at as number;
      const logSha1 = appCreate.result!.structuredContent.content_sha256 as string;

      // Idempotent replay does not double-append
      const appReplay = await callTool(104, "scratch_append", {
        key: "proj/log.md",
        content: "Step 1: init",
        ttl_hours: 48,
        request_id: "req-app-1"
      });
      expect(appReplay.error).toBeUndefined();
      expect(appReplay.result!.structuredContent.content_sha256).toBe(logSha1);

      const appSecond = await callTool(105, "scratch_append", {
        key: "proj/log.md",
        content: "Step 2: verify PASS",
        expected_sha256: logSha1
      });
      expect(appSecond.error).toBeUndefined();
      expect(appSecond.result!.structuredContent.created).toBe(false);
      // Preserves existing expires_at when ttl_hours is omitted
      expect(appSecond.result!.structuredContent.expires_at).toBe(logExpiresAt);

      const readLog = await callTool(106, "scratch_read", { key: "proj/log.md" });
      expect(readLog.result!.structuredContent.content).toBe("Step 1: init\nStep 2: verify PASS");

      const appBadSha = await callTool(107, "scratch_append", {
        key: "proj/log.md",
        content: "Step 3",
        expected_sha256: logSha1
      });
      expect(appBadSha.error?.data?.code).toBe(ERROR_CODES.SHA256_MISMATCH);

      // 3. Anti-rot freshness & staleness: advance clock 8 days (192h > 168h default), then write a fresh entry
      fakeNow += 192 * 3_600_000;
      await callTool(108, "scratch_write", {
        key: "proj/fresh-plan.md",
        content: "Current sprint: Phase 3 PASS\nOwner: Alice"
      });
      await callTool(109, "scratch_write", {
        key: "other/note.md",
        content: "Unrelated project PASS"
      });

      // scratch_list sorts newest-first and reports stale_count & is_stale
      const listAll = await callTool(110, "scratch_list", { prefix: "proj/" });
      expect(listAll.error).toBeUndefined();
      expect(listAll.result!.structuredContent.count).toBe(2); // proj/log.md expired after 48h!
      expect(listAll.result!.structuredContent.stale_count).toBe(1);
      const entries = listAll.result!.structuredContent.entries as Array<{
        key: string;
        is_stale: boolean;
        age_hours: number;
      }>;
      expect(entries[0]!.key).toBe("proj/fresh-plan.md");
      expect(entries[0]!.is_stale).toBe(false);
      expect(entries[1]!.key).toBe("proj/handoff.md");
      expect(entries[1]!.is_stale).toBe(true);
      expect(entries[1]!.age_hours).toBe(192);

      // include_stale: false hides stale entries
      const listFreshOnly = await callTool(111, "scratch_list", {
        prefix: "proj/",
        include_stale: false
      });
      expect(listFreshOnly.result!.structuredContent.count).toBe(1);
      expect(listFreshOnly.result!.structuredContent.stale_count).toBe(1);

      // 4. scratch_search (case-insensitive, prefix, include_stale: false, max_results)
      const searchRes = await callTool(112, "scratch_search", {
        query: "phase",
        prefix: "proj/"
      });
      expect(searchRes.error).toBeUndefined();
      expect(searchRes.result!.structuredContent.count).toBe(2);
      const matches = searchRes.result!.structuredContent.matches as Array<{
        key: string;
        line: number;
        text: string;
        is_stale: boolean;
      }>;
      expect(matches[0]!.key).toBe("proj/fresh-plan.md");
      expect(matches[0]!.line).toBe(1);
      expect(matches[0]!.is_stale).toBe(false);
      expect(matches[1]!.key).toBe("proj/handoff.md");
      expect(matches[1]!.line).toBe(2);
      expect(matches[1]!.is_stale).toBe(true);

      const searchFreshOnly = await callTool(113, "scratch_search", {
        query: "phase",
        prefix: "proj/",
        include_stale: false
      });
      expect(searchFreshOnly.result!.structuredContent.count).toBe(1);

      const searchCapped = await callTool(114, "scratch_search", {
        query: "PASS",
        case_sensitive: true,
        max_results: 1
      });
      expect(searchCapped.result!.structuredContent.count).toBe(1);
      expect(searchCapped.result!.structuredContent.truncated).toBe(true);

      // 5. scratch_delete with prefix + only_stale: true (prunes only stale entries, keeps fresh)
      const badDeleteBoth = await callTool(115, "scratch_delete", {
        key: "proj/handoff.md",
        prefix: "proj/"
      });
      expect(badDeleteBoth.error?.data?.code).toBe(ERROR_CODES.INVALID_PARAMS);

      const pruneStale = await callTool(116, "scratch_delete", {
        prefix: "proj/",
        only_stale: true,
        request_id: "req-prune-1"
      });
      expect(pruneStale.error).toBeUndefined();
      expect(pruneStale.result!.structuredContent.deleted).toBe(true);
      expect(pruneStale.result!.structuredContent.deleted_count).toBe(1);
      expect(pruneStale.result!.structuredContent.deleted_keys).toEqual(["proj/handoff.md"]);

      // proj/fresh-plan.md still intact, other/note.md still intact
      const afterPrune = await callTool(117, "scratch_list", { prefix: "proj/" });
      expect(afterPrune.result!.structuredContent.count).toBe(1);

      // Full prefix delete removes remaining proj/ entries without touching other/
      const delPrefix = await callTool(118, "scratch_delete", { prefix: "proj/" });
      expect(delPrefix.result!.structuredContent.deleted_count).toBe(1);
      expect(delPrefix.result!.structuredContent.deleted_keys).toEqual(["proj/fresh-plan.md"]);

      const otherStillThere = await callTool(119, "scratch_read", { key: "other/note.md" });
      expect(otherStillThere.result!.structuredContent.found).toBe(true);

      // 6. Kill switch blocks scratch_append but allows scratch_search
      store.setKillSwitch(true);
      const blockedAppend = await callTool(120, "scratch_append", {
        key: "other/note.md",
        content: "blocked"
      });
      expect(blockedAppend.error?.data?.code).toBe(ERROR_CODES.KILL_SWITCH_ACTIVE);

      const allowedSearch = await callTool(121, "scratch_search", { query: "Unrelated" });
      expect(allowedSearch.error).toBeUndefined();
      expect(allowedSearch.result!.structuredContent.count).toBe(1);
    } finally {
      harness.close();
    }
  });
});
