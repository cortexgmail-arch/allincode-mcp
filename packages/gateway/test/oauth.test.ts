import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { createTestGatewayHarness } from "./helpers/sqlite-fake.js";

async function pkceS256(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let bin = "";
  for (let i = 0; i < digest.byteLength; i++) bin += String.fromCharCode(digest[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("OAuth 2.1 + Admin Controls (MCP 2025-11-25)", () => {
  it("supports discovery, Admin rotation, PKCE authorize/token, /mcp auth, revoke-all, and ?token= toggle", async () => {
    const h = createTestGatewayHarness({
      ADMIN_SECRET_PATH: "oauth-test-secret",
      ADMIN_PASSWORD: "SuperSecretAdminPass!99"
    });
    const callWorker = (req: Request) => worker.fetch(req, h.env);
    const base = "https://gw.example.test";

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate resource_metadata
    const unauth = await callWorker(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      })
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource"`
    );

    // 2. Discovery metadata endpoints
    const pr = await callWorker(new Request(`${base}/.well-known/oauth-protected-resource`));
    expect(pr.status).toBe(200);
    const prJson = (await pr.json()) as { resource: string; authorization_servers: string[] };
    expect(prJson.resource).toBe(`${base}/mcp`);
    expect(prJson.authorization_servers).toEqual([base]);

    const asMeta = await callWorker(new Request(`${base}/.well-known/oauth-authorization-server`));
    expect(asMeta.status).toBe(200);
    const asJson = (await asMeta.json()) as { authorization_endpoint: string; token_endpoint: string };
    expect(asJson.authorization_endpoint).toBe(`${base}/oauth/authorize`);
    expect(asJson.token_endpoint).toBe(`${base}/oauth/token`);

    // 3. Login to Admin API & generate OAuth credentials
    const login = await callWorker(
      new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: h.env.ADMIN_PASSWORD })
      })
    );
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const { csrf_token: csrf } = (await login.json()) as { csrf_token: string };
    const adminHeaders = { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" };

    const rot = await callWorker(
      new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/oauth/rotate`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}"
      })
    );
    expect(rot.status).toBe(200);
    const rotJson = (await rot.json()) as {
      ok: boolean;
      oauth: { client_id: string; client_secret: string; token_epoch: number };
    };
    expect(rotJson.ok).toBe(true);
    const { client_id: clientId, client_secret: clientSecret } = rotJson.oauth;
    expect(clientId.startsWith("aic_")).toBe(true);
    expect(clientSecret.startsWith("aics_")).toBe(true);

    // 4. GET /oauth/authorize renders form, POST /oauth/authorize approves with ADMIN_PASSWORD
    const verifier = "test-pkce-verifier-0123456789abcdef0123456789";
    const challenge = await pkceS256(verifier);
    const redirectUri = "https://client.example.test/oauth/callback";

    const authGet = await callWorker(
      new Request(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=xyz123&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
      )
    );
    expect(authGet.status).toBe(200);
    expect(await authGet.text()).toContain("Authorize AllInCode MCP");

    const form = new FormData();
    form.set("client_id", clientId);
    form.set("redirect_uri", redirectUri);
    form.set("state", "xyz123");
    form.set("code_challenge", challenge);
    form.set("code_challenge_method", "S256");
    form.set("scope", "mcp");
    form.set("password", h.env.ADMIN_PASSWORD!);

    const authPost = await callWorker(
      new Request(`${base}/oauth/authorize`, { method: "POST", body: form })
    );
    expect(authPost.status).toBe(302);
    const loc = new URL(authPost.headers.get("Location")!);
    expect(loc.searchParams.get("state")).toBe("xyz123");
    const code = loc.searchParams.get("code")!;
    expect(code.startsWith("aicc_")).toBe(true);

    // 5. Exchange code for access_token & refresh_token
    const tokResp = await callWorker(
      new Request(`${base}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: verifier
        }).toString()
      })
    );
    expect(tokResp.status).toBe(200);
    const tokJson = (await tokResp.json()) as { access_token: string; refresh_token: string };
    expect(tokJson.access_token.startsWith("aic_at.")).toBe(true);
    expect(tokJson.refresh_token.startsWith("aic_rt.")).toBe(true);

    // 6. Call /mcp using the issued OAuth access_token
    const mcpOk = await callWorker(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokJson.access_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
      })
    );
    expect(mcpOk.status).toBe(200);

    // 7. Revoke all OAuth tokens from Admin -> old access_token immediately returns 401
    const rev = await callWorker(
      new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/oauth/revoke-all`, {
        method: "POST",
        headers: adminHeaders,
        body: "{}"
      })
    );
    expect(rev.status).toBe(200);

    const mcpRevoked = await callWorker(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokJson.access_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })
      })
    );
    expect(mcpRevoked.status).toBe(401);

    // 8. Query ?token= works when enabled, and returns 401 when disabled in /admin settings
    const qOk = await callWorker(
      new Request(`${base}/mcp?token=${encodeURIComponent(h.env.MCP_CLIENT_TOKEN)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })
      })
    );
    expect(qOk.status).toBe(200);

    const disableQ = await callWorker(
      new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/settings`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ allow_query_token: false })
      })
    );
    expect(disableQ.status).toBe(200);

    const qBlocked = await callWorker(
      new Request(`${base}/mcp?token=${encodeURIComponent(h.env.MCP_CLIENT_TOKEN)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })
      })
    );
    expect(qBlocked.status).toBe(401);
  });
});
