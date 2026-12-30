import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqlCursorLike, SqlStorageLike } from "../../src/do/sql.js";
import { GatewayStateDO } from "../../src/do/gateway-state-do.js";
import type { Env } from "../../src/types.js";

class NodeSqliteCursor<T extends Record<string, unknown>> implements SqlCursorLike<T> {
  private readonly rows: T[];

  constructor(rows: T[]) {
    this.rows = rows;
  }

  public toArray(): T[] {
    return this.rows;
  }

  public one(): T {
    if (this.rows.length === 0) {
      throw new Error("Expected one row from SQL query, got zero.");
    }
    return this.rows[0]!;
  }

  public [Symbol.iterator](): IterableIterator<T> {
    return this.rows[Symbol.iterator]();
  }
}

export class FakeSqlStorage implements SqlStorageLike {
  public readonly db: DatabaseSync;

  constructor() {
    this.db = new DatabaseSync(":memory:");
  }

  public exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): SqlCursorLike<T> {
    const sqlBindings = bindings as SQLInputValue[];
    const trimmed = query.trim();
    const isReader =
      /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);

    if (sqlBindings.length === 0 && !isReader) {
      this.db.exec(trimmed);
      return new NodeSqliteCursor<T>([]);
    }

    const stmt = this.db.prepare(trimmed);
    if (isReader) {
      const rows = stmt.all(...sqlBindings) as T[];
      return new NodeSqliteCursor<T>(rows);
    }
    stmt.run(...sqlBindings);
    return new NodeSqliteCursor<T>([]);
  }

  public listTables(): string[] {
    return this.exec<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`
    )
      .toArray()
      .map((row) => row.name);
  }

  public close(): void {
    this.db.close();
  }
}

export function generateBase64Key(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export interface TestGatewayHarness {
  env: Env;
  sql: FakeSqlStorage;
  doInstance: GatewayStateDO;
  close(): void;
}

export function createTestGatewayHarness(overrides?: Partial<Omit<Env, "GATEWAY_STATE">>): TestGatewayHarness {
  const sql = new FakeSqlStorage();
  const env: Env = {
    MASTER_KEY: overrides?.MASTER_KEY ?? generateBase64Key(),
    ...(overrides?.PREVIOUS_MASTER_KEY !== undefined
      ? { PREVIOUS_MASTER_KEY: overrides.PREVIOUS_MASTER_KEY }
      : {}),
    MCP_CLIENT_TOKEN: overrides?.MCP_CLIENT_TOKEN ?? "test-mcp-client-token-9f8e7d6c",
    ...(overrides?.NODE_BRIDGE_TOKEN !== undefined
      ? { NODE_BRIDGE_TOKEN: overrides.NODE_BRIDGE_TOKEN }
      : {}),
    ...(overrides?.ADMIN_SECRET_PATH !== undefined
      ? { ADMIN_SECRET_PATH: overrides.ADMIN_SECRET_PATH }
      : {}),
    ...(overrides?.ADMIN_PASSWORD !== undefined
      ? { ADMIN_PASSWORD: overrides.ADMIN_PASSWORD }
      : {}),
    ...(overrides?.CF_ACCESS_ENABLED !== undefined
      ? { CF_ACCESS_ENABLED: overrides.CF_ACCESS_ENABLED }
      : {}),
    ...(overrides?.ALLOW_LOOPBACK_DEV !== undefined
      ? { ALLOW_LOOPBACK_DEV: overrides.ALLOW_LOOPBACK_DEV }
      : {}),
    GATEWAY_STATE: {} as DurableObjectNamespace
  };

  const fakeCtx = {
    storage: { sql }
  } as unknown as DurableObjectState;

  const doInstance = new GatewayStateDO(fakeCtx, env);

  const fakeNamespace = {
    idFromName(name: string) {
      return { toString: () => name } as DurableObjectId;
    },
    get(_id: DurableObjectId) {
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init);
          return doInstance.fetch(req);
        }
      } as DurableObjectStub;
    }
  } as unknown as DurableObjectNamespace;

  env.GATEWAY_STATE = fakeNamespace;

  return {
    env,
    sql,
    doInstance,
    close() {
      sql.close();
    }
  };
}
