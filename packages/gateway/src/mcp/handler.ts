import {
  ERROR_CODES,
  GatewayError,
  JSON_RPC_ERROR_CODES,
  JsonRpcMessageSchema,
  SCRATCHPAD_GUIDANCE,
  isJsonRpcRequest,
  jsonRpcError,
  jsonRpcSuccess,
  negotiateProtocolVersion,
  type JsonRpcId,
  type McpTool,
  type McpToolAnnotations
} from "@allincode/shared";
import { utf8ToBytes, type VaultKeyring } from "../crypto/vault.js";
import type { GatewayStore, StoredConnector } from "../do/store.js";
import { drainOfflineQueue } from "../proxy/queue.js";
import {
  decryptConnectorHeaders,
  enforceSessionInitPolicies,
  findDisablingLocalPolicy,
  forwardUpstreamToolCall,
  injectNodeIdIntoToolSchema,
  mergeSessionInitPolicyResult,
  parseCachedCatalog,
  resolveConnectorEndpoints,
  type CircuitBreakerRegistry,
  type DecryptedHeadersCacheEntry
} from "../proxy/upstream.js";
import { SECURITY_HEADERS, isToolAllowedInReadOnly, jsonResponse } from "../security/auth.js";
import {
  BUILTIN_CONNECTOR_ID,
  BUILTIN_TOOLS,
  MUTATING_BUILTIN_TOOLS,
  executeBuiltinTool
} from "../tools/scratchpad.js";
import { GATEWAY_SERVICE_NAME, GATEWAY_VERSION, type Env } from "../types.js";

