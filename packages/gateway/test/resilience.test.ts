import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_CODES } from "@allincode/shared";
import { renderAdminUi } from "../src/admin/ui.js";
import { encryptEnvelope } from "../src/crypto/vault.js";
import { handleMcpRequest } from "../src/mcp/handler.js";
import {
  CIRCUIT_OPEN_COOLDOWN_MS,
  CircuitBreakerRegistry,
  findDisablingLocalPolicy,
  forwardUpstreamToolCall
} from "../src/proxy/upstream.js";
import { GatewayStateDO } from "../src/do/gateway-state-do.js";
import { createTestGatewayHarness } from "./helpers/sqlite-fake.js";

describe("unstable-network resilience (retry, circuit breaker, job_id auto-routing, telemetry)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries transient 503 on read-only & request_id calls with jittered backoff, and never retries non-idempotent mutations", async () => {
    const harness = createTestGatewayHarness({ ALLOW_LOOPBACK_DEV: "true" });
    const store = harness.doInstance.getStore();
    const enc = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);
    const node = store.createConnector({
      name: "flaky-node",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "http://127.0.0.1:8788",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    const delays: number[] = [];
    const fakeSleep = async (ms: number) => {
      delays.push(ms);
    };

    try {
      // 1. Read-only tool recovers after two transient 503s
      let callCount = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        callCount++;
        const req = JSON.parse(String(init?.body)) as { id: string };
        if (callCount <= 2) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: '{"ok":true}' }], structuredContent: { ok: true } }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const okRes = await forwardUpstreamToolCall({
        connector: node,
        endpointUrl: "http://127.0.0.1:8788/node/mcp",
        authHeaders: {},
        toolName: "fs_read",
        toolArgs: { path: "README.md" },
        allowLoopbackDev: true,
        retryable: true,
        retrySleepFn: fakeSleep,
        retryJitterFn: () => 0.5 // exact 1.0x -> 250ms, 750ms
      });
      expect(callCount).toBe(3);
      expect(delays).toEqual([250, 750]);
      expect(okRes.structuredContent).toEqual({ ok: true });

      // 2. Non-idempotent mutating call (retryable=false) MUST NOT retry on 503
      let mutateCalls = 0;
      delays.length = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        mutateCalls++;
        return new Response("Service Unavailable", { status: 503 });
      });

      await expect(
        forwardUpstreamToolCall({
          connector: node,
          endpointUrl: "http://127.0.0.1:8788/node/mcp",
          authHeaders: {},
          toolName: "fs_edit_safe",
          toolArgs: { path: "a.txt" },
          allowLoopbackDev: true,
          retryable: false,
          retrySleepFn: fakeSleep
        })
      ).rejects.toMatchObject({ code: ERROR_CODES.NODE_OFFLINE });
      expect(mutateCalls).toBe(1);
      expect(delays).toEqual([]);

      // 3. Call with request_id via handleMcpRequest IS retryable and recovers from 503
      let idemCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        idemCalls++;
        const req = JSON.parse(String(init?.body)) as { id: string };
        if (idemCalls === 1) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: '{"ok":true}' }], structuredContent: { ok: true } }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      store.updateConnector(node.id, {
        cached_tools_json: JSON.stringify({
          tools: [
            { name: "fs_edit_safe", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
          ],
          routes: { fs_edit_safe: "http://127.0.0.1:8788/node/mcp" }
        })
      });
      harness.doInstance.invalidateAllCaches();

      const resp = await handleMcpRequest(
        new Request("https://gateway.example.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "fs_edit_safe", arguments: { path: "a.txt", request_id: "r-1" } }
          })
        }),
        {
          store,
          sessions: new Map(),
          getCachedTools: () => harness.doInstance.getCachedTools(),
          getMergedTools: () => harness.doInstance.getMergedTools(),
          env: harness.env,
          headersCache: new Map(),
          retrySleepFn: fakeSleep,
          retryJitterFn: () => 0.5
        }
      );
      expect(resp.status).toBe(200);
      expect(idemCalls).toBe(2);
    } finally {
      harness.close();
    }
  });

  it("opens circuit breaker after 3 failures, fast-fails without fetch, and recovers via HALF_OPEN after cooldown", async () => {
    const harness = createTestGatewayHarness({ ALLOW_LOOPBACK_DEV: "true" });
    const store = harness.doInstance.getStore();
    const enc = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);
    const node = store.createConnector({
      name: "cb-node",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "http://127.0.0.1:8788",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    let fakeNow = 1_700_000_000_000;
    const cb = new CircuitBreakerRegistry({ nowFn: () => fakeNow });

    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNRESET"));

      for (let i = 0; i < 3; i++) {
        await expect(
          forwardUpstreamToolCall({
            connector: node,
            endpointUrl: "http://127.0.0.1:8788/node/mcp",
            authHeaders: {},
            toolName: "fs_read",
            toolArgs: {},
            allowLoopbackDev: true,
            circuitBreakers: cb,
            retryable: false
          })
        ).rejects.toMatchObject({ code: ERROR_CODES.NODE_OFFLINE });
      }
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(cb.getSnapshot(node.id).circuit_state).toBe("OPEN");
      expect(cb.getSnapshot(node.id).consecutive_failures).toBe(3);

      // 4th call fast-fails immediately WITHOUT calling fetch
      await expect(
        forwardUpstreamToolCall({
          connector: node,
          endpointUrl: "http://127.0.0.1:8788/node/mcp",
          authHeaders: {},
          toolName: "fs_read",
          toolArgs: {},
          allowLoopbackDev: true,
          circuitBreakers: cb,
          retryable: false
        })
      ).rejects.toMatchObject({ code: ERROR_CODES.NODE_OFFLINE });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Advance past cooldown -> HALF_OPEN probe succeeds and resets to CLOSED
      fakeNow += CIRCUIT_OPEN_COOLDOWN_MS;
      expect(cb.getSnapshot(node.id).circuit_state).toBe("HALF_OPEN");

      fetchMock.mockImplementationOnce(async (_url, init) => {
        const req = JSON.parse(String(init?.body)) as { id: string };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: '{"recovered":true}' }] }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      await forwardUpstreamToolCall({
        connector: node,
        endpointUrl: "http://127.0.0.1:8788/node/mcp",
        authHeaders: {},
        toolName: "fs_read",
        toolArgs: {},
        allowLoopbackDev: true,
        circuitBreakers: cb,
        retryable: false
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(cb.getSnapshot(node.id).circuit_state).toBe("CLOSED");
      expect(cb.getSnapshot(node.id).consecutive_failures).toBe(0);
      expect(typeof cb.getSnapshot(node.id).last_rtt_ms).toBe("number");
    } finally {
      harness.close();
    }
  });

  it("auto-routes job_logs and job_stop to exact owner tunnel_node when node_id is omitted", async () => {
    const harness = createTestGatewayHarness({ ALLOW_LOOPBACK_DEV: "true" });
    const store = harness.doInstance.getStore();
    const enc = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);

    const nodeA = store.createConnector({
      name: "node-a",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "https://node-a.example.com",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });
    const nodeB = store.createConnector({
      name: "node-b",
      prefix: "nodeb",
      type: "tunnel_node",
      endpoint_url: "https://node-b.example.com",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    const mkCatalog = (base: string) => ({
      tools: [
        { name: "job_run", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
        { name: "job_logs", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "job_stop", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
      ],
      routes: {
        job_run: `${base}/node/mcp`,
        job_logs: `${base}/node/mcp`,
        job_stop: `${base}/node/mcp`
      }
    });
    store.updateConnector(nodeA.id, { cached_tools_json: JSON.stringify(mkCatalog("https://node-a.example.com")) });
    store.updateConnector(nodeB.id, { cached_tools_json: JSON.stringify(mkCatalog("https://node-b.example.com")) });
    harness.doInstance.invalidateAllCaches();

    const hitUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      hitUrls.push(String(url));
      const req = JSON.parse(String(init?.body)) as { id: string; params: { name: string } };
      const payload =
        req.params.name === "job_run"
          ? { job_id: "job_on_node_b", status: "running" }
          : { ok: true, owner_url: String(url) };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const call = async (name: string, args: Record<string, unknown>) =>
      harness.doInstance.fetch(
        new Request("https://gateway.example.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
        })
      );

    try {
      // Start job explicitly on node-b
      await call("job_run", { node_id: "node-b", command: "sleep 10", request_id: "j-b-1" });
      // Call job_logs & job_stop WITHOUT node_id -> must route to node-b (NOT default node-a!)
      const logsResp = (await (await call("job_logs", { job_id: "job_on_node_b" })).json()) as {
        result: { structuredContent: { owner_url: string } };
      };
      const stopResp = (await (await call("job_stop", { job_id: "job_on_node_b" })).json()) as {
        result: { structuredContent: { owner_url: string } };
      };

      expect(logsResp.result.structuredContent.owner_url).toBe("https://node-b.example.com/node/mcp");
      expect(stopResp.result.structuredContent.owner_url).toBe("https://node-b.example.com/node/mcp");
      expect(hitUrls.every((u) => u.startsWith("https://node-b.example.com"))).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("exposes circuit_state, consecutive_failures, and last_rtt_ms in GET /api/connectors and renders telemetry safely in Tab 1 UI", async () => {
    const harness = createTestGatewayHarness({
      ADMIN_SECRET_PATH: "adm-res",
      ADMIN_PASSWORD: "StrongPassword!123"
    });
    const store = harness.doInstance.getStore();
    const enc = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);
    const node = store.createConnector({
      name: "telemetry-node",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "https://tel.example.com",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });
    harness.doInstance.getCircuitBreakers().recordSuccess(node.id, 42);

    try {
      const login = await harness.doInstance.fetch(
        new Request("https://gateway.example.test/adm-res/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: "StrongPassword!123" })
        })
      );
      const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;

      const list = (await (
        await harness.doInstance.fetch(
          new Request("https://gateway.example.test/adm-res/api/connectors", {
            headers: { Cookie: cookie }
          })
        )
      ).json()) as {
        connectors: Array<{
          circuit_state: string;
          consecutive_failures: number;
          last_rtt_ms: number | null;
        }>;
      };
      expect(list.connectors[0]!.circuit_state).toBe("CLOSED");
      expect(list.connectors[0]!.consecutive_failures).toBe(0);
      expect(list.connectors[0]!.last_rtt_ms).toBe(42);

      const html = renderAdminUi("/adm-res");
      expect(html).not.toContain("innerHTML");
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
      expect(html).toContain("circuit_state");
      expect(html).toContain("last_rtt_ms");
    } finally {
      harness.close();
    }
  });

  it("persists job_owners across DO restarts, maps serena/cbm poll policies, skips verify_project retries, forwards _meta policies, and reports skipped_ssrf_connectors", async () => {
    const harness = createTestGatewayHarness({
      ADMIN_SECRET_PATH: "adm-v3",
      ADMIN_PASSWORD: "StrongPassword!123",
      ALLOW_LOOPBACK_DEV: "true"
    });
    const store = harness.doInstance.getStore();
    const enc = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);
    const nodeA = store.createConnector({
      name: "node-a",
      prefix: "",
      type: "tunnel_node",
      endpoint_url: "https://a.example.com",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });
    const nodeB = store.createConnector({
      name: "node-b",
      prefix: "b_",
      type: "tunnel_node",
      endpoint_url: "https://b.example.com",
      encrypted_auth_json: enc,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });
    const mkCat = (base: string) => ({
      tools: [
        { name: "job_logs", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "git_push", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }
      ],
      routes: { job_logs: `${base}/node/mcp`, git_push: `${base}/node/mcp` }
    });
    store.updateConnector(nodeA.id, { cached_tools_json: JSON.stringify(mkCat("https://a.example.com")) });
    store.updateConnector(nodeB.id, { cached_tools_json: JSON.stringify(mkCat("https://b.example.com")) });
    harness.doInstance.recordJobOwner("job_survives_restart", nodeB.id);
    store.upsertLocalToolPolicy({ tool_key: "git_push", enabled: true, auto_ai_detect: false, ai_locked: true });
    store.upsertLocalToolPolicy({ tool_key: "serena", enabled: false, auto_ai_detect: true, ai_locked: false });
    store.upsertLocalToolPolicy({ tool_key: "cbm", enabled: false, auto_ai_detect: true, ai_locked: false });

    try {
      // 1. Policy mapping for serena & cbm over HTTP and poll://
      expect(findDisablingLocalPolicy(store, "find_symbol", "http://127.0.0.1:8788/serena/mcp")).toBe("serena");
      expect(findDisablingLocalPolicy(store, "find_symbol", "poll://local-serena")).toBe("serena");
      expect(findDisablingLocalPolicy(store, "list_projects", "poll://local-cbm")).toBe("cbm");

      // 2. verify_project must NOT retry on transient 503
      let verifyCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        verifyCalls++;
        return new Response("Service Unavailable", { status: 503 });
      });
      await expect(
        forwardUpstreamToolCall({
          connector: nodeA,
          endpointUrl: "https://a.example.com/node/mcp",
          authHeaders: {},
          toolName: "verify_project",
          toolArgs: {},
          allowLoopbackDev: true,
          retryable: true,
          retrySleepFn: async () => {}
        })
      ).rejects.toMatchObject({ code: ERROR_CODES.NODE_OFFLINE });
      expect(verifyCalls).toBe(1);

      // 3. Fresh DO instance over same SQLite recovers job_owners & forwards _meta.allincode_policies on git_push
      let seenUrl = "";
      let seenMeta: unknown = null;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        seenUrl = String(url);
        const body = JSON.parse(String(init?.body)) as { id: string; params: { _meta?: unknown } };
        seenMeta = body.params._meta ?? null;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"ok":true}' }] } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const restarted = new GatewayStateDO({ storage: { sql: harness.sql } } as unknown as DurableObjectState, harness.env);
      const logsResp = await restarted.fetch(
        new Request("https://gateway.example.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_logs", arguments: { job_id: "job_survives_restart" } } })
        })
      );
      expect(logsResp.status).toBe(200);
      expect(seenUrl).toBe("https://b.example.com/node/mcp");

      await restarted.fetch(
        new Request("https://gateway.example.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "git_push", arguments: { request_id: "gp-sync" } } })
        })
      );
      expect((seenMeta as { allincode_policies?: Array<{ tool_key: string; enabled: boolean }> })?.allincode_policies?.find((p) => p.tool_key === "git_push")?.enabled).toBe(true);

      // 4. Backup import reports skipped_ssrf_connectors
      const login = await restarted.fetch(
        new Request("https://gateway.example.test/adm-v3/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: "StrongPassword!123" })
        })
      );
      const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
      const csrf = ((await login.json()) as { csrf_token: string }).csrf_token;
      const imp = (await (
        await restarted.fetch(
          new Request("https://gateway.example.test/adm-v3/api/backup/import", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf },
            body: JSON.stringify({
              connectors: [{ name: "node-a", endpoint_url: "http://169.254.169.254/latest/meta-data" }]
            })
          })
        )
      ).json()) as { skipped_ssrf_connectors: Array<{ name: string }> };
      expect(imp.skipped_ssrf_connectors.map((s) => s.name)).toEqual(["node-a"]);
    } finally {
      harness.close();
    }
  });
});
