import { parseAdminRoute } from "./admin/auth.js";
import { GatewayStateDO } from "./do/gateway-state-do.js";
import { isMcpPath } from "./mcp/handler.js";
import { jsonResponse, verifyBearerToken, withSecurityHeaders } from "./security/auth.js";
import { isOAuthRoute } from "./security/oauth.js";
import { GATEWAY_SERVICE_NAME, GLOBAL_DO_NAME, type Env } from "./types.js";

export { GatewayStateDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 1. Unauthenticated liveness probe
    if (url.pathname === "/health" && request.method.toUpperCase() === "GET") {
      return jsonResponse({ ok: true, service: GATEWAY_SERVICE_NAME }, { status: 200 });
    }

    // 2. OAuth 2.1 Discovery, Authorization & Token endpoints (MCP 2025-11-25)
    if (isOAuthRoute(url.pathname)) {
      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      return stub.fetch(request);
    }

    // 2b. Outbound HTTPS-443 Long-Poll Node Bridge (/node-poll/next, /node-poll/reply)
    if (url.pathname === "/node-poll/next" || url.pathname === "/node-poll/reply") {
      const authHeader = request.headers.get("Authorization");
      const dedicatedBridgeToken = env.NODE_BRIDGE_TOKEN?.trim();
      let ok = false;
      if (dedicatedBridgeToken) {
        ok = await verifyBearerToken(authHeader, dedicatedBridgeToken);
      } else {
        console.warn(
          "[allincode] DEPRECATION: NODE_BRIDGE_TOKEN is unset; /node-poll/* is falling back to MCP_CLIENT_TOKEN. Set NODE_BRIDGE_TOKEN to isolate bridge auth."
        );
        ok = await verifyBearerToken(authHeader, env.MCP_CLIENT_TOKEN);
      }
      if (!ok) {
        if (request.body && !request.bodyUsed) {
          await request.arrayBuffer().catch(() => {});
        }
        return jsonResponse({ error: "Unauthorized poll client." }, { status: 401 });
      }
      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      return stub.fetch(request);
    }

    // 3. Admin UI & API under /<ADMIN_SECRET_PATH>/ (auth handled inside DO)
    if (parseAdminRoute(url.pathname, env.ADMIN_SECRET_PATH)) {
      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      return stub.fetch(request);
    }

    // 4. Authenticated MCP Streamable HTTP endpoint (+ secret path alias when configured)
    if (isMcpPath(url.pathname, env.ADMIN_SECRET_PATH)) {
      const staticBearerOk = await verifyBearerToken(
        request.headers.get("Authorization"),
        env.MCP_CLIENT_TOKEN
      );

      const headers = new Headers(request.headers);
      headers.delete("X-AllInCode-Verify-Auth");
      if (!staticBearerOk) {
        // Delegate OAuth 2.1 access token & optional ?token= verification to DO
        headers.set("X-AllInCode-Verify-Auth", "1");
      }
      const forwarded = new Request(request, { headers });

      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      const doResponse = await stub.fetch(forwarded);
      return withSecurityHeaders(doResponse);
    }

    if (request.body && !request.bodyUsed) {
      await request.arrayBuffer().catch(() => {});
    }
    return jsonResponse({ error: "Not found" }, { status: 404 });
  }
} satisfies ExportedHandler<Env>;