export interface McpSessionRecord {
  id: string;
  protocolVersion: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface RemoteToolTarget {
  connector: StoredConnector;
  rawName: string;
  annotations?: McpToolAnnotations;
}

export interface TunnelToolTarget {
  connector: StoredConnector;
  endpointUrl: string;
  annotations?: McpToolAnnotations;
}

export interface MergedToolsIndex {
  tools: McpTool[];
  remoteTools: Map<string, RemoteToolTarget>;
  enabledRemoteConnectors: StoredConnector[];
  disabledRemoteConnectors: StoredConnector[];
  tunnelToolRoutes: Map<string, TunnelToolTarget[]>;
  disabledTunnelToolNames: Set<string>;
  enabledTunnelNodeCount: number;
}

export interface McpRuntimeState {
  store: GatewayStore;
  sessions: Map<string, McpSessionRecord>;
  getCachedTools: () => readonly McpTool[];
  invalidateToolsCache?: () => void;
  env?: Env;
  waitUntil?: (promise: Promise<unknown>) => void;
  getMergedTools?: () => MergedToolsIndex;
  headersCache?: Map<string, DecryptedHeadersCacheEntry>;
  circuitBreakers?: CircuitBreakerRegistry;
  jobOwners?: Map<string, string>;
  recordJobOwner?: (jobId: string, connectorId: string) => void;
  retrySleepFn?: (ms: number) => Promise<void>;
  retryJitterFn?: () => number;
}

/**
 * Normalizes `ADMIN_SECRET_PATH` and checks whether a URL pathname matches `/mcp`
 * or `/<ADMIN_SECRET_PATH>/mcp`.
 */
export function isMcpPath(pathname: string, adminSecretPath?: string): boolean {
  if (pathname === "/mcp") {
    return true;
  }
  const secret = (adminSecretPath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (secret.length === 0 || secret.includes("..") || secret.includes("//")) {
    return false;
  }
  return pathname === `/${secret}/mcp`;
}

/**
 * Builds the merged, filtered `tools/list` index across built-in Tier-1 tools,
 * enabled `remote_http_mcp` connectors (prefixed), and enabled `tunnel_node`
 * connectors (canonical unprefixed names, injecting optional `node_id` when multiple nodes exist).
 */
export function buildMergedToolsIndex(store: GatewayStore): MergedToolsIndex {
  const connectors = store.listConnectors();
  const tools: McpTool[] = [...BUILTIN_TOOLS];
  const seenNames = new Set<string>(BUILTIN_TOOLS.map((t) => t.name));

  const remoteTools = new Map<string, RemoteToolTarget>();
  const enabledRemoteConnectors: StoredConnector[] = [];
  const disabledRemoteConnectors: StoredConnector[] = [];
  const enabledTunnelConnectors: StoredConnector[] = [];
  const disabledTunnelToolNames = new Set<string>();

  for (const connector of connectors) {
    if (connector.type === "remote_http_mcp") {
      if (connector.enabled) {
        enabledRemoteConnectors.push(connector);
      } else {
        disabledRemoteConnectors.push(connector);
      }
    } else if (connector.enabled) {
      enabledTunnelConnectors.push(connector);
    } else {
      const cat = parseCachedCatalog(connector.cached_tools_json);
      for (const tool of cat.tools) {
        disabledTunnelToolNames.add(tool.name);
      }
    }
  }

  // Sort longest prefix first for deterministic prefix matching
  enabledRemoteConnectors.sort((a, b) => b.prefix.length - a.prefix.length);
  disabledRemoteConnectors.sort((a, b) => b.prefix.length - a.prefix.length);

  // Remote cloud connectors (prefixed)
  for (const connector of enabledRemoteConnectors) {
    const catalog = parseCachedCatalog(connector.cached_tools_json);
    for (const tool of catalog.tools) {
      const prefixedName = `${connector.prefix}${tool.name}`;
      remoteTools.set(prefixedName, {
        connector,
        rawName: tool.name,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
      });
      if (!seenNames.has(prefixedName)) {
        seenNames.add(prefixedName);
        tools.push({
          ...tool,
          name: prefixedName
        });
      }
    }
  }

  // Tunnel nodes (canonical unprefixed names; inject optional `node_id` when multiple nodes exist)
  const injectNodeId = enabledTunnelConnectors.length > 1;
  const tunnelToolRoutes = new Map<string, TunnelToolTarget[]>();

  for (const connector of enabledTunnelConnectors) {
    const catalog = parseCachedCatalog(connector.cached_tools_json);
    const defaultEndpoint = resolveConnectorEndpoints(connector)[0]!;
    for (const tool of catalog.tools) {
      const subEndpoint = catalog.routes[tool.name] ?? defaultEndpoint;
      if (findDisablingLocalPolicy(store, tool.name, subEndpoint)) {
        disabledTunnelToolNames.add(tool.name);
        continue;
      }

      const targets = tunnelToolRoutes.get(tool.name) ?? [];
      targets.push({
        connector,
        endpointUrl: subEndpoint,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
      });
      tunnelToolRoutes.set(tool.name, targets);

      if (!seenNames.has(tool.name)) {
        seenNames.add(tool.name);
        tools.push(injectNodeId ? injectNodeIdIntoToolSchema(tool) : tool);
      }
    }
  }

  return {
    tools,
    remoteTools,
    enabledRemoteConnectors,
    disabledRemoteConnectors,
    tunnelToolRoutes,
    disabledTunnelToolNames,
    enabledTunnelNodeCount: enabledTunnelConnectors.length
  };
}

function emptyResponse(status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(SECURITY_HEADERS);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(null, { status, headers });
}

function extractRequestIdFromArgs(args: unknown): string | null {
  if (typeof args !== "object" || args === null) {
    return null;
  }
  const candidate = (args as Record<string, unknown>).request_id;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

function recordAudit(
  state: McpRuntimeState,
  entry: Parameters<GatewayStore["appendAuditLog"]>[0]
): void {
  if (state.waitUntil) {
    state.waitUntil(
      Promise.resolve().then(() => {
        state.store.appendAuditLog(entry);
      })
    );
  } else {
    state.store.appendAuditLog(entry);
  }
}

function findMatchingConnectorByPrefix(
  connectors: StoredConnector[],
  toolName: string
): StoredConnector | null {
  for (const connector of connectors) {
    if (connector.prefix.length > 0 && toolName.startsWith(connector.prefix)) {
      return connector;
    }
  }
  return null;
}

function extractJobIdFromToolResult(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const r = result as {
    structuredContent?: { job_id?: unknown };
    content?: Array<{ text?: unknown }>;
  };
  if (typeof r.structuredContent?.job_id === "string" && r.structuredContent.job_id.length > 0) {
    return r.structuredContent.job_id;
  }
  const text = r.content?.[0]?.text;
  if (typeof text === "string") {
    try {
      const parsed = JSON.parse(text) as { job_id?: unknown };
      if (typeof parsed.job_id === "string" && parsed.job_id.length > 0) {
        return parsed.job_id;
      }
    } catch {
      return null;
    }
  }
  return null;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;

function pruneSessions(sessions: Map<string, McpSessionRecord>, now: number): void {
  for (const [id, rec] of sessions.entries()) {
    if (now - rec.lastSeenAt > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

function isCallRetryable(
  annotations: McpToolAnnotations | undefined,
  requestId: string | null,
  toolName?: string
): boolean {
  if (toolName === "verify_project") {
    return false;
  }
  return annotations?.readOnlyHint === true || (requestId !== null && requestId.trim().length > 0);
}

function buildKeyring(store: GatewayStore, env: Env): VaultKeyring {
  return {
    masterKey: env.MASTER_KEY,
    activeKeyVersion: store.getActiveKeyVersion(),
    ...(env.PREVIOUS_MASTER_KEY ? { previousMasterKey: env.PREVIOUS_MASTER_KEY } : {})
  };
}

async function drainRequestBody(request: Request): Promise<void> {
  if (request.body && !request.bodyUsed) {
    await request.arrayBuffer().catch(() => {});
  }
}

/**
 * Handles an already-authenticated MCP Streamable HTTP request (`POST` / `DELETE`)
 * inside `GatewayStateDO`.
 */
export async function handleMcpRequest(
  request: Request,
  state: McpRuntimeState
): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === "DELETE") {
    await drainRequestBody(request);
    const sessionId = request.headers.get("Mcp-Session-Id")?.trim();
    if (sessionId) {
      state.sessions.delete(sessionId);
    }
    return emptyResponse(204);
  }

  if (method !== "POST") {
    await drainRequestBody(request);
    return jsonResponse(
      jsonRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, `Method '${method}' is not allowed.`),
      { status: 405, headers: { Allow: "POST, DELETE" } }
    );
  }

  const startedAt = state.store.now();
  const rawBody = await request.text();
  const bytesIn = utf8ToBytes(rawBody).byteLength;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      jsonRpcError(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, "Malformed JSON request body."),
      { status: 400 }
    );
  }

  const envelope = JsonRpcMessageSchema.safeParse(parsedJson);
  if (!envelope.success) {
    return jsonResponse(
      jsonRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, "Invalid JSON-RPC 2.0 message."),
      { status: 400 }
    );
  }

  const msg = envelope.data;

  // Notifications (including `notifications/initialized`) have no `id` and return 202 Accepted.
  if (!isJsonRpcRequest(msg)) {
    const sessionId = request.headers.get("Mcp-Session-Id")?.trim();
    if (sessionId) {
      const existing = state.sessions.get(sessionId);
      if (existing) {
        existing.lastSeenAt = state.store.now();
      }
    }
    return emptyResponse(202);
  }

  const rpcId: JsonRpcId = msg.id;
  const incomingSessionId = request.headers.get("Mcp-Session-Id")?.trim();
  if (incomingSessionId) {
    const session = state.sessions.get(incomingSessionId);
    if (session) {
      session.lastSeenAt = state.store.now();
    }
  }

  const mergedIndex = state.getMergedTools ? state.getMergedTools() : null;
  const visibleTools = mergedIndex ? mergedIndex.tools : state.getCachedTools();

  switch (msg.method) {
    case "initialize": {
      const protocolVersion = negotiateProtocolVersion(msg.params?.protocolVersion);
      const sessionId =
        incomingSessionId && state.sessions.has(incomingSessionId)
          ? incomingSessionId
          : crypto.randomUUID();
      const now = state.store.now();
      pruneSessions(state.sessions, now);
      state.sessions.set(sessionId, {
        id: sessionId,
        protocolVersion,
        createdAt: now,
        lastSeenAt: now
      });

      const payload = jsonRpcSuccess(rpcId, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: GATEWAY_SERVICE_NAME,
          version: GATEWAY_VERSION
        },
        instructions: [
          "AllInCode MCP Gateway coordinates four complementary tool layers:",
          `1. Cloud Scratchpad (scratch_write/append/read/list/search/delete): ${SCRATCHPAD_GUIDANCE}`,
          "2. Local Node (preferred for general file I/O, search, and commands: fs_tree, fs_read, fs_edit_safe, search_code, job_run/logs/stop/list, verify_project): uses 1-based line numbers and POSIX '/' paths. On Windows, job_run auto-prefers pwsh (PowerShell 7) when available and falls back to Windows PowerShell 5.1; for multi-step commands prefer the ordered `commands` array (with fail-fast `stop_on_error`, default true) instead of shell chaining; on POSIX it uses bash. job_logs strips ANSI codes by default and supports `wait_seconds` long-polling. session_init automatically falls back from docker to native when Docker is unavailable. Note: git_push is disabled and ai_locked by default until explicitly enabled by the user in /admin -> Local Tools.",
          "3. Local CBM (Code Graph, cbm_*): whole-repository structural indexing, call/trace graphs, impact analysis, and architecture queries. If cbm_list_projects returns 0 projects, call cbm_index_repository first.",
          "4. Local Serena (LSP, serena_*): semantic symbol lookup, references, diagnostics, and symbol-level refactoring. Note: Serena uses 0-based line indices (and native OS path separators on Windows)."
        ].join(" ")
      });

      return jsonResponse(payload, {
        status: 200,
        headers: {
          "Mcp-Session-Id": sessionId
        }
      });
    }

