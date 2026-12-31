import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  ERROR_CODES,
  EncryptedAuthPayloadSchema,
  GatewayError,
  resolveSessionToolPolicies,
  type LockedOverrideNotice,
  type ManualOnlyOverrideNotice,
  type McpTool,
  type McpToolCallResult,
  type ResolvedSessionToolPolicies
} from "@allincode/shared";
import { decryptEnvelope, type VaultKeyring } from "../crypto/vault.js";
import type { GatewayStore, StoredConnector } from "../do/store.js";
import { validateEndpointUrl } from "../security/auth.js";
import { isPollEndpointUrl, type OutboundPollBroker } from "./poll-bridge.js";

let activePollBroker: OutboundPollBroker | null = null;

export function setActivePollBroker(broker: OutboundPollBroker | null): void {
  activePollBroker = broker;
}

export const TOOLS_LIST_TIMEOUT_MS = 45_000;
export const TOOLS_CALL_TIMEOUT_MS = 60_000;

export const RETRY_BASE_DELAYS_MS = [250, 750] as const;
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_OPEN_COOLDOWN_MS = 20_000;

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerSnapshot {
  circuit_state: CircuitState;
  consecutive_failures: number;
  last_rtt_ms: number | null;
}

interface InternalCircuitEntry {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number | null;
  lastRttMs: number | null;
  halfOpenInFlight: boolean;
}

/**
 * In-memory per-connector circuit breaker held inside `GatewayStateDO`.
 * Opens after 3 consecutive network/timeout failures for 20s to fast-fail with
 * `NODE_OFFLINE` in <5ms, then permits a single `HALF_OPEN` probe after cooldown.
 */
export class CircuitBreakerRegistry {
  private readonly entries = new Map<string, InternalCircuitEntry>();
  private readonly nowFn: () => number;
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(options?: {
    nowFn?: () => number;
    failureThreshold?: number;
    cooldownMs?: number;
  }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.threshold = options?.failureThreshold ?? CIRCUIT_FAILURE_THRESHOLD;
    this.cooldownMs = options?.cooldownMs ?? CIRCUIT_OPEN_COOLDOWN_MS;
  }

  private getOrCreate(connectorId: string): InternalCircuitEntry {
    let entry = this.entries.get(connectorId);
    if (!entry) {
      entry = {
        state: "CLOSED",
        consecutiveFailures: 0,
        openedAt: null,
        lastRttMs: null,
        halfOpenInFlight: false
      };
      this.entries.set(connectorId, entry);
    }
    return entry;
  }

  public canAttempt(connectorId: string): { allowed: boolean; state: CircuitState } {
    const entry = this.getOrCreate(connectorId);
    const now = this.nowFn();

    if (entry.state === "CLOSED") {
      return { allowed: true, state: "CLOSED" };
    }
    if (entry.state === "OPEN") {
      if (entry.openedAt !== null && now - entry.openedAt >= this.cooldownMs) {
        entry.state = "HALF_OPEN";
        entry.halfOpenInFlight = true;
        return { allowed: true, state: "HALF_OPEN" };
      }
      return { allowed: false, state: "OPEN" };
    }
    // HALF_OPEN: allow only a single probe in flight
    if (entry.halfOpenInFlight) {
      return { allowed: false, state: "HALF_OPEN" };
    }
    entry.halfOpenInFlight = true;
    return { allowed: true, state: "HALF_OPEN" };
  }

  public recordSuccess(connectorId: string, rttMs: number): void {
    const entry = this.getOrCreate(connectorId);
    entry.state = "CLOSED";
    entry.consecutiveFailures = 0;
    entry.openedAt = null;
    entry.lastRttMs = Math.max(0, Math.round(rttMs));
    entry.halfOpenInFlight = false;
  }

  public recordFailure(connectorId: string, rttMs?: number): void {
    const entry = this.getOrCreate(connectorId);
    const now = this.nowFn();
    entry.consecutiveFailures += 1;
    if (rttMs !== undefined) {
      entry.lastRttMs = Math.max(0, Math.round(rttMs));
    }
    if (entry.state === "HALF_OPEN" || entry.consecutiveFailures >= this.threshold) {
      entry.state = "OPEN";
      entry.openedAt = now;
    }
    entry.halfOpenInFlight = false;
  }

