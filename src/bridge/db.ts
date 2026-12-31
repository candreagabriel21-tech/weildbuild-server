// WeildBuild Laptop Bridge, database access over the queue (Render side).
// Implements the same `Db` contract as DirectDb; each call becomes one job for the computer.

import { type Db, type QueryResult, type Row, type Statement } from "../db/client";
import { mapDbError } from "../db/client";
import type { BridgeQueue } from "./queue";
import { decodeValue, encodeValue } from "./transport";

export class BridgeDb implements Db {
  readonly kind = "bridge" as const;

  constructor(private readonly queue: BridgeQueue) {}

  async query<T = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    try {
      const data = (await this.queue.enqueue({ type: "query", sql, params: (params || []).map(encodeValue) })) as
        | { rows: unknown[]; rowCount: number }
        | undefined;
      return { rows: (data?.rows || []).map((r) => decodeValue(r) as T), rowCount: data?.rowCount ?? 0 };
    } catch (e) {
      throw mapDbError(e);
    }
  }

  async tx<T = Row>(statements: Statement[]): Promise<QueryResult<T>[]> {
    try {
      const data = (await this.queue.enqueue({
        type: "tx",
        statements: statements.map((s) => ({ sql: s.sql, params: (s.params || []).map(encodeValue) })),
      })) as Array<{ rows: unknown[]; rowCount: number }> | undefined;
      return (data || []).map((r) => ({ rows: (r.rows || []).map((x) => decodeValue(x) as T), rowCount: r.rowCount ?? 0 }));
    } catch (e) {
      throw mapDbError(e);
    }
  }

  async ping(): Promise<void> {
    try {
      await this.queue.enqueue({ type: "ping" });
    } catch (e) {
      throw mapDbError(e);
    }
  }
}
