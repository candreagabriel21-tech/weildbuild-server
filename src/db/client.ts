// WeildBuild server, database access contract.
// Features and repositories only ever see the `Db` interface. There are two
// implementations, chosen at start-up and otherwise indistinguishable:
//   - DirectDb: this process talks to Postgres directly (local development, tests).
//   - BridgeDb: statements travel as jobs to the computer running the Laptop Bridge.
// A "transaction" is a list of statements executed together, all-or-nothing.

import type { Pool } from "pg";
import { errors, isAppError } from "../core/errors";

export type Row = Record<string, unknown>;

export interface QueryResult<T = Row> {
  rows: T[];
  rowCount: number;
}

export interface Statement {
  sql: string;
  params?: unknown[];
}

export interface Db {
  /** Run one SQL statement with positional parameters ($1, $2, ...). */
  query<T = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Run several statements inside ONE transaction; returns one result per statement, or nothing (rolled back). */
  tx<T = Row>(statements: Statement[]): Promise<QueryResult<T>[]>;
  /** Resolve when the database is reachable; reject (AppError 503) when it is not. */
  ping(): Promise<void>;
  /** Human-readable name for logs and /health. */
  readonly kind: "direct" | "bridge";
  /** Release connections (shutdown). Optional because a bridge needs nothing here. */
  close?(): Promise<void>;
}

/** Map a Postgres error code to a typed AppError. Unknown errors are logged by the HTTP layer. */
export function mapDbError(e: unknown): Error {
  if (isAppError(e)) return e;
  const err = e as { code?: string; message?: string };
  switch (err?.code) {
    case "23505": return errors.conflict("That already exists.", "unique_violation");
    case "23503": return errors.badRequest("This refers to something that no longer exists.", "foreign_key_violation");
    case "3D000": return errors.internal("The database has not been set up yet.");
    case "08xxx":
    case "08000":
    case "08003":
    case "08006":
    case "08001":
    case "08004":
      return errors.bridgeOffline();
    case "57014": return errors.unavailable("The database took too long to answer. Please try again.", "query_cancelled");
    case "40001": return errors.conflict("Someone else changed this at the same time. Please try again.", "serialization");
    default:
      return errors.internal();
  }
}

/** Direct connection to Postgres through a `pg` pool. */
export class DirectDb implements Db {
  readonly kind = "direct" as const;

  constructor(private readonly pool: Pool) {}

  async query<T = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    try {
      const res = await this.pool.query(sql, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    } catch (e) {
      throw mapDbError(e);
    }
  }

  async tx<T = Row>(statements: Statement[]): Promise<QueryResult<T>[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out: QueryResult<T>[] = [];
      for (const s of statements) {
        const res = await client.query(s.sql, s.params);
        out.push({ rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length });
      }
      await client.query("COMMIT");
      return out;
    } catch (e) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken; nothing to roll back
      }
      throw mapDbError(e);
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    try {
      await this.pool.query("SELECT 1");
    } catch (e) {
      throw mapDbError(e);
    }
  }

  async close(): Promise<void> {
    await this.pool.end().catch(() => undefined);
  }
}

/** In-memory Db for unit tests: each table is a Map, and only the statements a test registers are understood. */
export class MemoryDb implements Db {
  readonly kind = "direct" as const;
  tables = new Map<string, Row[]>();
  /** Registered answers: (sql, params) -> rows. Tests install what they need. */
  responders: Array<{ match: RegExp; run: (params: unknown[]) => Row[] }> = [];

  async query<T = Row>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    for (const r of this.responders) {
      if (!r.match.test(sql)) continue;
      const rows = r.run(params);
      return { rows: rows as T[], rowCount: rows.length };
    }
    throw new Error(`MemoryDb: no responder for SQL: ${sql}`);
  }

  async tx<T = Row>(statements: Statement[]): Promise<QueryResult<T>[]> {
    const out: QueryResult<T>[] = [];
    for (const s of statements) out.push(await this.query<T>(s.sql, s.params));
    return out;
  }

  async ping(): Promise<void> {}
}
