import {
  ERROR_CODES,
  GatewayError,
  type ConnectorType,
  type LocalToolPolicy,
  type ReadOnlyOverrides,
  type ScratchpadEntry,
  type ScratchpadEntrySummary
} from "@allincode/shared";
import { runMigrations } from "./migrations.js";
import type { SqlStorageLike } from "./sql.js";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const OFFLINE_QUEUE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type OfflineQueueStatus = "queued" | "dispatched" | "completed" | "failed" | "expired";

interface OfflineQueueRow {
  id: string;
  connector_id: string;
  tool_name: string;
  args_json: string;
  request_id: string | null;
  status: OfflineQueueStatus;
  result_json: string | null;
  error_text: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  [key: string]: unknown;
}

export interface OfflineQueueItem {
  id: string;
  connector_id: string;
  tool_name: string;
  args_json: string;
  request_id: string | null;
  status: OfflineQueueStatus;
  result_json: string | null;
  error_text: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
}

interface PolicyRow {
  tool_key: string;
  enabled: number;
  auto_ai_detect: number;
  ai_locked: number;
  updated_at: number;
  [key: string]: unknown;
}

interface SettingRow {
  key: string;
  value: string;
  updated_at: number;
  [key: string]: unknown;
}

interface ConnectorRow {
  id: string;
  name: string;
  prefix: string;
  type: ConnectorType;
  endpoint_url: string;
  encrypted_auth_json: string;
  token_hint: string;
  key_version: number;
  enabled: number;
  read_only: number;
  read_only_overrides_json: string;
  cached_tools_json: string | null;
  last_seen_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

interface ScratchpadRow {
  key: string;
  content: string;
  content_sha256: string;
  size_bytes: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  [key: string]: unknown;
}

interface ScratchpadSummaryRow {
  key: string;
  content_sha256: string;
  size_bytes: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  [key: string]: unknown;
}

interface IdempotencyRow {
  scope_key: string;
  args_sha256: string;
  response_json: string;
  created_at: number;
  expires_at: number;
  [key: string]: unknown;
}

export interface StoredConnector {
  id: string;
  name: string;
  prefix: string;
  type: ConnectorType;
  endpoint_url: string;
  encrypted_auth_json: string;
  token_hint: string;
  key_version: number;
  enabled: boolean;
  read_only: boolean;
  read_only_overrides: ReadOnlyOverrides;
  cached_tools_json: string | null;
  last_seen_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export type PublicConnector = Omit<StoredConnector, "encrypted_auth_json">;

export interface GatewaySettingsSnapshot {
  kill_switch: boolean;
  active_key_version: number;
  default_runtime: "docker" | "native";
  max_cpu: number;
  max_ram_gb: number;
  max_disk_gb: number;
  ram_safety_margin_pct: number;
}

export interface AuditLogInput {
  timestamp?: number;
  request_id?: string | null;
  node_id?: string | null;
  connector?: string | null;
  tool?: string | null;
  duration_ms: number;
  status: string;
  bytes_in?: number;
  bytes_out?: number;
}

export interface AuditLogRecord {
  id: number;
  timestamp: number;
  request_id: string | null;
  node_id: string | null;
  connector: string | null;
  tool: string | null;
  duration_ms: number;
  status: string;
  bytes_in: number;
  bytes_out: number;
  [key: string]: unknown;
}

export interface IdempotencyLookupResult {
  hit: boolean;
  responseJson?: string;
}

function parseOverrides(raw: string): ReadOnlyOverrides {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as ReadOnlyOverrides;
    }
  } catch {
    // Fall back to empty overrides object on malformed stored JSON
  }
  return {};
}

