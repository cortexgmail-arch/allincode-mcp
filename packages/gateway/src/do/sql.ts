export interface SqlCursorLike<T> {
  toArray(): T[];
  one(): T;
  [Symbol.iterator](): IterableIterator<T>;
}

/**
 * Minimal subset of Cloudflare Durable Object `SqlStorage` used by `GatewayStore`.
 * Compatible with both Cloudflare `ctx.storage.sql` and a `node:sqlite` test adapter.
 */
export interface SqlStorageLike {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): SqlCursorLike<T>;
}
