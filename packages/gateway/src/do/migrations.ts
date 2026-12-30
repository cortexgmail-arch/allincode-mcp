import { DEFAULT_LOCAL_TOOL_POLICIES } from "@allincode/shared";
import type { SqlStorageLike } from "./sql.js";

export const LATEST_SCHEMA_VERSION = 3;

interface Migration {
  version: number;
  apply(sql: SqlStorageLike, now: number): void;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    apply(sql, now) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS connectors (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL UNIQUE CHECK(prefix != '' OR type = 'tunnel_node'),
          type TEXT NOT NULL CHECK(type IN ('remote_http_mcp', 'tunnel_node')),
          endpoint_url TEXT NOT NULL,
          encrypted_auth_json TEXT NOT NULL,
          token_hint TEXT NOT NULL,
          key_version INTEGER NOT NULL DEFAULT 1,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
          read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0, 1)),
          read_only_overrides_json TEXT NOT NULL DEFAULT '{}',
          cached_tools_json TEXT,
          last_seen_at INTEGER,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS local_tool_policies (
          tool_key TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
          auto_ai_detect INTEGER NOT NULL DEFAULT 0 CHECK(auto_ai_detect IN (0, 1)),
          ai_locked INTEGER NOT NULL DEFAULT 0 CHECK(ai_locked IN (0, 1)),
          updated_at INTEGER NOT NULL
        );
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS scratchpad (
          key TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER
        );
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS idempotency_cache (
          scope_key TEXT PRIMARY KEY,
          args_sha256 TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);

      sql.exec(`
        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp INTEGER NOT NULL,
          request_id TEXT,
          node_id TEXT,
          connector TEXT,
          tool TEXT,
          duration_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          bytes_in INTEGER NOT NULL DEFAULT 0,
          bytes_out INTEGER NOT NULL DEFAULT 0
        );
      `);

      for (const seed of DEFAULT_LOCAL_TOOL_POLICIES) {
        sql.exec(
          `INSERT OR IGNORE INTO local_tool_policies (tool_key, enabled, auto_ai_detect, ai_locked, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          seed.tool_key,
          seed.enabled ? 1 : 0,
          seed.auto_ai_detect ? 1 : 0,
          seed.ai_locked ? 1 : 0,
          now
        );
      }

      const defaultSettings: ReadonlyArray<readonly [string, string]> = [
        ["kill_switch", "0"],
        ["active_key_version", "1"],
        ["default_runtime", "docker"]
      ];
      for (const [key, value] of defaultSettings) {
        sql.exec(
          `INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)`,
          key,
          value,
          now
        );
      }
    }
  },
  {
    version: 2,
    apply(sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS offline_queue (
          id TEXT PRIMARY KEY,
          connector_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          args_json TEXT NOT NULL,
          request_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('queued', 'dispatched', 'completed', 'failed', 'expired')),
          result_json TEXT,
          error_text TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }
  },
  {
    version: 3,
    apply(sql) {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS job_owners (
          job_id TEXT PRIMARY KEY,
          connector_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    }
  }
];

function getCurrentSchemaVersion(sql: SqlStorageLike): number {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const rows = sql
    .exec<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, "schema_version")
    .toArray();
  const raw = rows[0]?.value;
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Runs all pending schema migrations idempotently against DO SQLite storage.
 */
export function runMigrations(sql: SqlStorageLike, now: number = Date.now()): number {
  const currentVersion = getCurrentSchemaVersion(sql);
  let appliedVersion = currentVersion;

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) {
      continue;
    }
    migration.apply(sql, now);
    sql.exec(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      "schema_version",
      String(migration.version),
      now
    );
    appliedVersion = migration.version;
  }

  return appliedVersion;
}
