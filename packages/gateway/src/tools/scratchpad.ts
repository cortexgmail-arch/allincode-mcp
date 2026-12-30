import {
  ERROR_CODES,
  GatewayError,
  SCRATCH_MAX_BYTES,
  SCRATCHPAD_GUIDANCE,
  ScratchDeleteInputSchema,
  ScratchListInputSchema,
  ScratchReadInputSchema,
  ScratchWriteInputSchema,
  type McpTool,
  type McpToolCallResult
} from "@allincode/shared";
import { canonicalJson, sha256Hex, utf8ToBytes } from "../crypto/vault.js";
import type { GatewayStore } from "../do/store.js";
import { GATEWAY_SERVICE_NAME, GATEWAY_VERSION } from "../types.js";

export const BUILTIN_CONNECTOR_ID = "gateway";

export const MUTATING_BUILTIN_TOOLS = new Set<string>([
  "scratch_write",
  "scratch_delete",
  "queue_drain"
]);

export const BUILTIN_TOOLS: readonly McpTool[] = [
  {
    name: "scratch_write",
    description: `Write or update a temporary cloud scratchpad entry (max 256 KB UTF-8, SHA-256 verified, optional TTL and request_id idempotency). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key", "content"],
      properties: {
        key: {
          type: "string",
          description: "Entry key (letters, digits, and . _ : / -; max 200 chars)."
        },
        content: {
          type: "string",
          description: "UTF-8 text content to store (max 262144 bytes)."
        },
        ttl_hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Optional expiry duration in hours."
        },
        request_id: {
          type: "string",
          description: "Optional idempotency key scoped to (gateway, scratch_write, request_id)."
        }
      }
    },
    annotations: {
      title: "Scratchpad Write",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "scratch_read",
    description: `Read a temporary cloud scratchpad entry by key (enforces TTL expiry). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key"],
      properties: {
        key: {
          type: "string",
          description: "Entry key to read."
        }
      }
    },
    annotations: {
      title: "Scratchpad Read",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "scratch_list",
    description: `List active cloud scratchpad entries (keys, sizes, SHA-256 hashes, timestamps; filters expired entries). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prefix: {
          type: "string",
          description: "Optional key prefix filter."
        }
      }
    },
    annotations: {
      title: "Scratchpad List",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "scratch_delete",
    description: `Delete a temporary cloud scratchpad entry by key (supports optional request_id idempotency). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key"],
      properties: {
        key: {
          type: "string",
          description: "Entry key to delete."
        },
        request_id: {
          type: "string",
          description: "Optional idempotency key scoped to (gateway, scratch_delete, request_id)."
        }
      }
    },
    annotations: {
      title: "Scratchpad Delete",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "gateway_status",
    description:
      "Return non-secret operational status for the MCP Gateway (kill switch, active key version, default runtime, tool policy summary, and counts).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {}
    },
    annotations: {
      title: "Gateway Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "queue_status",
    description:
      "Return status and result for a specific offline_queue item by queue_id, or list pending/recent queued async tasks (auto-expires stale rows).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        queue_id: {
          type: "string",
          description: "Optional offline queue item ID to inspect."
        }
      }
    },
    annotations: {
      title: "Offline Queue Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "queue_drain",
    description:
      "Dispatch all non-expired queued offline async tasks (e.g. deferred job_run calls) to online tunnel nodes and store results in DO SQLite.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        connector_id: {
          type: "string",
          description: "Optional tunnel node connector ID to drain exclusively."
        }
      }
    },
    annotations: {
      title: "Drain Offline Queue",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
] as const;

function toToolResult(payload: Record<string, unknown>, isError = false): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}

export interface BuiltinToolExecutionOutcome {
  result: McpToolCallResult;
  requestId: string | null;
  status: string;
}

