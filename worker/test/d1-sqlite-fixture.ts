/**
 * Lightweight Cloudflare D1 test adapter backed by Node's built-in `node:sqlite`.
 *
 * Fidelity guarantees:
 * - Enforces D1's 100 bound-parameter limit per prepared statement.
 * - Executes `db.batch()` inside a real SQLite transaction (all-or-nothing rollback).
 * - Converts `node:sqlite` null-prototype rows into plain objects matching D1.
 * - Exposes batch instrumentation and an optional `onBeforeBatch` async hook so
 *   tests can deterministically interleave concurrent multi-phase `/sync` requests.
 */

import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "../src/env.ts";

export const D1_MAX_BOUND_PARAMS = 100;

export interface TimingSafeEqualGuard {
  get callCount(): number;
  resetCallCount(): void;
  restore(): void;
}

/**
 * Installs Node's native `crypto.timingSafeEqual` onto `crypto.subtle.timingSafeEqual`
 * to emulate Cloudflare Workers' native runtime API during Node test runs.
 */
export function installNodeTimingSafeEqual(): TimingSafeEqualGuard {
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (
      a: ArrayBufferView | ArrayBuffer,
      b: ArrayBufferView | ArrayBuffer,
    ) => boolean;
  };
  const previous = subtle.timingSafeEqual;
  let calls = 0;

  subtle.timingSafeEqual = (a, b) => {
    calls += 1;
    const viewA =
      a instanceof ArrayBuffer
        ? new Uint8Array(a)
        : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const viewB =
      b instanceof ArrayBuffer
        ? new Uint8Array(b)
        : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return nodeTimingSafeEqual(viewA, viewB);
  };

  return {
    get callCount() {
      return calls;
    },
    resetCallCount() {
      calls = 0;
    },
    restore() {
      if (previous === undefined) {
        delete subtle.timingSafeEqual;
      } else {
        subtle.timingSafeEqual = previous;
      }
    },
  };
}

export interface SqliteD1HookContext {
  readonly batchIndex: number;
  readonly statements: readonly { readonly sql: string; readonly params: readonly unknown[] }[];
}

export interface SqliteD1FixtureOptions {
  readonly filename?: string;
  readonly onBeforeBatch?: (ctx: SqliteD1HookContext) => Promise<void> | void;
}

function toPlainRow<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

function isQueryReturningRows(sql: string): boolean {
  const normalized = sql.trimStart().toUpperCase();
  return (
    normalized.startsWith("SELECT") ||
    normalized.startsWith("PRAGMA") ||
    normalized.startsWith("WITH") ||
    /\bRETURNING\b/i.test(sql)
  );
}

function toSqlParams(params: readonly unknown[]): SQLInputValue[] {
  if (params.length > D1_MAX_BOUND_PARAMS) {
    throw new Error(
      `D1_ERROR: too many SQL variables (${params.length} > ${D1_MAX_BOUND_PARAMS})`,
    );
  }
  return params.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new TypeError(`Unsupported D1 bind parameter type: ${typeof value}`);
  });
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly #fixture: SqliteD1Fixture;

  constructor(
    fixture: SqliteD1Fixture,
    sql: string,
    params: readonly unknown[] = [],
  ) {
    this.#fixture = fixture;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    if (values.length > D1_MAX_BOUND_PARAMS) {
      throw new Error(
        `D1_ERROR: too many SQL variables (${values.length} > ${D1_MAX_BOUND_PARAMS})`,
      );
    }
    return new SqliteD1PreparedStatement(this.#fixture, this.sql, values);
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.#fixture.executeStatement<T>(this);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const res = await this.all<Record<string, unknown>>();
    const firstRow = res.results[0];
    if (!firstRow) {
      return null;
    }
    if (colName !== undefined) {
      return (firstRow[colName] as T | undefined) ?? null;
    }
    return firstRow as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.#fixture.executeStatement<T>(this);
  }
}

export class SqliteD1Fixture implements D1Database {
  readonly raw: DatabaseSync;
  batchCallCount = 0;
  maxParamsObserved = 0;
  onBeforeBatch?: (ctx: SqliteD1HookContext) => Promise<void> | void;

  constructor(options: SqliteD1FixtureOptions = {}) {
    this.raw = new DatabaseSync(options.filename ?? ":memory:");
    this.onBeforeBatch = options.onBeforeBatch;
  }

  applyMigrationFile(filePath: string): void {
    const sql = readFileSync(filePath, "utf8");
    this.raw.exec(sql);
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this, query);
  }

  executeStatement<T = Record<string, unknown>>(
    statement: SqliteD1PreparedStatement,
  ): D1Result<T> {
    const sqlParams = toSqlParams(statement.params);
    if (sqlParams.length > this.maxParamsObserved) {
      this.maxParamsObserved = sqlParams.length;
    }
    const compiled = this.raw.prepare(statement.sql);
    if (isQueryReturningRows(statement.sql)) {
      const rows = compiled.all(...sqlParams) as Record<string, unknown>[];
      return {
        results: rows.map((row) => toPlainRow<T>(row)),
        success: true,
        meta: {
          rows_read: rows.length,
          rows_written: 0,
        },
      };
    }
    const info = compiled.run(...sqlParams);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
        rows_written: Number(info.changes),
      },
    };
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    const typed = statements.map((stmt) => {
      if (!(stmt instanceof SqliteD1PreparedStatement)) {
        throw new TypeError("SqliteD1Fixture.batch only accepts its own prepared statements");
      }
      return stmt;
    });

    this.batchCallCount += 1;
    const batchIndex = this.batchCallCount;

    if (this.onBeforeBatch) {
      await this.onBeforeBatch({
        batchIndex,
        statements: typed.map((s) => ({ sql: s.sql, params: s.params })),
      });
    }

    this.raw.exec("BEGIN");
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of typed) {
        results.push(this.executeStatement<T>(stmt));
      }
      this.raw.exec("COMMIT");
      return results;
    } catch (err) {
      this.raw.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    const start = Date.now();
    this.raw.exec(query);
    return { count: 1, duration: Date.now() - start };
  }

  close(): void {
    this.raw.close();
  }
}
