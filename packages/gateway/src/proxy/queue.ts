import { ERROR_CODES, GatewayError } from "@allincode/shared";
import type { VaultKeyring } from "../crypto/vault.js";
import type { GatewayStore } from "../do/store.js";
import type { Env } from "../types.js";
import { isToolAllowedInReadOnly } from "../security/auth.js";
import {
  decryptConnectorHeaders,
  findDisablingLocalPolicy,
  forwardUpstreamToolCall,
  parseCachedCatalog,
  resolveConnectorEndpoints,
  type CircuitBreakerRegistry,
  type DecryptedHeadersCacheEntry
} from "./upstream.js";

export interface DrainQueueSummary {
  ok: true;
  expired: number;
  completed: number;
  failed: number;
  still_queued: number;
  items: Array<{
    id: string;
    connector_id: string;
    tool_name: string;
    status: string;
    error_text?: string | null;
  }>;
}

/**
 * Dispatches all non-expired `queued` offline async tasks (optionally scoped to one connector)
 * to online tunnel nodes, recording results or errors in DO SQLite.
 */
export async function drainOfflineQueue(options: {
  store: GatewayStore;
  env: Env;
  headersCache: Map<string, DecryptedHeadersCacheEntry>;
  circuitBreakers?: CircuitBreakerRegistry;
  connectorId?: string;
}): Promise<DrainQueueSummary> {
  const { store, env, headersCache, circuitBreakers, connectorId } = options;
  const expired = store.expireOfflineQueueItems();
  const pending = store.listOfflineQueueItems({
    status: "queued",
    ...(connectorId ? { connector_id: connectorId } : {}),
    limit: 100
  });

  const allowLoopbackDev = env.ALLOW_LOOPBACK_DEV === "true";
  const keyring: VaultKeyring = {
    masterKey: env.MASTER_KEY,
    activeKeyVersion: store.getActiveKeyVersion(),
    ...(env.PREVIOUS_MASTER_KEY ? { previousMasterKey: env.PREVIOUS_MASTER_KEY } : {})
  };

  let completed = 0;
  let failed = 0;
  let stillQueued = 0;
  const items: DrainQueueSummary["items"] = [];

  for (const item of pending) {
    const connector = store.getConnector(item.connector_id);
    if (!connector || !connector.enabled) {
      stillQueued++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "queued",
        error_text: connector ? "Connector is disabled." : "Connector not found."
      });
      continue;
    }

    const catalog = parseCachedCatalog(connector.cached_tools_json);
    const endpoints = resolveConnectorEndpoints(connector);
    const endpointUrl = catalog.routes[item.tool_name] ?? endpoints[0]!;

    // Enforce global Kill Switch, connector read_only, and local_tool_policies before dispatch
    const cachedToolMeta = catalog.tools.find((t) => t.name === item.tool_name);
    const isReadOnlyAllowed = isToolAllowedInReadOnly(
      item.tool_name,
      cachedToolMeta?.annotations,
      connector.read_only_overrides
    );
    if (store.isKillSwitchActive() && !isReadOnlyAllowed) {
      stillQueued++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "queued",
        error_text: "KILL_SWITCH_ACTIVE: Global kill switch is active."
      });
      continue;
    }
    if (connector.read_only && !isReadOnlyAllowed) {
      stillQueued++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "queued",
        error_text: "READ_ONLY_BLOCKED: Connector is in read-only mode."
      });
      continue;
    }
    const disablingPolicy = findDisablingLocalPolicy(store, item.tool_name, endpointUrl);
    if (disablingPolicy) {
      stillQueued++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "queued",
        error_text: `TOOL_DISABLED_BY_POLICY: Disabled by local policy '${disablingPolicy}'.`
      });
      continue;
    }

    store.updateOfflineQueueItem(item.id, { status: "dispatched" });

    let toolArgs: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(item.args_json);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        toolArgs = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      store.updateOfflineQueueItem(item.id, {
        status: "failed",
        error_text: "Invalid queued args_json."
      });
      failed++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "failed",
        error_text: "Invalid queued args_json."
      });
      continue;
    }

    // Never re-enqueue inside a drain dispatch
    delete toolArgs.queue_if_offline;
    delete toolArgs.node_id;

    try {
      const authHeaders = await decryptConnectorHeaders(connector, keyring, headersCache);
      const result = await forwardUpstreamToolCall({
        connector,
        endpointUrl,
        authHeaders,
        toolName: item.tool_name,
        toolArgs,
        allowLoopbackDev,
        retryable: typeof item.request_id === "string" && item.request_id.length > 0,
        ...(circuitBreakers ? { circuitBreakers } : {})
      });
      store.updateOfflineQueueItem(item.id, {
        status: "completed",
        result_json: JSON.stringify(result),
        error_text: null
      });
      completed++;
      items.push({
        id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        status: "completed"
      });
    } catch (err) {
      if (err instanceof GatewayError && err.code === ERROR_CODES.NODE_OFFLINE) {
        // Still offline — revert to queued so a future drain retries cleanly.
        store.updateOfflineQueueItem(item.id, {
          status: "queued",
          error_text: err.message
        });
        stillQueued++;
        items.push({
          id: item.id,
          connector_id: item.connector_id,
          tool_name: item.tool_name,
          status: "queued",
          error_text: err.message
        });
      } else {
        const msg = err instanceof Error ? err.message : "Dispatch failed.";
        store.updateOfflineQueueItem(item.id, {
          status: "failed",
          error_text: msg.slice(0, 400)
        });
        failed++;
        items.push({
          id: item.id,
          connector_id: item.connector_id,
          tool_name: item.tool_name,
          status: "failed",
          error_text: msg.slice(0, 400)
        });
      }
    }
  }

  return {
    ok: true,
    expired,
    completed,
    failed,
    still_queued: stillQueued,
    items
  };
}
