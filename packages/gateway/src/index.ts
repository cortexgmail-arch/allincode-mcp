import { ERROR_CODES, JSON_RPC_ERROR_CODES, jsonRpcError } from "@allincode/shared";
import { parseAdminRoute } from "./admin/auth.js";
import { GatewayStateDO } from "./do/gateway-state-do.js";
import { isMcpPath } from "./mcp/handler.js";
import { jsonResponse, verifyBearerToken, withSecurityHeaders } from "./security/auth.js";
import { GATEWAY_SERVICE_NAME, GLOBAL_DO_NAME, type Env } from "./types.js";

export { GatewayStateDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 1. Unauthenticated liveness probe
    if (url.pathname === "/health" && request.method.toUpperCase() === "GET") {
      return jsonResponse({ ok: true, service: GATEWAY_SERVICE_NAME }, { status: 200 });
    }

    // 2. Admin UI & API under /<ADMIN_SECRET_PATH>/ (auth handled inside DO)
    if (parseAdminRoute(url.pathname, env.ADMIN_SECRET_PATH)) {
      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      return stub.fetch(request);
    }

    // 3. Authenticated MCP Streamable HTTP endpoint (+ secret path alias when configured)
    if (isMcpPath(url.pathname, env.ADMIN_SECRET_PATH)) {
      const authorized = await verifyBearerToken(
        request.headers.get("Authorization"),
        env.MCP_CLIENT_TOKEN
      );
      if (!authorized) {
        if (request.body && !request.bodyUsed) {
          await request.arrayBuffer().catch(() => {});
        }
        return jsonResponse(
          jsonRpcError(
            null,
            JSON_RPC_ERROR_CODES.UNAUTHORIZED,
            `${ERROR_CODES.UNAUTHORIZED}: Missing or invalid bearer token.`,
            { code: ERROR_CODES.UNAUTHORIZED }
          ),
          {
            status: 401,
            headers: { "WWW-Authenticate": "Bearer" }
          }
        );
      }

      const stub = env.GATEWAY_STATE.get(env.GATEWAY_STATE.idFromName(GLOBAL_DO_NAME));
      const doResponse = await stub.fetch(request);
      return withSecurityHeaders(doResponse);
    }

    if (request.body && !request.bodyUsed) {
      await request.arrayBuffer().catch(() => {});
    }
    return jsonResponse({ error: "Not found" }, { status: 404 });
  }
} satisfies ExportedHandler<Env>;