  public getSnapshot(connectorId: string): CircuitBreakerSnapshot {
    const entry = this.entries.get(connectorId);
    if (!entry) {
      return {
        circuit_state: "CLOSED",
        consecutive_failures: 0,
        last_rtt_ms: null
      };
    }
    const now = this.nowFn();
    let effectiveState = entry.state;
    if (
      entry.state === "OPEN" &&
      entry.openedAt !== null &&
      now - entry.openedAt >= this.cooldownMs
    ) {
      effectiveState = "HALF_OPEN";
    }
    return {
      circuit_state: effectiveState,
      consecutive_failures: entry.consecutiveFailures,
      last_rtt_ms: entry.lastRttMs
    };
  }

  public reset(connectorId: string): void {
    this.entries.delete(connectorId);
  }
}

export interface RetryPolicyOptions {
  retryable: boolean;
  sleepFn?: (ms: number) => Promise<void>;
  jitterFn?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeJitteredDelay(baseMs: number, jitterFn: () => number): number {
  const factor = 0.75 + jitterFn() * 0.5;
  return Math.max(0, Math.round(baseMs * factor));
}

export interface CachedConnectorCatalog {
  tools: McpTool[];
  routes: Record<string, string>;
}

export type ProbeErrorCategory =
  | "AUTH_FAILED"
  | "UNREACHABLE"
  | "TIMEOUT"
  | "INVALID_MCP_RESPONSE"
  | "SSRF_BLOCKED";

export interface ConnectorProbeResult {
  ok: boolean;
  status_label: "OK" | "WARNING" | "ERROR";
  latency_ms: number;
  tool_count: number;
  error_category?: ProbeErrorCategory;
  error_detail?: string;
  catalog?: CachedConnectorCatalog;
}

export interface DecryptedHeadersCacheEntry {
  headers: Record<string, string>;
  keyVersion: number;
  updatedAt: number;
}

/**
 * Resolves upstream MCP endpoints for a connector.
 * For `tunnel_node`, automatically expands base URLs to Phase 2 `mcp-proxy` paths
 * (`/node/mcp` and `/cbm/mcp`), or uses `endpoint_url` directly if it already ends with `/mcp`.
 */
export function resolveConnectorEndpoints(connector: Pick<StoredConnector, "type" | "endpoint_url">): string[] {
  const clean = connector.endpoint_url.trim().replace(/\/+$/, "");
  if (isPollEndpointUrl(clean)) {
    return [clean];
  }
  if (connector.type === "remote_http_mcp") {
    return [clean];
  }
  if (clean.endsWith("/mcp")) {
    return [clean];
  }
  return [`${clean}/node/mcp`, `${clean}/cbm/mcp`];
}

export function parseCachedCatalog(rawJson: string | null): CachedConnectorCatalog {
  if (!rawJson) {
    return { tools: [], routes: {} };
  }
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      return { tools: parsed as McpTool[], routes: {} };
    }
    if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { tools?: unknown }).tools)) {
      const obj = parsed as { tools: McpTool[]; routes?: Record<string, string> };
      return {
        tools: obj.tools,
        routes: obj.routes && typeof obj.routes === "object" ? obj.routes : {}
      };
    }
  } catch {
    // Ignore corrupt cached JSON; next probe refreshes it.
  }
  return { tools: [], routes: {} };
}