export async function executeBuiltinTool(
  store: GatewayStore,
  toolName: string,
  rawArgs: unknown,
  cachedToolCount: number
): Promise<BuiltinToolExecutionOutcome> {
  const args = rawArgs === undefined ? {} : rawArgs;

  switch (toolName) {
    case "scratch_write": {
      const parsed = ScratchWriteInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_write arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
        );
      }
      const input = parsed.data;
      const requestId = input.request_id ?? null;

      // Compute canonical hash over full arguments for strict idempotency comparison.
      const argsSha256 = await sha256Hex(canonicalJson(input));
      if (requestId) {
        const lookup = store.checkIdempotency(
          BUILTIN_CONNECTOR_ID,
          toolName,
          requestId,
          argsSha256
        );
        if (lookup.hit && lookup.responseJson !== undefined) {
          const cached = JSON.parse(lookup.responseJson) as McpToolCallResult;
          return { result: cached, requestId, status: "ok_idempotent_replay" };
        }
      }

      const contentBytes = utf8ToBytes(input.content);
      if (contentBytes.byteLength > SCRATCH_MAX_BYTES) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Scratchpad content exceeds maximum size of ${SCRATCH_MAX_BYTES} bytes (got ${contentBytes.byteLength}).`
        );
      }

      const contentSha256 = await sha256Hex(contentBytes);
      const summary = store.writeScratchpad({
        key: input.key,
        content: input.content,
        content_sha256: contentSha256,
        size_bytes: contentBytes.byteLength,
        ...(input.ttl_hours !== undefined ? { ttl_hours: input.ttl_hours } : {})
      });

      const result = toToolResult({
        ok: true,
        ...summary
      });

      if (requestId) {
        store.saveIdempotency(
          BUILTIN_CONNECTOR_ID,
          toolName,
          requestId,
          argsSha256,
          JSON.stringify(result)
        );
      }
      return { result, requestId, status: "ok" };
    }

    case "scratch_read": {
      const parsed = ScratchReadInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_read arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
        );
      }
      const entry = store.readScratchpad(parsed.data.key);
      if (!entry) {
        return {
          result: toToolResult({
            ok: true,
            found: false,
            error_code: "NOT_FOUND",
            key: parsed.data.key
          }),
          requestId: null,
          status: "not_found"
        };
      }
      return {
        result: toToolResult({ ok: true, found: true, ...entry }),
        requestId: null,
        status: "ok"
      };
    }

    case "scratch_list": {
      const parsed = ScratchListInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_list arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
        );
      }
      const entries = store.listScratchpad(parsed.data.prefix);
      return {
        result: toToolResult({ ok: true, count: entries.length, entries }),
        requestId: null,
        status: "ok"
      };
    }

    case "scratch_delete": {
      const parsed = ScratchDeleteInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_delete arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
        );
      }
      const input = parsed.data;
      const requestId = input.request_id ?? null;

      const argsSha256 = await sha256Hex(canonicalJson(input));
      if (requestId) {
        const lookup = store.checkIdempotency(
          BUILTIN_CONNECTOR_ID,
          toolName,
          requestId,
          argsSha256
        );
        if (lookup.hit && lookup.responseJson !== undefined) {
          const cached = JSON.parse(lookup.responseJson) as McpToolCallResult;
          return { result: cached, requestId, status: "ok_idempotent_replay" };
        }
      }

      const deleted = store.deleteScratchpad(input.key);
      const result = toToolResult({ ok: true, key: input.key, deleted });

      if (requestId) {
        store.saveIdempotency(
          BUILTIN_CONNECTOR_ID,
          toolName,
          requestId,
          argsSha256,
          JSON.stringify(result)
        );
      }
      return { result, requestId, status: "ok" };
    }

    case "gateway_status": {
      if (typeof args !== "object" || args === null || Object.keys(args).length > 0) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          "gateway_status does not accept any arguments."
        );
      }
      const policies = store.listLocalToolPolicies();
      const enabledCount = policies.filter((p) => p.enabled).length;
      const lockedCount = policies.filter((p) => p.ai_locked).length;

      return {
        result: toToolResult({
          ok: true,
          service: GATEWAY_SERVICE_NAME,
          version: GATEWAY_VERSION,
          kill_switch: store.isKillSwitchActive(),
          active_key_version: store.getActiveKeyVersion(),
          default_runtime: store.getDefaultRuntime(),
          tool_count: cachedToolCount,
          connector_count: store.countConnectors(),
          scratchpad_entry_count: store.countScratchpadEntries(),
          local_tool_policies_summary: {
            total: policies.length,
            enabled: enabledCount,
            disabled: policies.length - enabledCount,
            ai_locked: lockedCount
          }
        }),
        requestId: null,
        status: "ok"
      };
    }

    case "queue_status": {
      if (typeof args !== "object" || args === null) {
        throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "queue_status expects an object.");
      }
      const qid = (args as Record<string, unknown>).queue_id;
      if (qid !== undefined) {
        if (typeof qid !== "string" || qid.trim().length === 0) {
          throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "queue_id must be a non-empty string.");
        }
        const item = store.getOfflineQueueItem(qid.trim());
        if (!item) {
          return {
            result: toToolResult({
              ok: true,
              found: false,
              error_code: "NOT_FOUND",
              queue_id: qid.trim()
            }),
            requestId: null,
            status: "not_found"
          };
        }
        let parsedResult: unknown = null;
        if (item.result_json) {
          try {
            parsedResult = JSON.parse(item.result_json);
          } catch {
            parsedResult = item.result_json;
          }
        }
        return {
          result: toToolResult({
            ok: true,
            found: true,
            queue_id: item.id,
            connector_id: item.connector_id,
            tool_name: item.tool_name,
            request_id: item.request_id,
            status: item.status,
            result: parsedResult,
            error_text: item.error_text,
            created_at: item.created_at,
            expires_at: item.expires_at,
            updated_at: item.updated_at
          }),
          requestId: null,
          status: "ok"
        };
      }
      const items = store.listOfflineQueueItems({ limit: 50 }).map((item) => ({
        queue_id: item.id,
        connector_id: item.connector_id,
        tool_name: item.tool_name,
        request_id: item.request_id,
        status: item.status,
        error_text: item.error_text,
        created_at: item.created_at,
        expires_at: item.expires_at,
        updated_at: item.updated_at
      }));
      return {
        result: toToolResult({ ok: true, count: items.length, items }),
        requestId: null,
        status: "ok"
      };
    }

    default:
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Unknown tool '${toolName}'.`);
  }
}