function rowToConnector(row: ConnectorRow): StoredConnector {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    type: row.type,
    endpoint_url: row.endpoint_url,
    encrypted_auth_json: row.encrypted_auth_json,
    token_hint: row.token_hint,
    key_version: row.key_version,
    enabled: row.enabled === 1,
    read_only: row.read_only === 1,
    read_only_overrides: parseOverrides(row.read_only_overrides_json),
    cached_tools_json: row.cached_tools_json,
    last_seen_at: row.last_seen_at,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function toPublicConnector(connector: StoredConnector): PublicConnector {
  const { encrypted_auth_json: _redacted, ...rest } = connector;
  return rest;
}

/**
 * Pure DO SQLite data access layer. Zero `cloudflare:workers` imports so it can
 * run identically inside Cloudflare Durable Objects and Vitest (`node:sqlite`).
 */
export class GatewayStore {
  private readonly sql: SqlStorageLike;
  private readonly nowFn: () => number;

  constructor(sql: SqlStorageLike, nowFn: () => number = () => Date.now()) {
    this.sql = sql;
    this.nowFn = nowFn;
    runMigrations(this.sql, this.nowFn());
  }

  public now(): number {
    return this.nowFn();
  }

  // ---- Settings ----

  public getSetting(key: string): string | null {
    const rows = this.sql
      .exec<SettingRow>(`SELECT key, value, updated_at FROM settings WHERE key = ?`, key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  public setSetting(key: string, value: string): void {
    const now = this.now();
    this.sql.exec(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      now
    );
  }

  public isKillSwitchActive(): boolean {
    return this.getSetting("kill_switch") === "1";
  }

  public setKillSwitch(active: boolean): void {
    this.setSetting("kill_switch", active ? "1" : "0");
  }

  public getActiveKeyVersion(): number {
    const raw = this.getSetting("active_key_version");
    const parsed = raw ? Number.parseInt(raw, 10) : 1;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
  }

  public getDefaultRuntime(): "docker" | "native" {
    return this.getSetting("default_runtime") === "native" ? "native" : "docker";
  }

  public getSettingsSnapshot(): GatewaySettingsSnapshot {
    const num = (key: string, fallback: number): number => {
      const raw = this.getSetting(key);
      if (raw === null) return fallback;
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    return {
      kill_switch: this.isKillSwitchActive(),
      active_key_version: this.getActiveKeyVersion(),
      default_runtime: this.getDefaultRuntime(),
      max_cpu: num("max_cpu", 4),
      max_ram_gb: num("max_ram_gb", 8),
      max_disk_gb: num("max_disk_gb", 20),
      ram_safety_margin_pct: Math.min(Math.max(0, num("ram_safety_margin_pct", 15)), 50)
    };
  }

  public updateSettings(patch: Partial<GatewaySettingsSnapshot>): GatewaySettingsSnapshot {
    if (patch.kill_switch !== undefined) {
      this.setKillSwitch(patch.kill_switch);
    }
    if (patch.active_key_version !== undefined) {
      this.setSetting("active_key_version", String(Math.max(1, Math.trunc(patch.active_key_version))));
    }
    if (patch.default_runtime !== undefined) {
      this.setSetting("default_runtime", patch.default_runtime);
    }
    if (patch.max_cpu !== undefined) {
      this.setSetting("max_cpu", String(patch.max_cpu));
    }
    if (patch.max_ram_gb !== undefined) {
      this.setSetting("max_ram_gb", String(patch.max_ram_gb));
    }
    if (patch.max_disk_gb !== undefined) {
      this.setSetting("max_disk_gb", String(patch.max_disk_gb));
    }
    if (patch.ram_safety_margin_pct !== undefined) {
      this.setSetting("ram_safety_margin_pct", String(patch.ram_safety_margin_pct));
    }
    return this.getSettingsSnapshot();
  }

  // ---- Local Tool Policies ----

  public listLocalToolPolicies(): LocalToolPolicy[] {
    const rows = this.sql
      .exec<PolicyRow>(
        `SELECT tool_key, enabled, auto_ai_detect, ai_locked, updated_at
         FROM local_tool_policies
         ORDER BY tool_key ASC`
      )
      .toArray();
    return rows.map((row) => ({
      tool_key: row.tool_key,
      enabled: row.enabled === 1,
      auto_ai_detect: row.auto_ai_detect === 1,
      ai_locked: row.ai_locked === 1,
      updated_at: row.updated_at
    }));
  }

  public getLocalToolPolicy(toolKey: string): LocalToolPolicy | null {
    const row = this.sql
      .exec<PolicyRow>(
        `SELECT tool_key, enabled, auto_ai_detect, ai_locked, updated_at
         FROM local_tool_policies WHERE tool_key = ?`,
        toolKey
      )
      .toArray()[0];
    if (!row) return null;
    return {
      tool_key: row.tool_key,
      enabled: row.enabled === 1,
      auto_ai_detect: row.auto_ai_detect === 1,
      ai_locked: row.ai_locked === 1,
      updated_at: row.updated_at
    };
  }

  public upsertLocalToolPolicy(policy: {
    tool_key: string;
    enabled: boolean;
    auto_ai_detect: boolean;
    ai_locked: boolean;
  }): LocalToolPolicy {
    const now = this.now();
    this.sql.exec(
      `INSERT INTO local_tool_policies (tool_key, enabled, auto_ai_detect, ai_locked, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tool_key) DO UPDATE SET
         enabled = excluded.enabled,
         auto_ai_detect = excluded.auto_ai_detect,
         ai_locked = excluded.ai_locked,
         updated_at = excluded.updated_at`,
      policy.tool_key,
      policy.enabled ? 1 : 0,
      policy.auto_ai_detect ? 1 : 0,
      policy.ai_locked ? 1 : 0,
      now
    );
    return {
      tool_key: policy.tool_key,
      enabled: policy.enabled,
      auto_ai_detect: policy.auto_ai_detect,
      ai_locked: policy.ai_locked,
      updated_at: now
    };
  }

  // ---- Connectors ----

  public countConnectors(): number {
    const row = this.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM connectors`)
      .one();
    return Number(row.count);
  }

  public listConnectors(): StoredConnector[] {
    const rows = this.sql
      .exec<ConnectorRow>(
        `SELECT id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint,
                key_version, enabled, read_only, read_only_overrides_json, cached_tools_json,
                last_seen_at, last_error, created_at, updated_at
         FROM connectors
         ORDER BY type ASC, name ASC`
      )
      .toArray();
    return rows.map(rowToConnector);
  }

  public getConnector(id: string): StoredConnector | null {
    const row = this.sql
      .exec<ConnectorRow>(
        `SELECT id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint,
                key_version, enabled, read_only, read_only_overrides_json, cached_tools_json,
                last_seen_at, last_error, created_at, updated_at
         FROM connectors
         WHERE id = ?`,
        id
      )
      .toArray()[0];
    return row ? rowToConnector(row) : null;
  }

  public createConnector(input: {
    id?: string;
    name: string;
    prefix: string;
    type: ConnectorType;
    endpoint_url: string;
    encrypted_auth_json: string;
    token_hint: string;
    key_version: number;
    enabled: boolean;
    read_only: boolean;
    read_only_overrides: ReadOnlyOverrides;
  }): StoredConnector {
    const now = this.now();
    const id = input.id ?? crypto.randomUUID();
    const overridesJson = JSON.stringify(input.read_only_overrides ?? {});

    this.sql.exec(
      `INSERT INTO connectors (
         id, name, prefix, type, endpoint_url, encrypted_auth_json, token_hint,
         key_version, enabled, read_only, read_only_overrides_json, cached_tools_json,
         last_seen_at, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      id,
      input.name,
      input.prefix,
      input.type,
      input.endpoint_url,
      input.encrypted_auth_json,
      input.token_hint,
      input.key_version,
      input.enabled ? 1 : 0,
      input.read_only ? 1 : 0,
      overridesJson,
      now,
      now
    );

    return this.getConnector(id)!;
  }

  public updateConnector(
    id: string,
    patch: {
      name?: string;
      prefix?: string;
      type?: ConnectorType;
      endpoint_url?: string;
      encrypted_auth_json?: string;
      token_hint?: string;
      key_version?: number;
      enabled?: boolean;
      read_only?: boolean;
      read_only_overrides?: ReadOnlyOverrides;
      cached_tools_json?: string | null;
      last_seen_at?: number | null;
      last_error?: string | null;
    }
  ): StoredConnector | null {
    const existing = this.getConnector(id);
    if (!existing) {
      return null;
    }
    const now = this.now();
    const next = {
      name: patch.name ?? existing.name,
      prefix: patch.prefix ?? existing.prefix,
      type: patch.type ?? existing.type,
      endpoint_url: patch.endpoint_url ?? existing.endpoint_url,
      encrypted_auth_json: patch.encrypted_auth_json ?? existing.encrypted_auth_json,
      token_hint: patch.token_hint ?? existing.token_hint,
      key_version: patch.key_version ?? existing.key_version,
      enabled: patch.enabled ?? existing.enabled,
      read_only: patch.read_only ?? existing.read_only,
      read_only_overrides_json: JSON.stringify(
        patch.read_only_overrides ?? existing.read_only_overrides
      ),
      cached_tools_json:
        patch.cached_tools_json !== undefined ? patch.cached_tools_json : existing.cached_tools_json,
      last_seen_at: patch.last_seen_at !== undefined ? patch.last_seen_at : existing.last_seen_at,
      last_error: patch.last_error !== undefined ? patch.last_error : existing.last_error
    };

    this.sql.exec(
      `UPDATE connectors SET
         name = ?, prefix = ?, type = ?, endpoint_url = ?, encrypted_auth_json = ?,
         token_hint = ?, key_version = ?, enabled = ?, read_only = ?,
         read_only_overrides_json = ?, cached_tools_json = ?, last_seen_at = ?,
         last_error = ?, updated_at = ?
       WHERE id = ?`,
      next.name,
      next.prefix,
      next.type,
      next.endpoint_url,
      next.encrypted_auth_json,
      next.token_hint,
      next.key_version,
      next.enabled ? 1 : 0,
      next.read_only ? 1 : 0,
      next.read_only_overrides_json,
      next.cached_tools_json,
      next.last_seen_at,
      next.last_error,
      now,
      id
    );

    return this.getConnector(id);
  }

  public deleteConnector(id: string): boolean {
    const existing = this.getConnector(id);
    if (!existing) {
      return false;
    }
    this.sql.exec(`DELETE FROM connectors WHERE id = ?`, id);
    return true;
  }

  // ---- Metadata Backup (NEVER includes encrypted_auth_json) ----

  public exportMetadataBackup(): {
    version: 1;
    exported_at: number;
    connectors: PublicConnector[];
    local_tool_policies: LocalToolPolicy[];
    settings: GatewaySettingsSnapshot;
  } {
    return {
      version: 1,
      exported_at: this.now(),
      connectors: this.listConnectors().map(toPublicConnector),
      local_tool_policies: this.listLocalToolPolicies(),
      settings: this.getSettingsSnapshot()
    };
  }

  // ---- Scratchpad ----

  public writeScratchpad(entry: {
    key: string;
    content: string;
    content_sha256: string;
    size_bytes: number;
    ttl_hours?: number;
    expires_at_ms?: number | null;
  }): ScratchpadEntrySummary {
    const now = this.now();
    const expiresAt =
      entry.ttl_hours !== undefined
        ? Math.round(now + entry.ttl_hours * 3_600_000)
        : entry.expires_at_ms !== undefined
          ? entry.expires_at_ms
          : null;

    const existing = this.sql
      .exec<{ created_at: number; expires_at: number | null }>(
        `SELECT created_at, expires_at FROM scratchpad WHERE key = ?`,
        entry.key
      )
      .toArray()[0];

    const existingExpired =
      existing !== undefined && existing.expires_at !== null && existing.expires_at <= now;
    const createdAt = existing && !existingExpired ? existing.created_at : now;

    this.sql.exec(
      `INSERT INTO scratchpad (key, content, content_sha256, size_bytes, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         content = excluded.content,
         content_sha256 = excluded.content_sha256,
         size_bytes = excluded.size_bytes,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at`,
      entry.key,
      entry.content,
      entry.content_sha256,
      entry.size_bytes,
      createdAt,
      now,
      expiresAt
    );

    return {
      key: entry.key,
      content_sha256: entry.content_sha256,
      size_bytes: entry.size_bytes,
      created_at: createdAt,
      updated_at: now,
      expires_at: expiresAt
    };
  }

  public readScratchpad(key: string): ScratchpadEntry | null {
    const now = this.now();
    const row = this.sql
      .exec<ScratchpadRow>(
        `SELECT key, content, content_sha256, size_bytes, created_at, updated_at, expires_at
         FROM scratchpad WHERE key = ?`,
        key
      )
      .toArray()[0];
    if (!row) {
      return null;
    }
    if (row.expires_at !== null && row.expires_at <= now) {
      this.sql.exec(`DELETE FROM scratchpad WHERE key = ?`, key);
      return null;
    }
    return {
      key: row.key,
      content: row.content,
      content_sha256: row.content_sha256,
      size_bytes: row.size_bytes,
      created_at: row.created_at,
      updated_at: row.updated_at,
      expires_at: row.expires_at
    };
  }

  public listScratchpad(prefix?: string): ScratchpadEntrySummary[] {
    const now = this.now();
    this.sql.exec(`DELETE FROM scratchpad WHERE expires_at IS NOT NULL AND expires_at <= ?`, now);

    const rows =
      prefix && prefix.length > 0
        ? this.sql
            .exec<ScratchpadSummaryRow>(
              `SELECT key, content_sha256, size_bytes, created_at, updated_at, expires_at
               FROM scratchpad
               WHERE substr(key, 1, ?) = ?
               ORDER BY updated_at DESC, key ASC`,
              prefix.length,
              prefix
            )
            .toArray()
        : this.sql
            .exec<ScratchpadSummaryRow>(
              `SELECT key, content_sha256, size_bytes, created_at, updated_at, expires_at
               FROM scratchpad
               ORDER BY updated_at DESC, key ASC`
            )
            .toArray();

    return rows.map((row) => ({
      key: row.key,
      content_sha256: row.content_sha256,
      size_bytes: row.size_bytes,
      created_at: row.created_at,
      updated_at: row.updated_at,
      expires_at: row.expires_at
    }));
  }

  public listScratchpadEntriesWithContent(prefix?: string): ScratchpadEntry[] {
    const now = this.now();
    this.sql.exec(`DELETE FROM scratchpad WHERE expires_at IS NOT NULL AND expires_at <= ?`, now);

    const rows =
      prefix && prefix.length > 0
        ? this.sql
            .exec<ScratchpadRow>(
              `SELECT key, content, content_sha256, size_bytes, created_at, updated_at, expires_at
               FROM scratchpad
               WHERE substr(key, 1, ?) = ?
               ORDER BY updated_at DESC, key ASC`,
              prefix.length,
              prefix
            )
            .toArray()
        : this.sql
            .exec<ScratchpadRow>(
              `SELECT key, content, content_sha256, size_bytes, created_at, updated_at, expires_at
               FROM scratchpad
               ORDER BY updated_at DESC, key ASC`
            )
            .toArray();

    return rows.map((row) => ({
      key: row.key,
      content: row.content,
      content_sha256: row.content_sha256,
      size_bytes: row.size_bytes,
      created_at: row.created_at,
      updated_at: row.updated_at,
      expires_at: row.expires_at
    }));
  }

  public deleteScratchpad(key: string): boolean {
    const now = this.now();
    const row = this.sql
      .exec<{ expires_at: number | null }>(
        `SELECT expires_at FROM scratchpad WHERE key = ?`,
        key
      )
      .toArray()[0];
    if (!row) {
      return false;
    }
    this.sql.exec(`DELETE FROM scratchpad WHERE key = ?`, key);
    if (row.expires_at !== null && row.expires_at <= now) {
      return false;
    }
    return true;
  }

  public deleteScratchpadByPrefix(
    prefix: string,
    options?: { onlyStaleBeforeMs?: number }
  ): string[] {
    const now = this.now();
    this.sql.exec(`DELETE FROM scratchpad WHERE expires_at IS NOT NULL AND expires_at <= ?`, now);

    const cutoff = options?.onlyStaleBeforeMs;
    const rows =
      cutoff !== undefined
        ? this.sql
            .exec<{ key: string }>(
              `SELECT key FROM scratchpad
               WHERE substr(key, 1, ?) = ? AND updated_at <= ?
               ORDER BY key ASC`,
              prefix.length,
              prefix,
              cutoff
            )
            .toArray()
        : this.sql
            .exec<{ key: string }>(
              `SELECT key FROM scratchpad
               WHERE substr(key, 1, ?) = ?
               ORDER BY key ASC`,
              prefix.length,
              prefix
            )
            .toArray();

    if (rows.length === 0) {
      return [];
    }

    if (cutoff !== undefined) {
      this.sql.exec(
        `DELETE FROM scratchpad WHERE substr(key, 1, ?) = ? AND updated_at <= ?`,
        prefix.length,
        prefix,
        cutoff
      );
    } else {
      this.sql.exec(
        `DELETE FROM scratchpad WHERE substr(key, 1, ?) = ?`,
        prefix.length,
        prefix
      );
    }

    return rows.map((r) => r.key);
  }

  public countScratchpadEntries(): number {
    const now = this.now();
    const row = this.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM scratchpad WHERE expires_at IS NULL OR expires_at > ?`,
        now
      )
      .one();
    return Number(row.count);
  }

  // ---- Idempotency Cache ----

  public buildScopeKey(connectorId: string, toolName: string, requestId: string): string {
    return `${connectorId}:${toolName}:${requestId}`;
  }

  public checkIdempotency(
    connectorId: string,
    toolName: string,
    requestId: string,
    argsSha256: string
  ): IdempotencyLookupResult {
    const now = this.now();
    const scopeKey = this.buildScopeKey(connectorId, toolName, requestId);
    const row = this.sql
      .exec<IdempotencyRow>(
        `SELECT scope_key, args_sha256, response_json, created_at, expires_at
         FROM idempotency_cache WHERE scope_key = ?`,
        scopeKey
      )
      .toArray()[0];

    if (!row) {
      return { hit: false };
    }
    if (row.expires_at <= now) {
      this.sql.exec(`DELETE FROM idempotency_cache WHERE scope_key = ?`, scopeKey);
      return { hit: false };
    }
    if (row.args_sha256 !== argsSha256) {
      throw new GatewayError(
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        `request_id '${requestId}' was already used for '${toolName}' with different arguments.`
      );
    }
    return { hit: true, responseJson: row.response_json };
  }

  public saveIdempotency(
    connectorId: string,
    toolName: string,
    requestId: string,
    argsSha256: string,
    responseJson: string,
    ttlMs: number = IDEMPOTENCY_TTL_MS
  ): void {
    const now = this.now();
    this.sql.exec(`DELETE FROM idempotency_cache WHERE expires_at <= ?`, now);
    const scopeKey = this.buildScopeKey(connectorId, toolName, requestId);
    this.sql.exec(
      `INSERT INTO idempotency_cache (scope_key, args_sha256, response_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         args_sha256 = excluded.args_sha256,
         response_json = excluded.response_json,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      scopeKey,
      argsSha256,
      responseJson,
      now,
      now + ttlMs
    );
  }

  public pruneExpiredIdempotency(): void {
    this.sql.exec(`DELETE FROM idempotency_cache WHERE expires_at <= ?`, this.now());
  }

  // ---- Audit Logs ----

  public appendAuditLog(entry: AuditLogInput): void {
    this.sql.exec(
      `INSERT INTO audit_logs
         (timestamp, request_id, node_id, connector, tool, duration_ms, status, bytes_in, bytes_out)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.timestamp ?? this.now(),
      entry.request_id ?? null,
      entry.node_id ?? null,
      entry.connector ?? null,
      entry.tool ?? null,
      Math.max(0, Math.round(entry.duration_ms)),
      entry.status,
      Math.max(0, Math.round(entry.bytes_in ?? 0)),
      Math.max(0, Math.round(entry.bytes_out ?? 0))
    );
    // Keep last 10,000 rows bounded inside DO SQLite
    this.sql.exec(
      `DELETE FROM audit_logs WHERE id <= (
         SELECT id FROM audit_logs ORDER BY id DESC LIMIT 1 OFFSET 10000
       )`
    );
  }

  // ---- Persistent Job Owners (job_id -> connector_id) ----

  public recordJobOwner(jobId: string, connectorId: string): void {
    const now = this.now();
    this.sql.exec(
      `INSERT INTO job_owners (job_id, connector_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         connector_id = excluded.connector_id,
         updated_at = excluded.updated_at`,
      jobId,
      connectorId,
      now
    );
    // Keep at most 1,000 recent mappings
    this.sql.exec(
      `DELETE FROM job_owners WHERE job_id IN (
         SELECT job_id FROM job_owners ORDER BY updated_at DESC LIMIT -1 OFFSET 1000
       )`
    );
  }

  public getJobOwner(jobId: string): string | null {
    const row = this.sql
      .exec<{ connector_id: string }>(`SELECT connector_id FROM job_owners WHERE job_id = ?`, jobId)
      .toArray()[0];
    return row?.connector_id ?? null;
  }

  public listAuditLogs(limit = 50): AuditLogRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 500);
    return this.sql
      .exec<AuditLogRecord>(
        `SELECT id, timestamp, request_id, node_id, connector, tool, duration_ms, status, bytes_in, bytes_out
         FROM audit_logs
         ORDER BY id DESC
         LIMIT ?`,
        safeLimit
      )
      .toArray();
  }

  // ---- Offline Async Queue ----

  public expireOfflineQueueItems(): number {
    const now = this.now();
    const expired = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM offline_queue WHERE status = 'queued' AND expires_at <= ?`,
        now
      )
      .toArray();
    if (expired.length > 0) {
      this.sql.exec(
        `UPDATE offline_queue SET status = 'expired', updated_at = ?
         WHERE status = 'queued' AND expires_at <= ?`,
        now,
        now
      );
    }
    return expired.length;
  }

  public enqueueOfflineTask(input: {
    id?: string;
    connector_id: string;
    tool_name: string;
    args_json: string;
    request_id?: string | null;
    ttl_ms?: number;
  }): OfflineQueueItem {
    this.expireOfflineQueueItems();
    const requestId = input.request_id?.trim() || null;
    if (requestId) {
      const existing = this.sql
        .exec<OfflineQueueRow>(
          `SELECT id, connector_id, tool_name, args_json, request_id, status,
                  result_json, error_text, created_at, expires_at, updated_at
           FROM offline_queue
           WHERE connector_id = ? AND tool_name = ? AND request_id = ?
             AND status IN ('queued', 'dispatched', 'completed')
           ORDER BY created_at DESC LIMIT 1`,
          input.connector_id,
          input.tool_name,
          requestId
        )
        .toArray()[0];
      if (existing) {
        return { ...existing };
      }
    }

    const now = this.now();
    const id = input.id ?? `q_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = now + (input.ttl_ms ?? OFFLINE_QUEUE_DEFAULT_TTL_MS);
    this.sql.exec(
      `INSERT INTO offline_queue (
         id, connector_id, tool_name, args_json, request_id, status,
         result_json, error_text, created_at, expires_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?, ?)`,
      id,
      input.connector_id,
      input.tool_name,
      input.args_json,
      requestId,
      now,
      expiresAt,
      now
    );
    return this.getOfflineQueueItem(id)!;
  }

  public getOfflineQueueItem(id: string): OfflineQueueItem | null {
    this.expireOfflineQueueItems();
    const row = this.sql
      .exec<OfflineQueueRow>(
        `SELECT id, connector_id, tool_name, args_json, request_id, status,
                result_json, error_text, created_at, expires_at, updated_at
         FROM offline_queue WHERE id = ?`,
        id
      )
      .toArray()[0];
    return row ? { ...row } : null;
  }

  public listOfflineQueueItems(options?: {
    connector_id?: string;
    status?: OfflineQueueStatus;
    limit?: number;
  }): OfflineQueueItem[] {
    this.expireOfflineQueueItems();
    const limit = Math.min(Math.max(1, Math.trunc(options?.limit ?? 100)), 500);
    if (options?.connector_id && options?.status) {
      return this.sql
        .exec<OfflineQueueRow>(
          `SELECT id, connector_id, tool_name, args_json, request_id, status,
                  result_json, error_text, created_at, expires_at, updated_at
           FROM offline_queue WHERE connector_id = ? AND status = ?
           ORDER BY created_at ASC LIMIT ?`,
          options.connector_id,
          options.status,
          limit
        )
        .toArray()
        .map((r) => ({ ...r }));
    }
    if (options?.connector_id) {
      return this.sql
        .exec<OfflineQueueRow>(
          `SELECT id, connector_id, tool_name, args_json, request_id, status,
                  result_json, error_text, created_at, expires_at, updated_at
           FROM offline_queue WHERE connector_id = ?
           ORDER BY created_at DESC LIMIT ?`,
          options.connector_id,
          limit
        )
        .toArray()
        .map((r) => ({ ...r }));
    }
    if (options?.status) {
      return this.sql
        .exec<OfflineQueueRow>(
          `SELECT id, connector_id, tool_name, args_json, request_id, status,
                  result_json, error_text, created_at, expires_at, updated_at
           FROM offline_queue WHERE status = ?
           ORDER BY created_at ASC LIMIT ?`,
          options.status,
          limit
        )
        .toArray()
        .map((r) => ({ ...r }));
    }
    return this.sql
      .exec<OfflineQueueRow>(
        `SELECT id, connector_id, tool_name, args_json, request_id, status,
                result_json, error_text, created_at, expires_at, updated_at
         FROM offline_queue
         ORDER BY created_at DESC LIMIT ?`,
        limit
      )
      .toArray()
      .map((r) => ({ ...r }));
  }

  public updateOfflineQueueItem(
    id: string,
    patch: {
      status: OfflineQueueStatus;
      result_json?: string | null;
      error_text?: string | null;
    }
  ): OfflineQueueItem | null {
    const existing = this.sql
      .exec<OfflineQueueRow>(
        `SELECT id, connector_id, tool_name, args_json, request_id, status,
                result_json, error_text, created_at, expires_at, updated_at
         FROM offline_queue WHERE id = ?`,
        id
      )
      .toArray()[0];
    if (!existing) return null;
    const now = this.now();
    this.sql.exec(
      `UPDATE offline_queue
       SET status = ?, result_json = ?, error_text = ?, updated_at = ?
       WHERE id = ?`,
      patch.status,
      patch.result_json !== undefined ? patch.result_json : existing.result_json,
      patch.error_text !== undefined ? patch.error_text : existing.error_text,
      now,
      id
    );
    return this.getOfflineQueueItem(id);
  }
}
