import {
  ERROR_CODES,
  GatewayError,
  SCRATCH_MAX_BYTES,
  SCRATCH_STALE_DEFAULT_HOURS,
  SCRATCHPAD_GUIDANCE,
  ScratchAppendInputSchema,
  ScratchDeleteInputSchema,
  ScratchListInputSchema,
  ScratchReadInputSchema,
  ScratchSearchInputSchema,
  ScratchWriteInputSchema,
  type McpTool,
  type McpToolCallResult,
  type ScratchpadListEntry,
  type ScratchpadSearchMatch
} from "@allincode/shared";
import { canonicalJson, sha256Hex, utf8ToBytes } from "../crypto/vault.js";
import type { GatewayStore } from "../do/store.js";
import { GATEWAY_SERVICE_NAME, GATEWAY_VERSION } from "../types.js";

export const BUILTIN_CONNECTOR_ID = "gateway";

export const MUTATING_BUILTIN_TOOLS = new Set<string>([
  "scratch_write",
  "scratch_append",
  "scratch_delete",
  "queue_drain"
]);

export const BUILTIN_TOOLS: readonly McpTool[] = [
  {
    name: "scratch_write",
    description: `Write or update a temporary cloud scratchpad entry (max 256 KB UTF-8, SHA-256 verified, optional TTL, expected_sha256 optimistic concurrency, and request_id idempotency). ${SCRATCHPAD_GUIDANCE}`,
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
        expected_sha256: {
          type: "string",
          description:
            "Optional 64-char hex SHA-256 of the current entry for optimistic concurrency control (throws SHA256_MISMATCH if changed or missing)."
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
    name: "scratch_append",
    description: `Append text to an existing cloud scratchpad entry (or create it if missing) without rewriting the full document (max 256 KB total UTF-8, optional separator, TTL, expected_sha256 concurrency check, and request_id idempotency). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key", "content"],
      properties: {
        key: {
          type: "string",
          description: "Entry key to append to (created if missing)."
        },
        content: {
          type: "string",
          description: "UTF-8 text chunk to append."
        },
        separator: {
          type: "string",
          description: "Separator inserted between existing content and appended text (default '\\n')."
        },
        ttl_hours: {
          type: "number",
          exclusiveMinimum: 0,
          description:
            "Optional new expiry duration in hours (preserves existing entry TTL when omitted)."
        },
        expected_sha256: {
          type: "string",
          description:
            "Optional 64-char hex SHA-256 of the current entry for optimistic concurrency control."
        },
        request_id: {
          type: "string",
          description: "Optional idempotency key scoped to (gateway, scratch_append, request_id)."
        }
      }
    },
    annotations: {
      title: "Scratchpad Append",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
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
    description: `List active cloud scratchpad entries sorted newest-first (keys, sizes, SHA-256 hashes, timestamps, age_hours, and is_stale freshness flags; auto-purges expired entries). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prefix: {
          type: "string",
          description: "Optional key prefix filter."
        },
        include_stale: {
          type: "boolean",
          description: "Include entries marked stale (default true; pass false to hide stale clutter)."
        },
        stale_after_hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: `Age threshold in hours before an untouched entry is flagged is_stale (default ${SCRATCH_STALE_DEFAULT_HOURS}h = 7 days).`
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
    name: "scratch_search",
    description: `Search text across active cloud scratchpad entries without reading every document into context (returns key, 1-based line number, matching snippet, updated_at, and is_stale flag). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Text substring to search for (1-500 chars)."
        },
        prefix: {
          type: "string",
          description: "Optional key prefix filter."
        },
        case_sensitive: {
          type: "boolean",
          description: "Match case strictly (default false)."
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum matching lines to return (default 50)."
        },
        include_stale: {
          type: "boolean",
          description: "Include matches from stale entries (default true)."
        },
        stale_after_hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: `Age threshold in hours before an untouched entry is flagged is_stale (default ${SCRATCH_STALE_DEFAULT_HOURS}h = 7 days).`
        }
      }
    },
    annotations: {
      title: "Scratchpad Search",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "scratch_delete",
    description: `Delete a single cloud scratchpad entry by 'key', or bulk-delete all entries under a 'prefix' (with optional 'only_stale: true' to safely prune stale entries without touching fresh notes; supports optional request_id idempotency). ${SCRATCHPAD_GUIDANCE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        key: {
          type: "string",
          description: "Exact entry key to delete (mutually exclusive with prefix)."
        },
        prefix: {
          type: "string",
          description:
            "Key prefix to bulk-delete (e.g. 'myproject/drafts/'; mutually exclusive with key)."
        },
        only_stale: {
          type: "boolean",
          description:
            "Only valid with 'prefix': when true, deletes only entries untouched for at least stale_after_hours."
        },
        stale_after_hours: {
          type: "number",
          exclusiveMinimum: 0,
          description: `Age threshold in hours used with only_stale=true (default ${SCRATCH_STALE_DEFAULT_HOURS}h = 7 days).`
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

      if (input.expected_sha256 !== undefined) {
        const existing = store.readScratchpad(input.key);
        if (!existing) {
          throw new GatewayError(
            ERROR_CODES.SHA256_MISMATCH,
            `Scratchpad key '${input.key}' does not exist (expected_sha256=${input.expected_sha256}).`
          );
        }
        if (existing.content_sha256.toLowerCase() !== input.expected_sha256.toLowerCase()) {
          throw new GatewayError(
            ERROR_CODES.SHA256_MISMATCH,
            `Scratchpad key '${input.key}' was modified concurrently (expected ${input.expected_sha256}, actual ${existing.content_sha256}).`
          );
        }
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

    case "scratch_append": {
      const parsed = ScratchAppendInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_append arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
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

      const existing = store.readScratchpad(input.key);
      if (input.expected_sha256 !== undefined) {
        if (!existing) {
          throw new GatewayError(
            ERROR_CODES.SHA256_MISMATCH,
            `Scratchpad key '${input.key}' does not exist (expected_sha256=${input.expected_sha256}).`
          );
        }
        if (existing.content_sha256.toLowerCase() !== input.expected_sha256.toLowerCase()) {
          throw new GatewayError(
            ERROR_CODES.SHA256_MISMATCH,
            `Scratchpad key '${input.key}' was modified concurrently (expected ${input.expected_sha256}, actual ${existing.content_sha256}).`
          );
        }
      }

      const separator = input.separator ?? "\n";
      const nextContent =
        existing && existing.content.length > 0
          ? `${existing.content}${separator}${input.content}`
          : input.content;

      const nextBytes = utf8ToBytes(nextContent);
      if (nextBytes.byteLength > SCRATCH_MAX_BYTES) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Appended scratchpad content exceeds maximum size of ${SCRATCH_MAX_BYTES} bytes (got ${nextBytes.byteLength}).`
        );
      }

      const appendedBytes = utf8ToBytes(input.content).byteLength;
      const contentSha256 = await sha256Hex(nextBytes);
      const summary = store.writeScratchpad({
        key: input.key,
        content: nextContent,
        content_sha256: contentSha256,
        size_bytes: nextBytes.byteLength,
        ...(input.ttl_hours !== undefined
          ? { ttl_hours: input.ttl_hours }
          : existing
            ? { expires_at_ms: existing.expires_at }
            : {})
      });

      const result = toToolResult({
        ok: true,
        created: !existing,
        appended_bytes: appendedBytes,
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
      const now = store.now();
      const staleAfterHours = parsed.data.stale_after_hours ?? SCRATCH_STALE_DEFAULT_HOURS;
      const staleAfterMs = staleAfterHours * 3_600_000;
      const includeStale = parsed.data.include_stale ?? true;

      const rawEntries = store.listScratchpad(parsed.data.prefix);
      const annotated: ScratchpadListEntry[] = rawEntries.map((entry) => {
        const ageMs = Math.max(0, now - entry.updated_at);
        const ageHours = Math.round((ageMs / 3_600_000) * 100) / 100;
        return {
          ...entry,
          age_hours: ageHours,
          is_stale: ageMs >= staleAfterMs
        };
      });
      const staleCount = annotated.filter((e) => e.is_stale).length;
      const entries = includeStale ? annotated : annotated.filter((e) => !e.is_stale);

      return {
        result: toToolResult({
          ok: true,
          count: entries.length,
          stale_count: staleCount,
          stale_after_hours: staleAfterHours,
          entries
        }),
        requestId: null,
        status: "ok"
      };
    }

    case "scratch_search": {
      const parsed = ScratchSearchInputSchema.safeParse(args);
      if (!parsed.success) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          `Invalid scratch_search arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`
        );
      }
      const input = parsed.data;
      const now = store.now();
      const staleAfterHours = input.stale_after_hours ?? SCRATCH_STALE_DEFAULT_HOURS;
      const staleAfterMs = staleAfterHours * 3_600_000;
      const includeStale = input.include_stale ?? true;
      const caseSensitive = input.case_sensitive ?? false;
      const maxResults = input.max_results ?? 50;
      const needle = caseSensitive ? input.query : input.query.toLowerCase();

      const entries = store.listScratchpadEntriesWithContent(input.prefix);
      const matches: ScratchpadSearchMatch[] = [];
      let truncated = false;

      outer: for (const entry of entries) {
        const ageMs = Math.max(0, now - entry.updated_at);
        const isStale = ageMs >= staleAfterMs;
        if (!includeStale && isStale) {
          continue;
        }
        const ageHours = Math.round((ageMs / 3_600_000) * 100) / 100;
        const lines = entry.content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          const haystack = caseSensitive ? line : line.toLowerCase();
          if (haystack.includes(needle)) {
            if (matches.length >= maxResults) {
              truncated = true;
              break outer;
            }
            const snippet = line.length > 300 ? `${line.slice(0, 300)}...` : line;
            matches.push({
              key: entry.key,
              line: i + 1,
              text: snippet,
              updated_at: entry.updated_at,
              age_hours: ageHours,
              is_stale: isStale
            });
          }
        }
      }

      return {
        result: toToolResult({
          ok: true,
          query: input.query,
          count: matches.length,
          truncated,
          matches
        }),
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

      let result: McpToolCallResult;
      if (input.key !== undefined) {
        const deleted = store.deleteScratchpad(input.key);
        result = toToolResult({
          ok: true,
          key: input.key,
          deleted,
          deleted_count: deleted ? 1 : 0
        });
      } else {
        const prefix = input.prefix!;
        const staleAfterHours = input.stale_after_hours ?? SCRATCH_STALE_DEFAULT_HOURS;
        const onlyStale = input.only_stale === true;
        const deletedKeys = store.deleteScratchpadByPrefix(
          prefix,
          onlyStale ? { onlyStaleBeforeMs: store.now() - staleAfterHours * 3_600_000 } : undefined
        );
        result = toToolResult({
          ok: true,
          prefix,
          only_stale: onlyStale,
          deleted: deletedKeys.length > 0,
          deleted_count: deletedKeys.length,
          deleted_keys: deletedKeys
        });
      }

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
