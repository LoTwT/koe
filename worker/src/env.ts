/**
 * Minimal Cloudflare Workers runtime binding interfaces for `koe-api`.
 * Kept self-contained so `worker/` typechecks strictly without requiring
 * extra packages in the root NSH `package.json`.
 */

export interface D1Meta {
  readonly changes?: number;
  readonly last_row_id?: number;
  readonly rows_read?: number;
  readonly rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  readonly results: T[];
  readonly success: boolean;
  readonly meta?: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatement[],
  ): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<{ count: number; duration: number }>;
}

export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerEnv {
  readonly DB: D1Database;
  readonly MEDIA?: R2BucketLike;
  readonly SYNC_TOKEN_PRIMARY?: string;
  readonly SYNC_TOKEN_SECONDARY?: string;
  readonly ALLOWED_ORIGINS?: string;
  readonly DEV_ALLOWED_ORIGINS?: string;
}
