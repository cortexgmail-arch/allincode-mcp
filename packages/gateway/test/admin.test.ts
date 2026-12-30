import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptEnvelope, encryptEnvelope } from "../src/crypto/vault.js";
import worker from "../src/index.js";
import { createTestGatewayHarness, generateBase64Key } from "./helpers/sqlite-fake.js";

const SECRET_PATH = "ctrl-s3cr3t-9f2a";
const ADMIN_PASS = "CorrectHorseBatteryStaple!42";

function adminReq(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    cookie?: string;
    csrf?: string;
    origin?: string;
    extraHeaders?: Record<string, string>;
  }
): Request {
  const base = options?.origin ?? "https://gateway.example.test";
  const headers: Record<string, string> = { ...(options?.extraHeaders ?? {}) };
  if (options?.cookie) headers.Cookie = options.cookie;
  if (options?.csrf) headers["X-CSRF-Token"] = options.csrf;
  if (options?.body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`${base}/${SECRET_PATH}${path}`, {
    method: options?.method ?? "GET",
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  });
}

describe("Admin auth, REST API & 3-tab UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves zero-CDN 3-tab /admin HTML with strict security headers and hides bare /admin", async () => {
    const harness = createTestGatewayHarness({
      ADMIN_SECRET_PATH: SECRET_PATH,
      ADMIN_PASSWORD: ADMIN_PASS
    });
    try {
      const bare = await worker.fetch(new Request("https://gateway.example.test/admin"), harness.env);
      expect(bare.status).toBe(404);

      const uiResp = await worker.fetch(adminReq("/admin"), harness.env);
      expect(uiResp.status).toBe(200);
      expect(uiResp.headers.get("Content-Type")).toContain("text/html");
      expect(uiResp.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      expect(uiResp.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(uiResp.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(uiResp.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(uiResp.headers.get("Cache-Control")).toBe("no-store");

      const html = await uiResp.text();
      expect(html).toContain("MCP Servers");
      expect(html).toContain("Local Tools");
      expect(html).toContain("Settings");
      expect(html).toContain("Lock from AI");
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    } finally {
      harness.close();
    }
  });

  it("enforces password login cookie flags, brute-force rate limit (6th -> 429), CSRF, and CF Access mode", async () => {
    const harness = createTestGatewayHarness({
      ADMIN_SECRET_PATH: SECRET_PATH,
      ADMIN_PASSWORD: ADMIN_PASS
    });
    try {
      // 5 failed attempts -> 401; 6th attempt -> 429
      for (let i = 0; i < 5; i++) {
        const fail = await worker.fetch(
          adminReq("/api/login", {
            method: "POST",
            body: { password: "wrong" },
            extraHeaders: { "CF-Connecting-IP": "203.0.113.10" }
          }),
          harness.env
        );
        expect(fail.status).toBe(401);
      }
      const locked = await worker.fetch(
        adminReq("/api/login", {
          method: "POST",
          body: { password: ADMIN_PASS },
          extraHeaders: { "CF-Connecting-IP": "203.0.113.10" }
        }),
        harness.env
      );
      expect(locked.status).toBe(429);
      expect(locked.headers.get("Retry-After")).toBeTruthy();

      // Valid login from another IP issues HttpOnly; Secure; SameSite=Strict cookie
      const okLogin = await worker.fetch(
        adminReq("/api/login", {
          method: "POST",
          body: { password: ADMIN_PASS },
          extraHeaders: { "CF-Connecting-IP": "203.0.113.11" }
        }),
        harness.env
      );
      expect(okLogin.status).toBe(200);
      const setCookie = okLogin.headers.get("Set-Cookie")!;
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie.split(";")[0]!;
      const { csrf_token } = (await okLogin.json()) as { csrf_token: string };

      // Missing CSRF on mutation -> 403
      const noCsrf = await worker.fetch(
        adminReq("/api/settings", {
          method: "PATCH",
          cookie: cookiePair,
          body: { kill_switch: true }
        }),
        harness.env
      );
      expect(noCsrf.status).toBe(403);

      // Valid CSRF succeeds
      const withCsrf = await worker.fetch(
        adminReq("/api/settings", {
          method: "PATCH",
          cookie: cookiePair,
          csrf: csrf_token,
          body: { kill_switch: true }
        }),
        harness.env
      );
      expect(withCsrf.status).toBe(200);

      // Dev loopback omits Secure flag only on http://127.0.0.1
      const devLogin = await worker.fetch(
        adminReq("/api/login", {
          method: "POST",
          origin: "http://127.0.0.1:8788",
          body: { password: ADMIN_PASS },
          extraHeaders: { "CF-Connecting-IP": "127.0.0.1" }
        }),
        harness.env
      );
      expect(devLogin.headers.get("Set-Cookie")).not.toContain("; Secure");

      // Cloudflare Access mode works when enabled
      const cfHarness = createTestGatewayHarness({
        ADMIN_SECRET_PATH: SECRET_PATH,
        CF_ACCESS_ENABLED: "true"
      });
      try {
        const sess = await worker.fetch(
          adminReq("/api/session", {
            extraHeaders: { "Cf-Access-Authenticated-User-Email": "admin@example.com" }
          }),
          cfHarness.env
        );
        const sessJson = (await sess.json()) as { authenticated: boolean; auth_mode: string };
        expect(sessJson.authenticated).toBe(true);
        expect(sessJson.auth_mode).toBe("cf-access");
      } finally {
        cfHarness.close();
      }
    } finally {
      harness.close();
    }
  });

  it("supports connector CRUD, /test diagnostics, token rotation, local policy toggles, key rotation, and secret-free backup", async () => {
    const oldKey = generateBase64Key();
    const newKey = generateBase64Key();
    const rawSecret = "ghp_very_secret_9876";

    const harness = createTestGatewayHarness({
      ADMIN_SECRET_PATH: SECRET_PATH,
      ADMIN_PASSWORD: ADMIN_PASS,
      MASTER_KEY: oldKey
    });

    const login = async (env = harness.env) => {
      const resp = await worker.fetch(
        adminReq("/api/login", { method: "POST", body: { password: ADMIN_PASS } }),
        env
      );
      const cookie = resp.headers.get("Set-Cookie")!.split(";")[0]!;
      const { csrf_token } = (await resp.json()) as { csrf_token: string };
      return { cookie, csrf: csrf_token };
    };

    try {
      const auth = await login();

      // SSRF blocked when ALLOW_LOOPBACK_DEV is unset
      const ssrfResp = await worker.fetch(
        adminReq("/api/connectors", {
          method: "POST",
          ...auth,
          body: {
            name: "local-blocked",
            type: "tunnel_node",
            endpoint_url: "http://127.0.0.1:8788",
            auth: { headers: {} }
          }
        }),
        harness.env
      );
      expect(ssrfResp.status).toBe(400);
      expect(((await ssrfResp.json()) as { code: string }).code).toBe("SSRF_BLOCKED");

      // Create remote connector
      const createResp = await worker.fetch(
        adminReq("/api/connectors", {
          method: "POST",
          ...auth,
          body: {
            name: "github",
            prefix: "gh_",
            type: "remote_http_mcp",
            endpoint_url: "https://api.github.com/mcp",
            bearer_token: rawSecret,
            enabled: true,
            read_only: false
          }
        }),
        harness.env
      );
      expect(createResp.status).toBe(201);
      const createdText = await createResp.text();
      expect(createdText).not.toContain(rawSecret);
      expect(createdText).not.toContain("encrypted_auth_json");
      const created = JSON.parse(createdText) as { connector: { id: string; token_hint: string } };
      expect(created.connector.token_hint).toBe("••••9876");

      // Probe 1: OK
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { id: string; method: string };
        const result =
          body.method === "initialize"
            ? { protocolVersion: "2025-11-25", capabilities: {} }
            : { tools: [{ name: "list_repos", inputSchema: { type: "object" } }] };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      });

      const okTest = (await (
        await worker.fetch(
          adminReq(`/api/connectors/${created.connector.id}/test`, { method: "POST", ...auth }),
          harness.env
        )
      ).json()) as { ok: boolean; status_label: string; tool_count: number; latency_ms: number };
      expect(okTest.ok).toBe(true);
      expect(okTest.status_label).toBe("OK");
      expect(okTest.tool_count).toBe(1);

      // Probe 2: 401 AUTH_FAILED (never leaks secret)
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Unauthorized", { status: 401 }));
      const failAuthResp = await worker.fetch(
        adminReq(`/api/connectors/${created.connector.id}/test`, { method: "POST", ...auth }),
        harness.env
      );
      const failAuthText = await failAuthResp.text();
      expect(failAuthText).not.toContain(rawSecret);
      expect(JSON.parse(failAuthText).error_category).toBe("AUTH_FAILED");

      // Probe 3: UNREACHABLE
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"));
      const failNet = (await (
        await worker.fetch(
          adminReq(`/api/connectors/${created.connector.id}/test`, { method: "POST", ...auth }),
          harness.env
        )
      ).json()) as { ok: boolean; error_category: string };
      expect(failNet.ok).toBe(false);
      expect(failNet.error_category).toBe("UNREACHABLE");

      // Rotate token
      const rotResp = await worker.fetch(
        adminReq(`/api/connectors/${created.connector.id}/rotate-token`, {
          method: "POST",
          ...auth,
          body: { bearer_token: "ghp_rotated_token_4321" }
        }),
        harness.env
      );
      expect(rotResp.status).toBe(200);
      expect(((await rotResp.json()) as { connector: { token_hint: string } }).connector.token_hint).toBe(
        "••••4321"
      );

      // Toggle local_tool_policies
      const polResp = await worker.fetch(
        adminReq("/api/local-policies/cbm", {
          method: "PATCH",
          ...auth,
          body: { enabled: true, auto_ai_detect: true, ai_locked: true }
        }),
        harness.env
      );
      expect(polResp.status).toBe(200);
      expect(((await polResp.json()) as { policy: { ai_locked: boolean } }).policy.ai_locked).toBe(
        true
      );

      // Export metadata backup (must NEVER contain encrypted_auth_json or raw secrets)
      const exportText = await (
        await worker.fetch(adminReq("/api/backup/export", { ...auth }), harness.env)
      ).text();
      expect(exportText).not.toContain("encrypted_auth_json");
      expect(exportText).not.toContain("ghp_rotated_token_4321");
      expect(exportText).toContain("••••4321");
      const exported = JSON.parse(exportText) as {
        connectors: Array<{ name: string }>;
        local_tool_policies: Array<{ tool_key: string }>;
      };
      expect(exported.connectors).toHaveLength(1);
      expect(exported.local_tool_policies).toHaveLength(9);

      // Import metadata backup
      const importResp = await worker.fetch(
        adminReq("/api/backup/import", {
          method: "POST",
          ...auth,
          body: {
            settings: { default_runtime: "native", max_cpu: 8, ram_safety_margin_pct: 12 },
            local_tool_policies: [
              { tool_key: "playwright", enabled: true, auto_ai_detect: true, ai_locked: false }
            ],
            connectors: [{ name: "github", read_only: true }]
          }
        }),
        harness.env
      );
      expect(importResp.status).toBe(200);
      expect(harness.doInstance.getStore().getDefaultRuntime()).toBe("native");
      expect(harness.doInstance.getStore().getConnector(created.connector.id)!.read_only).toBe(true);

      // Zero-downtime MASTER_KEY rotation (v1 -> v2) via POST /api/security/reencrypt
      // Simulate worker redeploy restarting DO isolate with new MASTER_KEY and PREVIOUS_MASTER_KEY = oldKey
      const rotatedEnv = { ...harness.env, MASTER_KEY: newKey, PREVIOUS_MASTER_KEY: oldKey };
      const rowBefore = harness.doInstance.getStore().getConnector(created.connector.id)!;
      const v1Envelope = await encryptEnvelope(
        JSON.stringify({ headers: { Authorization: "Bearer ghp_rotated_token_4321" } }),
        oldKey,
        1
      );
      harness.doInstance.getStore().updateConnector(rowBefore.id, {
        encrypted_auth_json: v1Envelope,
        key_version: 1
      });
      harness.doInstance.getStore().updateSettings({ active_key_version: 1 });

      const restartedDo = new (harness.doInstance.constructor as typeof harness.doInstance.constructor)(
        { storage: { sql: harness.sql } } as unknown as DurableObjectState,
        rotatedEnv
      );
      const restartedCookieResp = await restartedDo.fetch(
        adminReq("/api/login", { method: "POST", body: { password: ADMIN_PASS } })
      );
      const rCookie = restartedCookieResp.headers.get("Set-Cookie")!.split(";")[0]!;
      const rCsrf = ((await restartedCookieResp.json()) as { csrf_token: string }).csrf_token;

      const rotAllResp = await restartedDo.fetch(
        adminReq("/api/security/reencrypt", {
          method: "POST",
          cookie: rCookie,
          csrf: rCsrf,
          body: {}
        })
      );
      expect(rotAllResp.status).toBe(200);
      const rotAll = (await rotAllResp.json()) as {
        ok: boolean;
        rotated_count: number;
        active_key_version: number;
      };
      expect(rotAll.ok).toBe(true);
      expect(rotAll.rotated_count).toBe(1);
      expect(rotAll.active_key_version).toBe(2);

      // Confirm v2 envelope decrypts strictly with newKey alone (no PREVIOUS_MASTER_KEY)
      const rowAfter = restartedDo.getStore().getConnector(rowBefore.id)!;
      expect(rowAfter.key_version).toBe(2);
      const dec = await decryptEnvelope(rowAfter.encrypted_auth_json, {
        masterKey: newKey,
        activeKeyVersion: 2
      });
      expect(dec.plaintext).toContain("ghp_rotated_token_4321");

      // Delete connector
      const delResp = await restartedDo.fetch(
        adminReq(`/api/connectors/${created.connector.id}`, {
          method: "DELETE",
          cookie: rCookie,
          csrf: rCsrf
        })
      );
      expect(delResp.status).toBe(200);
      expect(restartedDo.getStore().countConnectors()).toBe(0);
    } finally {
      harness.close();
    }
  });
});