    case "ping": {
      return jsonResponse(jsonRpcSuccess(rpcId, {}), { status: 200 });
    }

    case "tools/list": {
      return jsonResponse(jsonRpcSuccess(rpcId, { tools: visibleTools }), { status: 200 });
    }

    case "tools/call": {
      const toolName = msg.params?.name;
      const toolArgs =
        msg.params?.arguments !== undefined &&
        typeof msg.params.arguments === "object" &&
        msg.params.arguments !== null
          ? (msg.params.arguments as Record<string, unknown>)
          : {};

      if (typeof toolName !== "string" || toolName.length === 0) {
        const errPayload = jsonRpcError(
          rpcId,
          JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          "tools/call requires a non-empty string 'name' parameter.",
          { code: ERROR_CODES.INVALID_PARAMS }
        );
        const bodyText = JSON.stringify(errPayload);
        recordAudit(state, {
          connector: BUILTIN_CONNECTOR_ID,
          tool: null,
          request_id: extractRequestIdFromArgs(toolArgs),
          duration_ms: state.store.now() - startedAt,
          status: ERROR_CODES.INVALID_PARAMS,
          bytes_in: bytesIn,
          bytes_out: utf8ToBytes(bodyText).byteLength
        });
        return jsonResponse(errPayload, { status: 200 });
      }

      const requestIdFromArgs = extractRequestIdFromArgs(toolArgs);
      const isBuiltin = BUILTIN_TOOLS.some((t) => t.name === toolName);

      // ---- 1. Built-in Tier-1 tools ----
      if (isBuiltin || !mergedIndex || !state.env) {
        if (MUTATING_BUILTIN_TOOLS.has(toolName) && state.store.isKillSwitchActive()) {
          const errPayload = jsonRpcError(
            rpcId,
            JSON_RPC_ERROR_CODES.KILL_SWITCH_ACTIVE,
            `${ERROR_CODES.KILL_SWITCH_ACTIVE}: Mutating tool '${toolName}' is blocked while the global kill switch is active.`,
            { code: ERROR_CODES.KILL_SWITCH_ACTIVE }
          );
          const bodyText = JSON.stringify(errPayload);
          recordAudit(state, {
            connector: BUILTIN_CONNECTOR_ID,
            tool: toolName,
            request_id: requestIdFromArgs,
            duration_ms: state.store.now() - startedAt,
            status: ERROR_CODES.KILL_SWITCH_ACTIVE,
            bytes_in: bytesIn,
            bytes_out: utf8ToBytes(bodyText).byteLength
          });
          return jsonResponse(errPayload, { status: 200 });
        }

        if (toolName === "queue_drain") {
          try {
            if (!state.env) {
              throw new GatewayError(
                ERROR_CODES.INVALID_PARAMS,
                "queue_drain requires gateway runtime env."
              );
            }
            const connectorId =
              typeof toolArgs.connector_id === "string" && toolArgs.connector_id.trim().length > 0
                ? toolArgs.connector_id.trim()
                : undefined;
            const summary = await drainOfflineQueue({
              store: state.store,
              env: state.env,
              headersCache: state.headersCache ?? new Map<string, DecryptedHeadersCacheEntry>(),
              ...(state.circuitBreakers ? { circuitBreakers: state.circuitBreakers } : {}),
              ...(connectorId ? { connectorId } : {})
            });
            const toolResult = {
              content: [{ type: "text" as const, text: JSON.stringify(summary) }],
              structuredContent: summary as unknown as Record<string, unknown>
            };
            const responsePayload = jsonRpcSuccess(rpcId, toolResult);
            recordAudit(state, {
              connector: BUILTIN_CONNECTOR_ID,
              tool: toolName,
              request_id: requestIdFromArgs,
              duration_ms: state.store.now() - startedAt,
              status: "ok",
              bytes_in: bytesIn,
              bytes_out: utf8ToBytes(JSON.stringify(responsePayload)).byteLength
            });
            return jsonResponse(responsePayload, { status: 200 });
          } catch (err) {
            return handleToolCallError(err, state, rpcId, BUILTIN_CONNECTOR_ID, null, toolName, requestIdFromArgs, startedAt, bytesIn);
          }
        }

        try {
          const outcome = await executeBuiltinTool(
            state.store,
            toolName,
            msg.params?.arguments,
            visibleTools.length
          );
          const responsePayload = jsonRpcSuccess(rpcId, outcome.result);
          const bodyText = JSON.stringify(responsePayload);
          recordAudit(state, {
            connector: BUILTIN_CONNECTOR_ID,
            tool: toolName,
            request_id: outcome.requestId,
            duration_ms: state.store.now() - startedAt,
            status: outcome.status,
            bytes_in: bytesIn,
            bytes_out: utf8ToBytes(bodyText).byteLength
          });
          return jsonResponse(responsePayload, { status: 200 });
        } catch (err) {
          return handleToolCallError(err, state, rpcId, BUILTIN_CONNECTOR_ID, null, toolName, requestIdFromArgs, startedAt, bytesIn);
        }
      }

      const allowLoopbackDev = state.env.ALLOW_LOOPBACK_DEV === "true";
      const keyring = buildKeyring(state.store, state.env);
      const headersCache = state.headersCache ?? new Map<string, DecryptedHeadersCacheEntry>();

      // ---- 2. Proxied remote_http_mcp tools ----
      const remoteTarget = mergedIndex.remoteTools.get(toolName);
      const enabledPrefixConnector =
        remoteTarget?.connector ??
        findMatchingConnectorByPrefix(mergedIndex.enabledRemoteConnectors, toolName);

      if (enabledPrefixConnector) {
        const rawToolName =
          remoteTarget?.rawName ?? toolName.slice(enabledPrefixConnector.prefix.length);
        const annotations = remoteTarget?.annotations;

        try {
          // Global Kill Switch blocks all mutating/unknown remote tools
          if (
            state.store.isKillSwitchActive() &&
            !isToolAllowedInReadOnly(rawToolName, annotations, enabledPrefixConnector.read_only_overrides)
          ) {
            throw new GatewayError(
              ERROR_CODES.KILL_SWITCH_ACTIVE,
              `Mutating tool '${toolName}' is blocked while the global kill switch is active.`
            );
          }

          // Per-connector read_only=1 Default-Deny gate
          if (
            enabledPrefixConnector.read_only &&
            !isToolAllowedInReadOnly(rawToolName, annotations, enabledPrefixConnector.read_only_overrides)
          ) {
            throw new GatewayError(
              ERROR_CODES.READ_ONLY_BLOCKED,
              `Tool '${toolName}' is blocked because connector '${enabledPrefixConnector.name}' is in Read-Only mode.`
            );
          }

          const authHeaders = await decryptConnectorHeaders(
            enabledPrefixConnector,
            keyring,
            headersCache
          );
          const result = await forwardUpstreamToolCall({
            connector: enabledPrefixConnector,
            endpointUrl: enabledPrefixConnector.endpoint_url,
            authHeaders,
            toolName: rawToolName,
            toolArgs,
            allowLoopbackDev,
            retryable: isCallRetryable(annotations, requestIdFromArgs),
            ...(state.circuitBreakers ? { circuitBreakers: state.circuitBreakers } : {}),
            ...(state.retrySleepFn ? { retrySleepFn: state.retrySleepFn } : {}),
            ...(state.retryJitterFn ? { retryJitterFn: state.retryJitterFn } : {})
          });

          const responsePayload = jsonRpcSuccess(rpcId, result);
          const bodyText = JSON.stringify(responsePayload);
          recordAudit(state, {
            connector: enabledPrefixConnector.name,
            tool: toolName,
            request_id: requestIdFromArgs,
            duration_ms: state.store.now() - startedAt,
            status: "ok",
            bytes_in: bytesIn,
            bytes_out: utf8ToBytes(bodyText).byteLength
          });
          return jsonResponse(responsePayload, { status: 200 });
        } catch (err) {
          return handleToolCallError(
            err,
            state,
            rpcId,
            enabledPrefixConnector.name,
            null,
            toolName,
            requestIdFromArgs,
            startedAt,
            bytesIn
          );
        }
      }

      // Check disabled remote connectors (omitted from tools/list AND blocked on tools/call)
      const disabledPrefixConnector = findMatchingConnectorByPrefix(
        mergedIndex.disabledRemoteConnectors,
        toolName
      );
      if (disabledPrefixConnector) {
        const err = new GatewayError(
          ERROR_CODES.TOOL_DISABLED_BY_POLICY,
          `Connector '${disabledPrefixConnector.name}' is disabled.`
        );
        return handleToolCallError(
          err,
          state,
          rpcId,
          disabledPrefixConnector.name,
          null,
          toolName,
          requestIdFromArgs,
          startedAt,
          bytesIn
        );
      }

      // ---- 3. Proxied tunnel_node tools (canonical unprefixed names) ----
      const tunnelTargets = mergedIndex.tunnelToolRoutes.get(toolName);
      if (tunnelTargets && tunnelTargets.length > 0) {
        const requestedNodeId =
          typeof toolArgs.node_id === "string" && toolArgs.node_id.trim().length > 0
            ? toolArgs.node_id.trim()
            : null;

        let chosen = tunnelTargets[0]!;
        if (requestedNodeId) {
          const matched = tunnelTargets.find(
            (t) =>
              t.connector.id === requestedNodeId ||
              t.connector.name === requestedNodeId ||
              (t.connector.prefix.length > 0 && t.connector.prefix === requestedNodeId)
          );
          if (!matched) {
            const err = new GatewayError(
              ERROR_CODES.NODE_OFFLINE,
              `Tunnel node '${requestedNodeId}' is offline or does not expose '${toolName}'.`
            );
            return handleToolCallError(
              err,
              state,
              rpcId,
              requestedNodeId,
              requestedNodeId,
              toolName,
              requestIdFromArgs,
              startedAt,
              bytesIn
            );
          }
          chosen = matched;
        } else if (
          (toolName === "job_logs" || toolName === "job_stop") &&
          typeof toolArgs.job_id === "string"
        ) {
          // Auto-route job_logs/job_stop to the exact tunnel_node that owns job_id
          // (check fast in-memory cache first, then durable DO SQLite `job_owners`)
          const ownerConnectorId =
            state.jobOwners?.get(toolArgs.job_id) ?? state.store.getJobOwner(toolArgs.job_id);
          if (ownerConnectorId) {
            const ownerMatch = tunnelTargets.find((t) => t.connector.id === ownerConnectorId);
            if (ownerMatch) {
              chosen = ownerMatch;
            }
          }
        }

        try {
          // Enforce local_tool_policies disable switch
          const disabledPolicy = findDisablingLocalPolicy(
            state.store,
            toolName,
            chosen.endpointUrl
          );
          if (disabledPolicy) {
            throw new GatewayError(
              ERROR_CODES.TOOL_DISABLED_BY_POLICY,
              `Tool '${toolName}' is disabled by local tool policy '${disabledPolicy}'.`
            );
          }

          // Global Kill Switch blocks all mutating/unknown local tools
          if (
            state.store.isKillSwitchActive() &&
            !isToolAllowedInReadOnly(toolName, chosen.annotations, chosen.connector.read_only_overrides)
          ) {
            throw new GatewayError(
              ERROR_CODES.KILL_SWITCH_ACTIVE,
              `Mutating tool '${toolName}' is blocked while the global kill switch is active.`
            );
          }

          // Per-connector read_only=1 Default-Deny gate
          if (
            chosen.connector.read_only &&
            !isToolAllowedInReadOnly(toolName, chosen.annotations, chosen.connector.read_only_overrides)
          ) {
            throw new GatewayError(
              ERROR_CODES.READ_ONLY_BLOCKED,
              `Tool '${toolName}' is blocked because node '${chosen.connector.name}' is in Read-Only mode.`
            );
          }

          // Gateway-level secret boundary: enforce *.local.json protection uniformly across ALL
          // tunnel connectors (including local-serena read_file, search_for_pattern, execute_shell_command, etc.)
          const protectedArgKeys = [
            "path",
            "relative_path",
            "file_path",
            "file_mask",
            "glob",
            "paths_include_glob",
            "command",
            "commands"
          ];
          for (const key of protectedArgKeys) {
            const rawVal = toolArgs[key];
            const valuesToCheck =
              typeof rawVal === "string"
                ? [rawVal]
                : Array.isArray(rawVal)
                  ? rawVal.filter((v): v is string => typeof v === "string")
                  : [];
            for (const item of valuesToCheck) {
              const normalizedVal = item.replace(/\\/g, "/").toLowerCase();
              if (
                normalizedVal.includes(".local.json") ||
                /(?:^|\/)(?:tray|mcp-proxy)\.local\.json\b/.test(normalizedVal)
              ) {
                throw new GatewayError(
                  ERROR_CODES.ACCESS_DENIED,
                  `Tool '${toolName}' argument '${key}' references protected *.local.json secret config and is blocked by gateway security policy.`
                );
              }
            }
          }

          let forwardArgs: Record<string, unknown> = { ...toolArgs };
          let sessionEnforcement = null;
          if (toolName === "session_init") {
            sessionEnforcement = enforceSessionInitPolicies(state.store, forwardArgs);
            forwardArgs = sessionEnforcement.sanitizedArgs;
          } else if ("node_id" in forwardArgs) {
            delete forwardArgs.node_id;
          }

          const rpcMeta =
            toolName === "git_push" || toolName === "session_init"
              ? { allincode_policies: state.store.listLocalToolPolicies() }
              : undefined;

          const authHeaders = await decryptConnectorHeaders(
            chosen.connector,
            keyring,
            headersCache
          );
          let result;
          try {
            result = await forwardUpstreamToolCall({
              connector: chosen.connector,
              endpointUrl: chosen.endpointUrl,
              authHeaders,
              toolName,
              toolArgs: forwardArgs,
              ...(rpcMeta ? { rpcMeta } : {}),
              allowLoopbackDev,
              retryable: isCallRetryable(chosen.annotations, requestIdFromArgs, toolName),
              ...(state.circuitBreakers ? { circuitBreakers: state.circuitBreakers } : {}),
              ...(state.retrySleepFn ? { retrySleepFn: state.retrySleepFn } : {}),
              ...(state.retryJitterFn ? { retryJitterFn: state.retryJitterFn } : {})
            });
          } catch (err) {
            // ONLY explicitly deferred async `job_run` calls with `queue_if_offline: true`
            // buffer in DO SQLite offline_queue. Sync interactive tools always fail fast.
            if (
              err instanceof GatewayError &&
              err.code === ERROR_CODES.NODE_OFFLINE &&
              toolName === "job_run" &&
              toolArgs.queue_if_offline === true
            ) {
              const ttlHours =
                typeof toolArgs.ttl_hours === "number" &&
                Number.isFinite(toolArgs.ttl_hours) &&
                toolArgs.ttl_hours > 0
                  ? Math.min(toolArgs.ttl_hours, 24 * 30)
                  : 24;
              const queuedItem = state.store.enqueueOfflineTask({
                connector_id: chosen.connector.id,
                tool_name: toolName,
                args_json: JSON.stringify(forwardArgs),
                request_id: requestIdFromArgs,
                ttl_ms: Math.round(ttlHours * 3_600_000)
              });
              const queuedPayload = {
                queued: true,
                queue_id: queuedItem.id,
                status: queuedItem.status,
                connector_id: chosen.connector.id,
                expires_at: queuedItem.expires_at
              };
              const responsePayload = jsonRpcSuccess(rpcId, {
                content: [{ type: "text", text: JSON.stringify(queuedPayload) }],
                structuredContent: queuedPayload
              });
              recordAudit(state, {
                node_id: chosen.connector.name,
                connector: chosen.connector.name,
                tool: toolName,
                request_id: requestIdFromArgs,
                duration_ms: state.store.now() - startedAt,
                status: "queued_offline",
                bytes_in: bytesIn,
                bytes_out: utf8ToBytes(JSON.stringify(responsePayload)).byteLength
              });
              return jsonResponse(responsePayload, { status: 200 });
            }
            throw err;
          }

          if (sessionEnforcement) {
            result = mergeSessionInitPolicyResult(result, sessionEnforcement);
          }

          if (toolName === "job_run") {
            const returnedJobId = extractJobIdFromToolResult(result);
            if (returnedJobId) {
              if (state.recordJobOwner) {
                state.recordJobOwner(returnedJobId, chosen.connector.id);
              } else {
                state.store.recordJobOwner(returnedJobId, chosen.connector.id);
                state.jobOwners?.set(returnedJobId, chosen.connector.id);
              }
            }
          }

          const responsePayload = jsonRpcSuccess(rpcId, result);
          const bodyText = JSON.stringify(responsePayload);
          recordAudit(state, {
            node_id: chosen.connector.name,
            connector: chosen.connector.name,
            tool: toolName,
            request_id: requestIdFromArgs,
            duration_ms: state.store.now() - startedAt,
            status: "ok",
            bytes_in: bytesIn,
            bytes_out: utf8ToBytes(bodyText).byteLength
          });
          return jsonResponse(responsePayload, { status: 200 });
        } catch (err) {
          return handleToolCallError(
            err,
            state,
            rpcId,
            chosen.connector.name,
            chosen.connector.name,
            toolName,
            requestIdFromArgs,
            startedAt,
            bytesIn
          );
        }
      }

      // Disabled tunnel node tool check
      if (mergedIndex.disabledTunnelToolNames.has(toolName)) {
        const err = new GatewayError(
          ERROR_CODES.TOOL_DISABLED_BY_POLICY,
          `Tool '${toolName}' is disabled by connector or local tool policy.`
        );
        return handleToolCallError(
          err,
          state,
          rpcId,
          null,
          null,
          toolName,
          requestIdFromArgs,
          startedAt,
          bytesIn
        );
      }

      const unknownErr = new GatewayError(ERROR_CODES.INVALID_PARAMS, `Unknown tool '${toolName}'.`);
      return handleToolCallError(
        unknownErr,
        state,
        rpcId,
        BUILTIN_CONNECTOR_ID,
        null,
        toolName,
        requestIdFromArgs,
        startedAt,
        bytesIn
      );
    }

