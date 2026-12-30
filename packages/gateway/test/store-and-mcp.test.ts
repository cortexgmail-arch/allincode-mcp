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
        version: "1.0.0"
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
        "scratch_read",
        "scratch_list",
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
      expect(statusRes.result!.structuredContent.tool_count).toBe(7);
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
});
