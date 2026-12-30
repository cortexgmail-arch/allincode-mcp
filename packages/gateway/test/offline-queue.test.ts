import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_CODES } from "@allincode/shared";
import { encryptEnvelope } from "../src/crypto/vault.js";
import worker from "../src/index.js";
import { createTestGatewayHarness } from "./helpers/sqlite-fake.js";

const SECRET_PATH = "q-test-path";
const ADMIN_PASS = "QueueAdminPass!123";

function mcpReq(token: string, body: unknown): Request {
  return new Request("https://gateway.example.test/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify(body)
  });
}

describe("DO SQLite offline_queue, sync vs async separation, TTL & auto-drain", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails fast on sync fs_read, queues job_run(queue_if_offline: true), expires stale items, and drains via queue_drain and /test", async () => {
    const harness = createTestGatewayHarness({
      ALLOW_LOOPBACK_DEV: "true",
      ADMIN_SECRET_PATH: SECRET_PATH,
      ADMIN_PASSWORD: ADMIN_PASS
    });
    const store = harness.doInstance.getStore();
    let fakeNow = 1_700_000_000_000;
    Object.defineProperty(store, "nowFn", { value: () => fakeNow });

    const encrypted = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);
    const node = store.createConnector({
      name: "win-local",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "http://127.0.0.1:8788",
      encrypted_auth_json: encrypted,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    store.updateConnector(node.id, {
      cached_tools_json: JSON.stringify({
        tools: [
          { name: "fs_read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "job_run", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
        ],
        routes: {
          fs_read: "http://127.0.0.1:8788/node/mcp",
          job_run: "http://127.0.0.1:8788/node/mcp"
        }
      })
    });
    harness.doInstance.invalidateAllCaches();

    try {
      // Simulate node offline
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"));

      // 1. Sync interactive tool MUST fail fast with NODE_OFFLINE even with queue_if_offline: true
      const syncResp = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "fs_read", arguments: { path: "README.md", queue_if_offline: true } }
          }),
          harness.env
        )
      ).json()) as { error: { data: { code: string } } };
      expect(syncResp.error.data.code).toBe(ERROR_CODES.NODE_OFFLINE);

      // 2. job_run with queue_if_offline: true enqueues cleanly in offline_queue
      const q1Resp = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "job_run",
              arguments: {
                command: "echo hello",
                request_id: "offline-job-1",
                queue_if_offline: true,
                ttl_hours: 2
              }
            }
          }),
          harness.env
        )
      ).json()) as { result: { structuredContent: { queued: boolean; queue_id: string; status: string } } };
      expect(q1Resp.result.structuredContent.queued).toBe(true);
      expect(q1Resp.result.structuredContent.status).toBe("queued");
      const q1Id = q1Resp.result.structuredContent.queue_id;

      // Second item with short TTL to test expiration
      const qShortResp = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "job_run",
              arguments: {
                command: "echo expire-me",
                request_id: "offline-job-exp",
                queue_if_offline: true,
                ttl_hours: 0.5
              }
            }
          }),
          harness.env
        )
      ).json()) as { result: { structuredContent: { queue_id: string } } };
      const qExpId = qShortResp.result.structuredContent.queue_id;

      // Advance clock 1h: qExpId expires, q1Id remains queued
      fakeNow += 3_600_000;
      const expStatus = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "queue_status", arguments: { queue_id: qExpId } }
          }),
          harness.env
        )
      ).json()) as { result: { structuredContent: { status: string } } };
      expect(expStatus.result.structuredContent.status).toBe("expired");

      // 3. Bring node back online and drain via queue_drain
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { id: string; method: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: {} } }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "fs_read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
                  { name: "job_run", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
                ]
              }
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ status: "completed", output: "hello" }) }],
              structuredContent: { status: "completed", output: "hello" }
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const drainResp = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "queue_drain", arguments: {} }
          }),
          harness.env
        )
      ).json()) as { result: { structuredContent: { completed: number; failed: number } } };
      expect(drainResp.result.structuredContent.completed).toBe(1);
      expect(drainResp.result.structuredContent.failed).toBe(0);

      const q1After = (await (
        await worker.fetch(
          mcpReq(harness.env.MCP_CLIENT_TOKEN, {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "queue_status", arguments: { queue_id: q1Id } }
          }),
          harness.env
        )
      ).json()) as { result: { structuredContent: { status: string; result: { structuredContent: { output: string } } } } };
      expect(q1After.result.structuredContent.status).toBe("completed");
      expect(q1After.result.structuredContent.result.structuredContent.output).toBe("hello");

      // 4. Enqueue another task while offline, then verify POST /api/connectors/:id/test auto-drains on recovery
      store.enqueueOfflineTask({
        connector_id: node.id,
        tool_name: "job_run",
        args_json: JSON.stringify({ command: "echo auto", request_id: "auto-drain-1" }),
        request_id: "auto-drain-1"
      });
      const loginResp = await worker.fetch(
        new Request(`https://gateway.example.test/${SECRET_PATH}/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: ADMIN_PASS })
        }),
        harness.env
      );
      const cookie = loginResp.headers.get("Set-Cookie")!.split(";")[0]!;
      const { csrf_token } = (await loginResp.json()) as { csrf_token: string };

      const testResp = (await (
        await worker.fetch(
          new Request(`https://gateway.example.test/${SECRET_PATH}/api/connectors/${node.id}/test`, {
            method: "POST",
            headers: { Cookie: cookie, "X-CSRF-Token": csrf_token }
          }),
          harness.env
        )
      ).json()) as { ok: boolean; queue_drain?: { completed: number } };
      expect(testResp.ok).toBe(true);
      expect(testResp.queue_drain?.completed).toBe(1);

      // 5. Deduplicate enqueueOfflineTask on (connector_id, tool_name, request_id)
      const dedup1 = store.enqueueOfflineTask({
        connector_id: node.id,
        tool_name: "job_run",
        args_json: JSON.stringify({ command: "echo dedup", request_id: "dedup-req-1" }),
        request_id: "dedup-req-1"
      });
      const dedup2 = store.enqueueOfflineTask({
        connector_id: node.id,
        tool_name: "job_run",
        args_json: JSON.stringify({ command: "echo dedup", request_id: "dedup-req-1" }),
        request_id: "dedup-req-1"
      });
      expect(dedup2.id).toBe(dedup1.id);
      const queuedMatches = store
        .listOfflineQueueItems({ connector_id: node.id, status: "queued" })
        .filter((item) => item.request_id === "dedup-req-1");
      expect(queuedMatches).toHaveLength(1);

      // 6. Global Kill Switch blocks auto-drain during POST /api/connectors/:id/test
      store.setKillSwitch(true);
      const testUnderKill = (await (
        await worker.fetch(
          new Request(`https://gateway.example.test/${SECRET_PATH}/api/connectors/${node.id}/test`, {
            method: "POST",
            headers: { Cookie: cookie, "X-CSRF-Token": csrf_token }
          }),
          harness.env
        )
      ).json()) as { ok: boolean; queue_drain?: { completed: number } };
      expect(testUnderKill.ok).toBe(true);
      expect(testUnderKill.queue_drain).toBeUndefined();
      expect(store.getOfflineQueueItem(dedup1.id)?.status).toBe("queued");
      store.setKillSwitch(false);
    } finally {
      harness.close();
    }
  });
});
