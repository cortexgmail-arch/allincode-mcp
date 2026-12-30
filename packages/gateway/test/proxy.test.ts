import { afterEach, describe, expect, it, vi } from "vitest";
import { ERROR_CODES } from "@allincode/shared";
import { encryptEnvelope } from "../src/crypto/vault.js";
import worker from "../src/index.js";
import { validateEndpointUrl } from "../src/security/auth.js";
import { createTestGatewayHarness } from "./helpers/sqlite-fake.js";

function mcpCall(token: string, body: unknown): Request {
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

describe("upstream MCP proxying & security gates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("proxies remote_http_mcp with prefixing, decrypted auth headers, read_only gate, disabled block, and kill_switch", async () => {
    const harness = createTestGatewayHarness();
    const store = harness.doInstance.getStore();
    const upstreamToken = "ghp_super_secret_token_8f2a";
    const encrypted = await encryptEnvelope(
      JSON.stringify({ headers: { Authorization: `Bearer ${upstreamToken}` } }),
      harness.env.MASTER_KEY,
      1
    );

    const gh = store.createConnector({
      name: "github",
      prefix: "gh_",
      type: "remote_http_mcp",
      endpoint_url: "https://api.github.com/mcp",
      encrypted_auth_json: encrypted,
      token_hint: "••••8f2a",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    store.updateConnector(gh.id, {
      cached_tools_json: JSON.stringify({
        tools: [
          {
            name: "list_issues",
            description: "List GitHub issues",
            inputSchema: { type: "object", properties: { repo: { type: "string" } } },
            annotations: { readOnlyHint: true }
          },
          {
            name: "create_issue",
            description: "Create GitHub issue",
            inputSchema: { type: "object", properties: { title: { type: "string" } } },
            annotations: { readOnlyHint: false }
          },
          {
            name: "mystery_op",
            description: "Unknown tool",
            inputSchema: { type: "object" }
          }
        ],
        routes: {}
      })
    });
    harness.doInstance.invalidateAllCaches();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${upstreamToken}`);
      expect(String(input)).toBe("https://api.github.com/mcp");
      const reqBody = JSON.parse(String(init?.body)) as {
        id: string;
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      expect(reqBody.method).toBe("tools/call");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: reqBody.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ forwarded_tool: reqBody.params.name, args: reqBody.params.arguments }) }]
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    try {
      // 1. tools/list exposes prefixed remote tools
      const listResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
        harness.env
      );
      const listJson = (await listResp.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      const names = listJson.result.tools.map((t) => t.name);
      expect(names).toContain("gh_list_issues");
      expect(names).toContain("gh_create_issue");

      // 2. tools/call strips `gh_` prefix and injects decrypted Authorization header
      const callResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "gh_list_issues", arguments: { repo: "allincode/core" } }
        }),
        harness.env
      );
      const callJson = (await callResp.json()) as {
        result: { content: Array<{ text: string }> };
      };
      expect(JSON.parse(callJson.result.content[0]!.text)).toEqual({
        forwarded_tool: "list_issues",
        args: { repo: "allincode/core" }
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 3. read_only = 1 blocks mutating and unknown tools with READ_ONLY_BLOCKED
      store.updateConnector(gh.id, { read_only: true });
      harness.doInstance.invalidateAllCaches();

      const roMutate = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "gh_create_issue", arguments: { title: "hi" } }
        }),
        harness.env
      );
      expect(((await roMutate.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.READ_ONLY_BLOCKED
      );

      const roUnknown = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "gh_mystery_op", arguments: {} }
        }),
        harness.env
      );
      expect(((await roUnknown.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.READ_ONLY_BLOCKED
      );

      // Read-only call still succeeds
      const roRead = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "gh_list_issues", arguments: {} }
        }),
        harness.env
      );
      expect(((await roRead.json()) as { error?: unknown }).error).toBeUndefined();

      // 4. Global kill_switch blocks mutating remote calls even when read_only = 0
      store.updateConnector(gh.id, { read_only: false });
      store.setKillSwitch(true);
      harness.doInstance.invalidateAllCaches();

      const killResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "gh_create_issue", arguments: { title: "blocked" } }
        }),
        harness.env
      );
      expect(((await killResp.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.KILL_SWITCH_ACTIVE
      );

      // 5. Disabling connector omits it from tools/list AND blocks tools/call immediately
      store.setKillSwitch(false);
      store.updateConnector(gh.id, { enabled: false });
      harness.doInstance.invalidateAllCaches();

      const disabledList = (await (
        await worker.fetch(
          mcpCall(harness.env.MCP_CLIENT_TOKEN, { jsonrpc: "2.0", id: 7, method: "tools/list" }),
          harness.env
        )
      ).json()) as { result: { tools: Array<{ name: string }> } };
      expect(disabledList.result.tools.some((t) => t.name.startsWith("gh_"))).toBe(false);

      const disabledCall = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "gh_list_issues", arguments: {} }
        }),
        harness.env
      );
      expect(((await disabledCall.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.TOOL_DISABLED_BY_POLICY
      );

      // Audit logs never contain decrypted secrets
      const serializedLogs = JSON.stringify(store.listAuditLogs(50));
      expect(serializedLogs).not.toContain(upstreamToken);
      expect(serializedLogs).not.toContain(harness.env.MASTER_KEY);
    } finally {
      harness.close();
    }
  });

  it("routes tunnel_node canonically across /node/mcp + /cbm/mcp, enforces ai_locked on session_init, injects node_id on multi-node, and fails fast with NODE_OFFLINE", async () => {
    const harness = createTestGatewayHarness({ ALLOW_LOOPBACK_DEV: "true" });
    const store = harness.doInstance.getStore();
    const encrypted = await encryptEnvelope(JSON.stringify({ headers: {} }), harness.env.MASTER_KEY, 1);

    const node1 = store.createConnector({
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
    const node2 = store.createConnector({
      name: "vps-linux",
      prefix: "vps",
      type: "tunnel_node",
      endpoint_url: "https://vps.example.com",
      encrypted_auth_json: encrypted,
      token_hint: "none",
      key_version: 1,
      enabled: true,
      read_only: false,
      read_only_overrides: {}
    });

    const nodeCatalog = {
      tools: [
        {
          name: "session_init",
          inputSchema: { type: "object", properties: { project_dir: { type: "string" } } },
          annotations: { readOnlyHint: false }
        },
        {
          name: "fs_edit_safe",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { readOnlyHint: false }
        },
        {
          name: "list_projects",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true }
        }
      ],
      routes: {
        session_init: "http://127.0.0.1:8788/node/mcp",
        fs_edit_safe: "http://127.0.0.1:8788/node/mcp",
        list_projects: "http://127.0.0.1:8788/cbm/mcp"
      }
    };
    store.updateConnector(node1.id, { cached_tools_json: JSON.stringify(nodeCatalog) });
    store.updateConnector(node2.id, {
      cached_tools_json: JSON.stringify({
        tools: nodeCatalog.tools,
        routes: {
          session_init: "https://vps.example.com/node/mcp",
          fs_edit_safe: "https://vps.example.com/node/mcp",
          list_projects: "https://vps.example.com/cbm/mcp"
        }
      })
    });

    // Lock CBM ON in DO SQLite so AI cannot disable it via session_init
    store.upsertLocalToolPolicy({
      tool_key: "cbm",
      enabled: true,
      auto_ai_detect: true,
      ai_locked: true
    });
    harness.doInstance.invalidateAllCaches();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://vps.example.com")) {
        throw new Error("ECONNREFUSED");
      }
      const reqBody = JSON.parse(String(init?.body)) as {
        id: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      // Confirm gateway stripped ai_locked toggles (`cbm` and `git_push`) before forwarding
      if (reqBody.params.name === "session_init") {
        expect(reqBody.params.arguments.disable).toEqual(["playwright"]);
        expect(reqBody.params.arguments.enable).toEqual([]);
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: reqBody.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ url, ok: true }) }],
            structuredContent: { url, ok: true }
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    try {
      // Multi-node tools/list exposes canonical unprefixed names WITH optional node_id injected
      const listJson = (await (
        await worker.fetch(
          mcpCall(harness.env.MCP_CLIENT_TOKEN, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
          harness.env
        )
      ).json()) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> };
      };
      const sessionTool = listJson.result.tools.find((t) => t.name === "session_init")!;
      expect(sessionTool).toBeDefined();
      expect(sessionTool.inputSchema.properties?.node_id).toBeDefined();

      // session_init enforces DO SQLite ai_locked policies
      const sessResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "session_init",
            arguments: {
              node_id: "win-local",
              project_dir: "app",
              enable: ["git_push"],
              disable: ["cbm", "playwright"]
            }
          }
        }),
        harness.env
      );
      const sessJson = (await sessResp.json()) as {
        result: {
          structuredContent: {
            active: string[];
            disabled: string[];
            locked_overrides_ignored: Array<{ tool_key: string }>;
          };
        };
      };
      expect(sessJson.result.structuredContent.active).toContain("cbm");
      expect(sessJson.result.structuredContent.disabled).toContain("git_push");
      expect(
        sessJson.result.structuredContent.locked_overrides_ignored.map((l) => l.tool_key).sort()
      ).toEqual(["cbm", "git_push"]);

      // Routes CBM tool to /cbm/mcp sub-endpoint
      const cbmResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_projects", arguments: { node_id: "win-local" } }
        }),
        harness.env
      );
      const cbmJson = (await cbmResp.json()) as { result: { structuredContent: { url: string } } };
      expect(cbmJson.result.structuredContent.url).toBe("http://127.0.0.1:8788/cbm/mcp");
      expect(fetchMock).toHaveBeenCalled();

      // Unreachable tunnel_node fails fast with NODE_OFFLINE
      const offlineResp = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "list_projects", arguments: { node_id: "vps-linux" } }
        }),
        harness.env
      );
      expect(((await offlineResp.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.NODE_OFFLINE
      );

      // Disabling fs_edit_safe in local_tool_policies omits and blocks it immediately
      store.upsertLocalToolPolicy({
        tool_key: "fs_edit_safe",
        enabled: false,
        auto_ai_detect: false,
        ai_locked: true
      });
      harness.doInstance.invalidateAllCaches();

      const blockedEdit = await worker.fetch(
        mcpCall(harness.env.MCP_CLIENT_TOKEN, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "fs_edit_safe", arguments: { path: "a.txt" } }
        }),
        harness.env
      );
      expect(((await blockedEdit.json()) as { error: { data: { code: string } } }).error.data.code).toBe(
        ERROR_CODES.TOOL_DISABLED_BY_POLICY
      );
    } finally {
      harness.close();
    }
  });

  it("keeps loopback blocked by default and permits strictly http://127.0.0.1:* when ALLOW_LOOPBACK_DEV is true", () => {
    expect(validateEndpointUrl("http://127.0.0.1:8788").ok).toBe(false);
    expect(validateEndpointUrl("http://127.0.0.1:8788", { allowLoopbackDev: true }).ok).toBe(true);
    expect(validateEndpointUrl("http://192.168.1.5:8788", { allowLoopbackDev: true }).ok).toBe(false);
    expect(validateEndpointUrl("http://example.com:8788", { allowLoopbackDev: true }).ok).toBe(false);
  });
});
