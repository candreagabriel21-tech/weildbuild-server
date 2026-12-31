// WeildBuild Laptop Bridge, job execution (runs on the computer).
// One function per job type. Every job runs to completion or returns a structured error;
// the poll loop never crashes on a bad job.

import { runBackup, listBackups } from "./backup.mjs";

export function encodeValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return { $date: true, v: Number.isNaN(value.getTime()) ? null : value.toISOString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { $bytes: true, v: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") return { $bigint: true, v: value.toString() };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeValue(v);
    return out;
  }
  return value;
}

export function decodeValue(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(decodeValue);
  if (typeof value === "object") {
    if (value.$date === true) return typeof value.v === "string" ? new Date(value.v) : null;
    if (value.$bytes === true) return Buffer.from(String(value.v ?? ""), "base64");
    if (value.$bigint === true) return BigInt(String(value.v ?? "0"));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeValue(v);
    return out;
  }
  return value;
}

function result(res) {
  return { rows: res.rows.map((r) => encodeValue(r)), rowCount: res.rowCount ?? res.rows.length };
}

const MAX_STATEMENTS_PER_TX = 50;

export function createJobRunner({ pool, storage, log, backupKeep }) {
  async function run(job) {
    switch (job.type) {
      case "ping":
        await pool.query("SELECT 1");
        return { pong: true, at: new Date().toISOString() };

      case "query": {
        const res = await pool.query(job.sql, (job.params || []).map(decodeValue));
        return result(res);
      }

      case "tx": {
        if (!Array.isArray(job.statements) || job.statements.length === 0) throw new Error("tx needs statements");
        if (job.statements.length > MAX_STATEMENTS_PER_TX) throw new Error("tx has too many statements");
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const out = [];
          for (const s of job.statements) {
            out.push(result(await client.query(s.sql, (s.params || []).map(decodeValue))));
          }
          await client.query("COMMIT");
          return out;
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      }

      case "storage.put":
        return storage.put(job);
      case "storage.get":
        return storage.get(job);
      case "storage.list":
        return storage.list(job);
      case "storage.delete":
        return storage.delete(job);
      case "backup":
        return runBackup({ pool, storageDir: storage.dir, keep: backupKeep, reason: job.reason, log });
      case "backup.list":
        return listBackups(storage.dir);

      default:
        throw new Error(`unknown job type ${job?.type}`);
    }
  }

  /** Execute and always answer in the wire shape { id, ok, data | code+error }. */
  return async function execute(envelope) {
    const started = Date.now();
    try {
      const data = await run(envelope.job);
      if (envelope.job.type !== "ping") log.info(`job ${envelope.job.type} ok in ${Date.now() - started} ms`);
      return { id: envelope.id, ok: true, data };
    } catch (e) {
      const code = typeof e?.code === "string" ? e.code : "bridge_error";
      log.warn(`job ${envelope.job?.type} failed: ${String(e?.message || e).split("\n")[0]}`);
      return { id: envelope.id, ok: false, code, error: String(e?.message || e) };
    }
  };
}