    default: {
      return jsonResponse(
        jsonRpcError(rpcId, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Unknown method '${msg.method}'.`),
        { status: 200 }
      );
    }
  }
}

function handleToolCallError(
  err: unknown,
  state: McpRuntimeState,
  rpcId: JsonRpcId,
  connector: string | null,
  nodeId: string | null,
  toolName: string,
  requestId: string | null,
  startedAt: number,
  bytesIn: number
): Response {
  if (err instanceof GatewayError) {
    const errPayload = jsonRpcError(rpcId, err.rpcCode, `${err.code}: ${err.message}`, {
      code: err.code
    });
    const bodyText = JSON.stringify(errPayload);
    recordAudit(state, {
      node_id: nodeId,
      connector,
      tool: toolName,
      request_id: requestId,
      duration_ms: state.store.now() - startedAt,
      status: err.code,
      bytes_in: bytesIn,
      bytes_out: utf8ToBytes(bodyText).byteLength
    });
    return jsonResponse(errPayload, { status: 200 });
  }

  const errPayload = jsonRpcError(
    rpcId,
    JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
    "Internal gateway error."
  );
  const bodyText = JSON.stringify(errPayload);
  recordAudit(state, {
    node_id: nodeId,
    connector,
    tool: toolName,
    request_id: requestId,
    duration_ms: state.store.now() - startedAt,
    status: "INTERNAL_ERROR",
    bytes_in: bytesIn,
    bytes_out: utf8ToBytes(bodyText).byteLength
  });
  return jsonResponse(errPayload, { status: 500 });
}

export function builtinToolsSnapshot(): readonly McpTool[] {
  return BUILTIN_TOOLS;
}