export async function decryptConnectorHeaders(
  connector: StoredConnector,
  keyring: VaultKeyring,
  cache: Map<string, DecryptedHeadersCacheEntry>
): Promise<Record<string, string>> {
  const cached = cache.get(connector.id);
  if (cached && cached.updatedAt === connector.updated_at && cached.keyVersion === connector.key_version) {
    return cached.headers;
  }

  let plaintext: string;
  try {
    const decrypted = await decryptEnvelope(connector.encrypted_auth_json, keyring);
    plaintext = decrypted.plaintext;
  } catch (err) {
    // Outbound poll:// bridge connectors authenticate via NODE_BRIDGE_TOKEN and store empty
    // headers ({}). Falling back to {} prevents HTTP 500 across all local tools if MASTER_KEY
    // is rotated (e.g. via deploy-cloudflare.ps1 -RotateSecrets) without PREVIOUS_MASTER_KEY.
    if (isPollEndpointUrl(connector.endpoint_url)) {
      const emptyHeaders: Record<string, string> = {};
      cache.set(connector.id, {
        headers: emptyHeaders,
        keyVersion: connector.key_version,
        updatedAt: connector.updated_at
      });
      return emptyHeaders;
    }
    throw err;
  }

  const parsed = EncryptedAuthPayloadSchema.safeParse(JSON.parse(plaintext));
  if (!parsed.success) {
    throw new Error("Decrypted connector auth payload does not match expected schema.");
  }

  const headers = parsed.data.headers;
  cache.set(connector.id, {
    headers,
    keyVersion: connector.key_version,
    updatedAt: connector.updated_at
  });
  return headers;
}

function parseRpcJsonFromBody(body: string, contentType: string): unknown {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    throw new Error("Empty upstream MCP response body.");
  }
  if (
    contentType.toLowerCase().includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const match = /^data:\s*(.*)$/.exec(line);
      if (match) {
        const chunk = match[1]!.trim();
        if (chunk.length > 0 && chunk !== "[DONE]") {
          dataLines.push(chunk);
        }
      }
    }
    const lastLine = dataLines[dataLines.length - 1];
    if (!lastLine) {
      throw new Error("SSE response contained no JSON-RPC data frames.");
    }
    return JSON.parse(lastLine);
  }
  return JSON.parse(trimmed);
}

interface UpstreamRpcFail {
  ok: false;
  category: ProbeErrorCategory;
  detail: string;
  transient: boolean;
  rttMs: number;
}

interface UpstreamRpcOk {
  ok: true;
  result: Record<string, unknown>;
  sessionId: string | null;
  rttMs: number;
}

export async function sendUpstreamMcpRpc(
  endpointUrl: string,
  authHeaders: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  sessionId?: string | null,
  retryOptions?: RetryPolicyOptions
): Promise<UpstreamRpcOk | UpstreamRpcFail> {
  const maxRetries = retryOptions?.retryable ? RETRY_BASE_DELAYS_MS.length : 0;
  const sleepFn = retryOptions?.sleepFn ?? defaultSleep;
  const jitterFn = retryOptions?.jitterFn ?? Math.random;

  let lastFailure: UpstreamRpcFail | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptResult = await sendUpstreamMcpRpcOnce(
      endpointUrl,
      authHeaders,
      method,
      params,
      timeoutMs,
      sessionId
    );
    if (attemptResult.ok) {
      return attemptResult;
    }
    lastFailure = attemptResult;

    if (!attemptResult.transient || attempt >= maxRetries) {
      return attemptResult;
    }

    const baseDelay = RETRY_BASE_DELAYS_MS[attempt] ?? RETRY_BASE_DELAYS_MS[RETRY_BASE_DELAYS_MS.length - 1]!;
    await sleepFn(computeJitteredDelay(baseDelay, jitterFn));
  }

  return lastFailure!;
}

