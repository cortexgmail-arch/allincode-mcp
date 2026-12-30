import type { McpTool } from "@allincode/shared";
import { handleAdminApiRequest } from "../admin/api.js";
import {
  adminHtmlResponse,
  adminJsonResponse,
  parseAdminRoute,
  type LoginRateLimitEntry
} from "../admin/auth.js";
import { renderAdminUi } from "../admin/ui.js";
import {
  buildMergedToolsIndex,
  builtinToolsSnapshot,
  handleMcpRequest,
  isMcpPath,
  type McpSessionRecord,
  type MergedToolsIndex
} from "../mcp/handler.js";
import {
  CircuitBreakerRegistry,
  type DecryptedHeadersCacheEntry
} from "../proxy/upstream.js";
import { jsonResponse } from "../security/auth.js";
import type { Env } from "../types.js";
import type { SqlStorageLike } from "./sql.js";
import { GatewayStore } from "./store.js";

/**
 * SQLite-backed Durable Object holding gateway state, connectors, tool policies,
 * scratchpad, idempotency cache, audit logs, and in-memory caches.
 */
export class GatewayStateDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly store: GatewayStore;
  private readonly sessions = new Map<string, McpSessionRecord>();
  private readonly headersCache = new Map<string, DecryptedHeadersCacheEntry>();
  private readonly rateLimits = new Map<string, LoginRateLimitEntry>();
  private readonly circuitBreakers: CircuitBreakerRegistry;
  private readonly jobOwners = new Map<string, string>();
  private cachedTools: readonly McpTool[] | null = null;
  private mergedToolsCache: MergedToolsIndex | null = null;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    // DurableObjectStorage.sql conforms structurally to SqlStorageLike.
    this.store = new GatewayStore(ctx.storage.sql as unknown as SqlStorageLike);
    this.circuitBreakers = new CircuitBreakerRegistry({ nowFn: () => this.store.now() });
  }

  public getCircuitBreakers(): CircuitBreakerRegistry {
    return this.circuitBreakers;
  }

  public recordJobOwner(jobId: string, connectorId: string): void {
    // Bounded LRU-like cap (500 entries) to protect DO memory
    if (this.jobOwners.size >= 500 && !this.jobOwners.has(jobId)) {
      const oldestKey = this.jobOwners.keys().next().value;
      if (oldestKey !== undefined) {
        this.jobOwners.delete(oldestKey);
      }
    }
    this.jobOwners.set(jobId, connectorId);
  }

  public getStore(): GatewayStore {
    return this.store;
  }

  public getCachedTools(): readonly McpTool[] {
    if (this.cachedTools === null) {
      this.cachedTools = [...builtinToolsSnapshot()];
    }
    return this.cachedTools;
  }

  public getMergedTools(): MergedToolsIndex {
    if (this.mergedToolsCache === null) {
      this.mergedToolsCache = buildMergedToolsIndex(this.store);
    }
    return this.mergedToolsCache;
  }

  public invalidateToolsCache(): void {
    this.cachedTools = null;
    this.mergedToolsCache = null;
  }

  public invalidateAllCaches(): void {
    this.invalidateToolsCache();
    this.headersCache.clear();
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Admin UI & REST API (strictly scoped under /<ADMIN_SECRET_PATH>/)
    const adminRoute = parseAdminRoute(url.pathname, this.env.ADMIN_SECRET_PATH);
    if (adminRoute) {
      if (adminRoute.kind === "ui") {
        if (request.method.toUpperCase() !== "GET") {
          return adminJsonResponse({ error: "Method not allowed." }, { status: 405 });
        }
        return adminHtmlResponse(renderAdminUi(adminRoute.basePath));
      }
      return handleAdminApiRequest(request, adminRoute.apiPath, {
        store: this.store,
        env: this.env,
        rateLimits: this.rateLimits,
        headersCache: this.headersCache,
        circuitBreakers: this.circuitBreakers,
        invalidateCaches: () => this.invalidateAllCaches()
      });
    }

    // 2. MCP Streamable HTTP endpoint
    if (isMcpPath(url.pathname, this.env.ADMIN_SECRET_PATH)) {
      const waitUntilFn =
        typeof this.ctx.waitUntil === "function"
          ? (p: Promise<unknown>) => this.ctx.waitUntil(p)
          : undefined;
      return handleMcpRequest(request, {
        store: this.store,
        sessions: this.sessions,
        getCachedTools: () => this.getCachedTools(),
        invalidateToolsCache: () => this.invalidateAllCaches(),
        env: this.env,
        getMergedTools: () => this.getMergedTools(),
        headersCache: this.headersCache,
        circuitBreakers: this.circuitBreakers,
        jobOwners: this.jobOwners,
        recordJobOwner: (jobId, connectorId) => this.recordJobOwner(jobId, connectorId),
        ...(waitUntilFn ? { waitUntil: waitUntilFn } : {})
      });
    }

    return jsonResponse({ error: "Not found" }, { status: 404 });
  }
}
