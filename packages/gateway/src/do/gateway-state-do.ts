import { ERROR_CODES, JSON_RPC_ERROR_CODES, jsonRpcError, type McpTool } from "@allincode/shared";
import { handleAdminApiRequest } from "../admin/api.js";
import {
  adminHtmlResponse,
  adminJsonResponse,
  parseAdminRoute,
  type LoginRateLimitEntry
} from "../admin/auth.js";
import { renderAdminUi } from "../admin/ui.js";
import { encryptEnvelope } from "../crypto/vault.js";
import {
  buildMergedToolsIndex,
  builtinToolsSnapshot,
  handleMcpRequest,
  isMcpPath,
  type McpSessionRecord,
  type MergedToolsIndex
} from "../mcp/handler.js";
import { OutboundPollBroker } from "../proxy/poll-bridge.js";
import {
  CircuitBreakerRegistry,
  parseCachedCatalog,
  probeConnector,
  setActivePollBroker,
  type DecryptedHeadersCacheEntry
} from "../proxy/upstream.js";
import { jsonResponse, verifyTokenSecret } from "../security/auth.js";
import {
  buildWwwAuthenticateHeader,
  handleOAuthRequest,
  isOAuthRoute,
  isQueryTokenAllowed,
  verifyOAuthAccessToken,
  type OAuthAuthCodeRecord
} from "../security/oauth.js";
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
  private readonly oauthCodes = new Map<string, OAuthAuthCodeRecord>();
  private readonly circuitBreakers: CircuitBreakerRegistry;
  private readonly pollBroker = new OutboundPollBroker();
  private readonly jobOwners = new Map<string, string>();
  private readonly autoProbingConnectors = new Set<string>();
  private readonly autoProbeLastAttempt = new Map<string, number>();
  private readonly bootProbedConnectors = new Set<string>();
  private cachedTools: readonly McpTool[] | null = null;
  private mergedToolsCache: MergedToolsIndex | null = null;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    // DurableObjectStorage.sql conforms structurally to SqlStorageLike.
    this.store = new GatewayStore(ctx.storage.sql as unknown as SqlStorageLike);
    this.circuitBreakers = new CircuitBreakerRegistry({ nowFn: () => this.store.now() });
    setActivePollBroker(this.pollBroker);
  }

  public getCircuitBreakers(): CircuitBreakerRegistry {
    return this.circuitBreakers;
  }

  public recordJobOwner(jobId: string, connectorId: string): void {
    // Persist job_id -> connector_id in DO SQLite so ownership survives DO hibernation
    this.store.recordJobOwner(jobId, connectorId);
    // Keep in-memory mirror bounded as fast path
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

  private async ensureDefaultPollConnectors(channels: string[]): Promise<void> {
    if (this.store.getSetting("auto_seeded_poll_connectors_v2") === "1") {
      return;
    }
    const masterKey = this.env.MASTER_KEY?.trim();
    if (!masterKey) {
      return;
    }
    const canonicalDefaults = [
      { channel: "local-node", name: "Local Node (FS, Search, Jobs)", prefix: "local-node" },
      { channel: "local-cbm", name: "Local CBM (Code Graph)", prefix: "local-cbm" },
      { channel: "local-serena", name: "Local Serena (LSP)", prefix: "local-serena" }
    ];
    const matching = canonicalDefaults.filter((d) => channels.includes(d.channel));
    if (matching.length === 0) {
      return;
    }
    const existingConnectors = this.store.listConnectors();
    // If user already configured non-default custom tunnel_node connectors, respect their setup
    const canonicalIds = new Set(canonicalDefaults.map((d) => d.channel));
    const hasCustomTunnelNode = existingConnectors.some(
      (c) => c.type === "tunnel_node" && !canonicalIds.has(c.id)
    );
    if (hasCustomTunnelNode) {
      this.store.setSetting("auto_seeded_poll_connectors_v2", "1");
      return;
    }

    const existingIds = new Set(existingConnectors.map((c) => c.id));
    const existingPrefixes = new Set(existingConnectors.map((c) => c.prefix));
    const toCreate = matching.filter(
      (item) => !existingIds.has(item.channel) && !existingPrefixes.has(item.prefix)
    );

    if (toCreate.length > 0) {
      const keyVersion = this.store.getActiveKeyVersion();
      const emptyAuthEnvelope = await encryptEnvelope(
        JSON.stringify({ headers: {} }),
        masterKey,
        keyVersion
      );
      for (const item of toCreate) {
        this.store.createConnector({
          id: item.channel,
          name: item.name,
          prefix: item.prefix,
          type: "tunnel_node",
          endpoint_url: `poll://${item.channel}`,
          encrypted_auth_json: emptyAuthEnvelope,
          token_hint: "poll-bridge",
          key_version: keyVersion,
          enabled: true,
          read_only: false,
          read_only_overrides: {}
        });
      }
      this.invalidateToolsCache();
    }
    const finalIds = new Set(this.store.listConnectors().map((c) => c.id));
    if (canonicalDefaults.every((d) => finalIds.has(d.channel))) {
      this.store.setSetting("auto_seeded_poll_connectors_v2", "1");
    }
  }

  private triggerAutoProbeEmptyPollConnectors(channels: string[]): void {
    if (channels.length === 0) {
      return;
    }
    const channelSet = new Set(channels);
    const now = this.store.now();
    const allowLoopbackDev = this.env.ALLOW_LOOPBACK_DEV === "true";

    const candidates = this.store.listConnectors().filter((c) => {
      if (!c.enabled || c.type !== "tunnel_node") return false;
      if (!c.endpoint_url.startsWith("poll://")) return false;
      const ch = c.endpoint_url.slice("poll://".length).replace(/\/+$/, "");
      if (!channelSet.has(ch)) return false;
      const cached = parseCachedCatalog(c.cached_tools_json);
      if (cached.tools.length > 0 && this.bootProbedConnectors.has(c.id)) return false;
      if (this.autoProbingConnectors.has(c.id)) return false;
      const lastTry = this.autoProbeLastAttempt.get(c.id) ?? 0;
      return now - lastTry >= 10_000;
    });

    if (candidates.length === 0) {
      return;
    }

    for (const connector of candidates) {
      this.autoProbingConnectors.add(connector.id);
      this.autoProbeLastAttempt.set(connector.id, now);
    }

    const runProbes = (async () => {
      // Short settle window so pollers are parked before dispatch (bridge only advertises ready channels)
      await new Promise((r) => setTimeout(r, 500));
      setActivePollBroker(this.pollBroker);
      await Promise.all(
        candidates.map(async (connector) => {
          try {
            const probeRes = await probeConnector(connector, {}, allowLoopbackDev);
            if (probeRes.ok && probeRes.catalog && probeRes.catalog.tools.length > 0) {
              this.bootProbedConnectors.add(connector.id);
              this.store.updateConnector(connector.id, {
                cached_tools_json: JSON.stringify(probeRes.catalog),
                last_seen_at: this.store.now(),
                last_error: null
              });
              this.invalidateToolsCache();
            } else if (!probeRes.ok && probeRes.error_detail) {
              this.store.updateConnector(connector.id, {
                last_error: `${probeRes.error_category ?? "ERROR"}: ${probeRes.error_detail}`
              });
            }
          } catch {
            // Non-fatal; will retry on next poll window after cooldown
          } finally {
            this.autoProbingConnectors.delete(connector.id);
          }
        })
      );
    })();

    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(runProbes);
    }
  }

  public async fetch(request: Request): Promise<Response> {
    setActivePollBroker(this.pollBroker);
    const url = new URL(request.url);

    // 0. OAuth 2.1 Discovery, Authorization & Token endpoints (MCP 2025-11-25)
    if (isOAuthRoute(url.pathname)) {
      return handleOAuthRequest(request, this.env, this.store, this.oauthCodes, this.rateLimits);
    }

    // 0b. Outbound HTTPS-443 Long-Poll Node Bridge
    if (url.pathname === "/node-poll/next" && request.method.toUpperCase() === "POST") {
      let body: { channels?: string[]; wait_ms?: number } = {};
      try {
        body = (await request.json()) as { channels?: string[]; wait_ms?: number };
      } catch {
        body = {};
      }
      const channels = Array.isArray(body.channels)
        ? body.channels.filter((c): c is string => typeof c === "string")
        : [];
      const waitMs = body.wait_ms ?? 20_000;
      await this.ensureDefaultPollConnectors(channels);
      if (waitMs >= 5_000) {
        this.triggerAutoProbeEmptyPollConnectors(channels);
      }
      const job = await this.pollBroker.waitForNext(channels, waitMs, request.signal);
      if (!job) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(job, { status: 200 });
    }

    if (url.pathname === "/node-poll/reply" && request.method.toUpperCase() === "POST") {
      let body: { req_id?: string; status?: number; headers?: Record<string, string>; body?: string } = {};
      try {
        const rawBytes = new Uint8Array(await request.arrayBuffer());
        const isGzipMagic = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
        let text: string;
        if (isGzipMagic && typeof DecompressionStream !== "undefined") {
          const decompressed = new Response(rawBytes).body!.pipeThrough(new DecompressionStream("gzip"));
          text = await new Response(decompressed).text();
        } else {
          text = new TextDecoder().decode(rawBytes);
        }
        body = JSON.parse(text) as typeof body;
      } catch {
        return jsonResponse({ error: "Malformed JSON." }, { status: 400 });
      }
      if (!body.req_id || typeof body.status !== "number" || typeof body.body !== "string") {
        return jsonResponse({ error: "Missing req_id, status, or body." }, { status: 400 });
      }
      const ok = this.pollBroker.submitReply(body.req_id, body.status, body.headers ?? {}, body.body);
      return jsonResponse({ ok }, { status: ok ? 200 : 404 });
    }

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
      if (request.headers.get("X-AllInCode-Verify-Auth") === "1") {
        const oauthOk = await verifyOAuthAccessToken(
          request.headers.get("Authorization"),
          this.env,
          this.store
        );
        let queryOk = false;
        if (!oauthOk && isQueryTokenAllowed(this.store)) {
          const queryToken = url.searchParams.get("token");
          if (queryToken) {
            queryOk = await verifyTokenSecret(queryToken, this.env.MCP_CLIENT_TOKEN);
          }
        }
        if (!oauthOk && !queryOk) {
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
              headers: {
                "WWW-Authenticate": buildWwwAuthenticateHeader(url.origin)
              }
            }
          );
        }
      }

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