async function sendUpstreamMcpRpcOnce(
  endpointUrl: string,
  authHeaders: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  sessionId?: string | null
): Promise<UpstreamRpcOk | UpstreamRpcFail> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers: Record<string, string> = {
    ...authHeaders,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const bodyStr = JSON.stringify({
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method,
    params
  });

  try {
    const response = isPollEndpointUrl(endpointUrl)
      ? await (activePollBroker
          ? activePollBroker.dispatch(endpointUrl, headers, bodyStr, timeoutMs)
          : Promise.reject(new Error("Outbound poll broker is not initialized.")))
      : await fetch(endpointUrl, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: controller.signal
        });
    const rttMs = Math.max(0, Date.now() - start);

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        category: "AUTH_FAILED",
        detail: `HTTP ${response.status}`,
        transient: false,
        rttMs
      };
    }

    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return {
        ok: false,
        category: "UNREACHABLE",
        detail: `Upstream returned transient HTTP ${response.status}.`,
        transient: true,
        rttMs
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        category: "INVALID_MCP_RESPONSE",
        detail: `Upstream returned HTTP ${response.status}.`,
        transient: false,
        rttMs
      };
    }

    const contentType = response.headers.get("Content-Type") ?? "";
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = parseRpcJsonFromBody(text, contentType);
    } catch {
      return {
        ok: false,
        category: "INVALID_MCP_RESPONSE",
        detail: "Upstream returned malformed JSON or SSE payload.",
        transient: false,
        rttMs
      };
    }

    if (typeof parsed !== "object" || parsed === null) {
      return {
        ok: false,
        category: "INVALID_MCP_RESPONSE",
        detail: "Upstream response was not a JSON-RPC object.",
        transient: false,
        rttMs
      };
    }

    const rpcObj = parsed as { result?: unknown; error?: { message?: unknown } };
    if (rpcObj.error !== undefined) {
      const msg =
        typeof rpcObj.error?.message === "string"
          ? rpcObj.error.message.slice(0, 200)
          : "Upstream returned JSON-RPC error.";
      return {
        ok: false,
        category: "INVALID_MCP_RESPONSE",
        detail: msg,
        transient: false,
        rttMs
      };
    }

    if (typeof rpcObj.result !== "object" || rpcObj.result === null) {
      return {
        ok: false,
        category: "INVALID_MCP_RESPONSE",
        detail: "Upstream JSON-RPC response missing 'result' object.",
        transient: false,
        rttMs
      };
    }

    return {
      ok: true,
      result: rpcObj.result as Record<string, unknown>,
      sessionId: response.headers.get("Mcp-Session-Id"),
      rttMs
    };
  } catch (err) {
    const rttMs = Math.max(0, Date.now() - start);
    if (err instanceof Error && err.name === "AbortError") {
      return {
        ok: false,
        category: "TIMEOUT",
        detail: `Request timed out after ${timeoutMs}ms.`,
        transient: true,
        rttMs
      };
    }
    return {
      ok: false,
      category: "UNREACHABLE",
      detail: err instanceof Error ? err.message.slice(0, 200) : "Upstream host unreachable.",
      transient: true,
      rttMs
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeSingleEndpoint(
  endpointUrl: string,
  authHeaders: Record<string, string>
): Promise<{ ok: true; tools: McpTool[] } | { ok: false; category: ProbeErrorCategory; detail: string }> {
  const isPoll = isPollEndpointUrl(endpointUrl);
  const probeTimeoutMs = isPoll ? 20_000 : TOOLS_LIST_TIMEOUT_MS;
  const probeRetry: RetryPolicyOptions = { retryable: isPoll };

  const initResp = await sendUpstreamMcpRpc(
    endpointUrl,
    authHeaders,
    "initialize",
    {
      protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "allincode-mcp", version: "1.1.0" }
    },
    probeTimeoutMs,
    null,
    probeRetry
  );
  if (!initResp.ok) {
    return initResp;
  }

  // Send best-effort notifications/initialized for strict Streamable HTTP servers (e.g., Serena 2.1+)
  if (!isPoll) {
    const notifHeaders: Record<string, string> = {
      ...authHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION
    };
    if (initResp.sessionId) {
      notifHeaders["Mcp-Session-Id"] = initResp.sessionId;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await fetch(endpointUrl, {
        method: "POST",
        headers: notifHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
        signal: controller.signal
      });
    } catch {
      // Non-fatal; proceed to tools/list
    } finally {
      clearTimeout(timer);
    }
  }

  const listResp = await sendUpstreamMcpRpc(
    endpointUrl,
    authHeaders,
    "tools/list",
    {},
    probeTimeoutMs,
    initResp.sessionId,
    probeRetry
  );
  if (!listResp.ok) {
    return listResp;
  }

  const toolsRaw = listResp.result.tools;
  if (!Array.isArray(toolsRaw)) {
    return {
      ok: false,
      category: "INVALID_MCP_RESPONSE",
      detail: "tools/list response missing 'tools' array."
    };
  }

  const tools: McpTool[] = [];
  for (const item of toolsRaw) {
    if (typeof item === "object" && item !== null && typeof (item as { name?: unknown }).name === "string") {
      const t = item as McpTool;
      tools.push({
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object" },
        ...(t.annotations !== undefined ? { annotations: t.annotations } : {})
      });
    }
  }
  return { ok: true, tools };
}

/**
 * Probes a connector live (`initialize` + `tools/list`) with SSRF enforcement
 * and zero secret leakage in diagnostics.
 */
export async function probeConnector(
  connector: StoredConnector,
  authHeaders: Record<string, string>,
  allowLoopbackDev: boolean
): Promise<ConnectorProbeResult> {
  const start = Date.now();
  const validation = validateEndpointUrl(connector.endpoint_url, { allowLoopbackDev });
  if (!validation.ok) {
    return {
      ok: false,
      status_label: "ERROR",
      latency_ms: Date.now() - start,
      tool_count: 0,
      error_category: "SSRF_BLOCKED",
      error_detail: validation.reason
    };
  }

  const endpoints = resolveConnectorEndpoints(connector);
  const results = await Promise.all(
    endpoints.map(async (url) => ({ url, res: await probeSingleEndpoint(url, authHeaders) }))
  );

  const tools: McpTool[] = [];
  const routes: Record<string, string> = {};
  const seenNames = new Set<string>();
  const errors: Array<{ url: string; category: ProbeErrorCategory; detail: string }> = [];

  for (const { url, res } of results) {
    if (res.ok) {
      for (const tool of res.tools) {
        if (!seenNames.has(tool.name)) {
          seenNames.add(tool.name);
          tools.push(tool);
          routes[tool.name] = url;
        }
      }
    } else {
      errors.push({ url, category: res.category, detail: res.detail });
    }
  }

  const latencyMs = Math.max(0, Date.now() - start);

  if (errors.length === results.length) {
    const first = errors[0]!;
    return {
      ok: false,
      status_label: "ERROR",
      latency_ms: latencyMs,
      tool_count: 0,
      error_category: first.category,
      error_detail:
        errors.length > 1
          ? errors.map((e) => `${e.url}: ${e.category} (${e.detail})`).join("; ")
          : first.detail
    };
  }

  if (errors.length > 0) {
    const first = errors[0]!;
    return {
      ok: true,
      status_label: "WARNING",
      latency_ms: latencyMs,
      tool_count: tools.length,
      error_category: first.category,
      error_detail: errors.map((e) => `${e.url}: ${e.category} (${e.detail})`).join("; "),
      catalog: { tools, routes }
    };
  }

  return {
    ok: true,
    status_label: "OK",
    latency_ms: latencyMs,
    tool_count: tools.length,
    catalog: { tools, routes }
  };
}

export function injectNodeIdIntoToolSchema(tool: McpTool): McpTool {
  const schema = structuredClone(tool.inputSchema ?? { type: "object" });
  const props =
    typeof schema.properties === "object" && schema.properties !== null
      ? (schema.properties as Record<string, unknown>)
      : {};
  if (!("node_id" in props)) {
    props.node_id = {
      type: "string",
      description: "Target tunnel node id or name (optional when one tunnel node is active)."
    };
  }
  schema.properties = props;
  return { ...tool, inputSchema: schema };
}

/**
 * Checks whether a local tool (or any tool routed to CBM or Serena endpoints)
 * is disabled by DO SQLite `local_tool_policies`.
 */
export function findDisablingLocalPolicy(
  store: GatewayStore,
  toolName: string,
  subEndpointUrl?: string
): string | null {
  const direct = store.getLocalToolPolicy(toolName);
  if (direct && !direct.enabled) {
    return direct.tool_key;
  }
  if (subEndpointUrl) {
    const clean = subEndpointUrl.trim().toLowerCase().replace(/\/+$/, "");
    if (clean.endsWith("/cbm/mcp") || clean === "poll://local-cbm") {
      const cbmPolicy = store.getLocalToolPolicy("cbm");
      if (cbmPolicy && !cbmPolicy.enabled) {
        return cbmPolicy.tool_key;
      }
    }
    if (clean.endsWith("/serena/mcp") || clean === "poll://local-serena") {
      const serenaPolicy = store.getLocalToolPolicy("serena");
      if (serenaPolicy && !serenaPolicy.enabled) {
        return serenaPolicy.tool_key;
      }
    }
  }
  return null;
}

export interface SessionInitPolicyEnforcement {
  sanitizedArgs: Record<string, unknown>;
  resolved: ResolvedSessionToolPolicies;
  lockedIgnored: LockedOverrideNotice[];
  manualOnlyIgnored: ManualOnlyOverrideNotice[];
}

/**
 * Strips any `enable` / `disable` requests forbidden by DO SQLite `local_tool_policies`
 * (`ai_locked === true` or `auto_ai_detect === false`) before forwarding `session_init`.
 */
export function enforceSessionInitPolicies(
  store: GatewayStore,
  rawArgs: Record<string, unknown>
): SessionInitPolicyEnforcement {
  const policies = store.listLocalToolPolicies();
  const reqEnable = Array.isArray(rawArgs.enable)
    ? rawArgs.enable.filter((v): v is string => typeof v === "string")
    : [];
  const reqDisable = Array.isArray(rawArgs.disable)
    ? rawArgs.disable.filter((v): v is string => typeof v === "string")
    : [];

  const resolved = resolveSessionToolPolicies(policies, {
    enable: reqEnable,
    disable: reqDisable
  });

  const policyMap = new Map(policies.map((p) => [p.tool_key, p]));
  const filterAllowed = (keys: string[]) =>
    keys.filter((key) => {
      const p = policyMap.get(key);
      if (!p) return true;
      return !p.ai_locked && p.auto_ai_detect;
    });

  const sanitizedArgs: Record<string, unknown> = { ...rawArgs };
  if (Array.isArray(rawArgs.enable)) {
    sanitizedArgs.enable = filterAllowed(reqEnable);
  }
  if (Array.isArray(rawArgs.disable)) {
    sanitizedArgs.disable = filterAllowed(reqDisable);
  }

  return {
    sanitizedArgs,
    resolved,
    lockedIgnored: resolved.locked_overrides_ignored,
    manualOnlyIgnored: resolved.manual_only_overrides_ignored
  };
}

/**
 * Merges authoritative DO SQLite `local_tool_policies` results into a `tunnel_node`
 * `session_init` response so downstream nodes can never weaken `ai_locked` guarantees.
 */
export function mergeSessionInitPolicyResult(
  result: McpToolCallResult,
  enforcement: SessionInitPolicyEnforcement
): McpToolCallResult {
  const baseText = result.content?.[0]?.text;
  let parsed: Record<string, unknown> | null = null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    parsed = { ...result.structuredContent };
  } else if (typeof baseText === "string") {
    try {
      const candidate = JSON.parse(baseText);
      if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  if (!parsed) {
    return result;
  }

  parsed.active = enforcement.resolved.active;
  parsed.disabled = enforcement.resolved.disabled;
  parsed.locked_overrides_ignored = enforcement.lockedIgnored;
  parsed.manual_only_overrides_ignored = enforcement.manualOnlyIgnored;

  return {
    ...result,
    content: [{ type: "text", text: JSON.stringify(parsed) }],
    structuredContent: parsed
  };
}

/**
 * Executes a single proxied `tools/call` against an upstream MCP endpoint.
 * - Enforces per-connector circuit breaker (`OPEN` fast-fails with `NODE_OFFLINE`).
 * - Retries transient `502`/`503`/`504`/network/timeout errors up to 2 times with
 *   jittered exponential backoff ONLY when `retryable` is true (read-only OR `request_id`).
 * - Throws `GatewayError(NODE_OFFLINE)` on unreachable/timeout for `tunnel_node`.
 */
export async function forwardUpstreamToolCall(options: {
  connector: StoredConnector;
  endpointUrl: string;
  authHeaders: Record<string, string>;
  toolName: string;
  toolArgs: Record<string, unknown>;
  rpcMeta?: Record<string, unknown>;
  allowLoopbackDev: boolean;
  circuitBreakers?: CircuitBreakerRegistry;
  retryable?: boolean;
  retrySleepFn?: (ms: number) => Promise<void>;
  retryJitterFn?: () => number;
}): Promise<McpToolCallResult> {
  const validation = validateEndpointUrl(options.connector.endpoint_url, {
    allowLoopbackDev: options.allowLoopbackDev
  });
  if (!validation.ok) {
    throw new GatewayError(ERROR_CODES.SSRF_BLOCKED, validation.reason);
  }

  const cb = options.circuitBreakers;
  if (cb) {
    const gate = cb.canAttempt(options.connector.id);
    if (!gate.allowed) {
      throw new GatewayError(
        ERROR_CODES.NODE_OFFLINE,
        `Circuit breaker for '${options.connector.name}' is ${gate.state}; failing fast.`
      );
    }
  }

  const rpcParams: Record<string, unknown> = {
    name: options.toolName,
    arguments: options.toolArgs
  };
  if (options.rpcMeta && Object.keys(options.rpcMeta).length > 0) {
    rpcParams._meta = options.rpcMeta;
  }

  const rpcRes = await sendUpstreamMcpRpc(
    options.endpointUrl,
    options.authHeaders,
    "tools/call",
    rpcParams,
    TOOLS_CALL_TIMEOUT_MS,
    null,
    {
      // Never blindly auto-retry heavy `verify_project` calls on timeout
      retryable: options.retryable === true && options.toolName !== "verify_project",
      ...(options.retrySleepFn ? { sleepFn: options.retrySleepFn } : {}),
      ...(options.retryJitterFn ? { jitterFn: options.retryJitterFn } : {})
    }
  );

  if (!rpcRes.ok) {
    if (cb && rpcRes.transient) {
      cb.recordFailure(options.connector.id, rpcRes.rttMs);
    }
    if (
      options.connector.type === "tunnel_node" &&
      (rpcRes.category === "UNREACHABLE" || rpcRes.category === "TIMEOUT")
    ) {
      throw new GatewayError(
        ERROR_CODES.NODE_OFFLINE,
        `Tunnel node '${options.connector.name}' is unreachable (${rpcRes.category}: ${rpcRes.detail}).`
      );
    }
    if (rpcRes.category === "AUTH_FAILED") {
      throw new GatewayError(
        ERROR_CODES.UNAUTHORIZED,
        `Upstream connector '${options.connector.name}' rejected credentials (${rpcRes.detail}).`
      );
    }
    throw new GatewayError(
      ERROR_CODES.NODE_OFFLINE,
      `Upstream connector '${options.connector.name}' failed (${rpcRes.category}: ${rpcRes.detail}).`
    );
  }

  if (cb) {
    cb.recordSuccess(options.connector.id, rpcRes.rttMs);
  }
  const rawResult = rpcRes.result as unknown as McpToolCallResult;
  if (Array.isArray(rawResult.content)) {
    const normalizedContent = rawResult.content.map((item) => {
      const rec = item as unknown as {
        type?: unknown;
        resource?: { uri?: unknown; mimeType?: unknown; text?: unknown };
      };
      if (rec && rec.type === "resource" && rec.resource && typeof rec.resource.text === "string") {
        // Many MCP clients only surface `type: "text"` blocks and silently drop embedded
        // `type: "resource"` blocks (e.g. GitHub MCP's `get_file_contents`). Convert text
        // resources into standard text blocks so file contents are never lost.
        return {
          type: "text" as const,
          text: rec.resource.text
        };
      }
      return item;
    });
    return {
      ...rawResult,
      content: normalizedContent
    };
  }
  return rawResult;
}
