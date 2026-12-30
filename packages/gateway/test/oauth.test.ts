import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { GatewayStateDO } from "../src/do/gateway-state-do.js";
import { createTestGatewayHarness, generateBase64Key } from "./helpers/sqlite-fake.js";

async function pkceS256(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let bin = "";
  for (let i = 0; i < digest.byteLength; i++) bin += String.fromCharCode(digest[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function extractCsrfFromHtml(html: string): string {
  const m = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  if (!m) throw new Error("Missing csrf_token hidden input in authorize HTML.");
  return m[1]!;
}

describe("OAuth 2.1 + Admin Controls (MCP 2025-11-25)", () => {
  it("supports discovery, Admin rotation, mandatory PKCE S256, CSRF, rate limiting, redirect_uri match, key rotation, and ?token= default OFF", async () => {
    const h = createTestGatewayHarness({
      ADMIN_SECRET_PATH: "oauth-test-secret",
      ADMIN_PASSWORD: "SuperSecretAdminPass!99"
    });
    const callWorker = (req: Request) => worker.fetch(req, h.env);
    const base = "https://gw.example.test";

    try {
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

      const verifier = "test-pkce-verifier-0123456789abcdef0123456789";
      const challenge = await pkceS256(verifier);
      const redirectUri = "https://client.example.test/oauth/callback";

      // 4a. GET /oauth/authorize rejects missing PKCE code_challenge
      const noPkce = await callWorker(
        new Request(
          `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=xyz123`
        )
      );
      expect(noPkce.status).toBe(400);

      // 4b. GET /oauth/authorize rejects non-S256 PKCE
      const plainPkce = await callWorker(
        new Request(
          `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=plain`
        )
      );
      expect(plainPkce.status).toBe(400);

      // 4c. Valid GET /oauth/authorize renders form + sets CSRF cookie
      const authGet = await callWorker(
        new Request(
          `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=xyz123&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
        )
      );
      expect(authGet.status).toBe(200);
      const authCookie = (authGet.headers.get("Set-Cookie") ?? "").split(";")[0]!;
      expect(authCookie.startsWith("aic_oauth_csrf=")).toBe(true);
      const authHtml = await authGet.text();
      expect(authHtml).toContain("Authorize AllInCode MCP");
      const formCsrf = extractCsrfFromHtml(authHtml);

      // 4d. POST without CSRF token returns 403
      const badCsrfForm = new FormData();
      badCsrfForm.set("client_id", clientId);
      badCsrfForm.set("redirect_uri", redirectUri);
      badCsrfForm.set("code_challenge", challenge);
      badCsrfForm.set("code_challenge_method", "S256");
      badCsrfForm.set("password", h.env.ADMIN_PASSWORD!);
      const badCsrfResp = await callWorker(
        new Request(`${base}/oauth/authorize`, { method: "POST", body: badCsrfForm })
      );
      expect(badCsrfResp.status).toBe(403);

      // 4e. Brute-force rate limit on POST /oauth/authorize (5 wrong -> 6th returns 429)
      for (let i = 0; i < 5; i++) {
        const wf = new FormData();
        wf.set("csrf_token", formCsrf);
        wf.set("client_id", clientId);
        wf.set("redirect_uri", redirectUri);
        wf.set("code_challenge", challenge);
        wf.set("code_challenge_method", "S256");
        wf.set("password", "wrong-password");
        const wr = await callWorker(
          new Request(`${base}/oauth/authorize`, {
            method: "POST",
            headers: { Cookie: authCookie, "CF-Connecting-IP": "198.51.100.7" },
            body: wf
          })
        );
        expect(wr.status).toBe(200);
      }
      const lockedForm = new FormData();
      lockedForm.set("csrf_token", formCsrf);
      lockedForm.set("client_id", clientId);
      lockedForm.set("redirect_uri", redirectUri);
      lockedForm.set("code_challenge", challenge);
      lockedForm.set("code_challenge_method", "S256");
      lockedForm.set("password", h.env.ADMIN_PASSWORD!);
      const lockedResp = await callWorker(
        new Request(`${base}/oauth/authorize`, {
          method: "POST",
          headers: { Cookie: authCookie, "CF-Connecting-IP": "198.51.100.7" },
          body: lockedForm
        })
      );
      expect(lockedResp.status).toBe(429);

      // 4f. Legitimate POST approves and redirects with code
      const form = new FormData();
      form.set("csrf_token", formCsrf);
      form.set("client_id", clientId);
      form.set("redirect_uri", redirectUri);
      form.set("state", "xyz123");
      form.set("code_challenge", challenge);
      form.set("code_challenge_method", "S256");
      form.set("scope", "mcp");
      form.set("password", h.env.ADMIN_PASSWORD!);

      const authPost = await callWorker(
        new Request(`${base}/oauth/authorize`, {
          method: "POST",
          headers: { Cookie: authCookie, "CF-Connecting-IP": "198.51.100.8" },
          body: form
        })
      );
      expect(authPost.status).toBe(302);
      const loc = new URL(authPost.headers.get("Location")!);
      expect(loc.searchParams.get("state")).toBe("xyz123");
      const code = loc.searchParams.get("code")!;
      expect(code.startsWith("aicc_")).toBe(true);

      // 5a. Token exchange missing redirect_uri MUST fail (and consumes single-use code)
      const missingRedirect = await callWorker(
        new Request(`${base}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: clientId,
            client_secret: clientSecret,
            code_verifier: verifier
          }).toString()
        })
      );
      expect(missingRedirect.status).toBe(400);

      // Re-issue a fresh code for full exchange
      const authPost2 = await callWorker(
        new Request(`${base}/oauth/authorize`, {
          method: "POST",
          headers: { Cookie: authCookie, "CF-Connecting-IP": "198.51.100.8" },
          body: form
        })
      );
      const code2 = new URL(authPost2.headers.get("Location")!).searchParams.get("code")!;

      const tokResp = await callWorker(
        new Request(`${base}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: code2,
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

      // 6b. MASTER_KEY rotation preserves active OAuth token via PREVIOUS_MASTER_KEY & re-encrypts OAUTH_CLIENT_SECRET_ENC_KEY
      const newMasterKey = generateBase64Key();
      const rotatedEnv = {
        ...h.env,
        MASTER_KEY: newMasterKey,
        PREVIOUS_MASTER_KEY: h.env.MASTER_KEY
      };
      const rotatedDo = new GatewayStateDO(
        { storage: { sql: h.sql } } as unknown as DurableObjectState,
        rotatedEnv
      );
      const mcpDuringRotation = await rotatedDo.fetch(
        new Request(`${base}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokJson.access_token}`,
            "Content-Type": "application/json",
            "X-AllInCode-Verify-Auth": "1"
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" })
        })
      );
      expect(mcpDuringRotation.status).toBe(200);

      const rLogin = await rotatedDo.fetch(
        new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: h.env.ADMIN_PASSWORD })
        })
      );
      const rCookie = (rLogin.headers.get("Set-Cookie") ?? "").split(";")[0]!;
      const rCsrf = ((await rLogin.json()) as { csrf_token: string }).csrf_token;
      const reenc = (await (
        await rotatedDo.fetch(
          new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/security/reencrypt`, {
            method: "POST",
            headers: { Cookie: rCookie, "X-CSRF-Token": rCsrf, "Content-Type": "application/json" },
            body: "{}"
          })
        )
      ).json()) as { ok: boolean; oauth_secret_reencrypted: boolean };
      expect(reenc.ok).toBe(true);
      expect(reenc.oauth_secret_reencrypted).toBe(true);

      // Reveal secret still works with newMasterKey ONLY (PREVIOUS_MASTER_KEY removed)
      const finalDo = new GatewayStateDO(
        { storage: { sql: h.sql } } as unknown as DurableObjectState,
        { ...h.env, MASTER_KEY: newMasterKey, PREVIOUS_MASTER_KEY: "" }
      );
      const fLogin = await finalDo.fetch(
        new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: h.env.ADMIN_PASSWORD })
        })
      );
      const fCookie = (fLogin.headers.get("Set-Cookie") ?? "").split(";")[0]!;
      const fCsrf = ((await fLogin.json()) as { csrf_token: string }).csrf_token;
      const revealResp = (await (
        await finalDo.fetch(
          new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/oauth/reveal-secret`, {
            method: "POST",
            headers: { Cookie: fCookie, "X-CSRF-Token": fCsrf, "Content-Type": "application/json" },
            body: "{}"
          })
        )
      ).json()) as { ok: boolean; client_secret: string };
      expect(revealResp.ok).toBe(true);
      expect(revealResp.client_secret).toBe(clientSecret);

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

      // 8. Query ?token= is OFF by default, works after explicit opt-in, and blocks when turned back off
      const qDefaultBlocked = await callWorker(
        new Request(`${base}/mcp?token=${encodeURIComponent(h.env.MCP_CLIENT_TOKEN)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })
        })
      );
      expect(qDefaultBlocked.status).toBe(401);

      const enableQ = await callWorker(
        new Request(`${base}/${h.env.ADMIN_SECRET_PATH}/api/settings`, {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ allow_query_token: true })
        })
      );
      expect(enableQ.status).toBe(200);

      const qOk = await callWorker(
        new Request(`${base}/mcp?token=${encodeURIComponent(h.env.MCP_CLIENT_TOKEN)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })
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
          body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" })
        })
      );
      expect(qBlocked.status).toBe(401);
    } finally {
      h.close();
    }
  });
});
