// WeildBuild server, database backup (server side).
// With the Laptop Bridge the computer writes the file itself (it holds the database). When
// the server talks to Postgres directly it dumps the tables here. Both produce the same
// file: wb-storage/weildbuild-backups/<date>/backup-<time>.json.gz, restore with
// `node scripts/restore-backup.mjs <file>` (bridge/laptop/backup.mjs has the format).

import crypto from "crypto";
import zlib from "zlib";
import type { Services } from "../services";
import { errors } from "../core/errors";

const TABLES = ["users", "sessions", "items", "games", "game_worlds", "notifications", "transaction_logs", "reports", "server_settings", "vote_ideas", "vote_votes", "dms", "messages"];

function encode(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return { $date: true, v: v.toISOString() };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { $bytes: true, v: Buffer.from(v).toString("base64") };
  if (Array.isArray(v)) return v.map(encode);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = encode(x);
    return out;
  }
  return v;
}

export interface BackupResult {
  file: string;
  sha256: string;
  bytes: number;
  counts: Record<string, number>;
}

export async function runBackup(services: Services, reason: "manual" | "scheduled"): Promise<BackupResult> {
  if (services.backupJob) {
    const r = (await services.backupJob(reason)) as BackupResult;
    return r;
  }
  const tables: Record<string, unknown[]> = {};
  const columns: Record<string, Record<string, string>> = {};
  const counts: Record<string, number> = {};
  for (const table of TABLES) {
    const exists = await services.db.query("SELECT to_regclass($1) AS name", [`public.${table}`]);
    if (!exists.rows[0]?.name) continue;
    const rows = await services.db.query(`SELECT * FROM "${table}"`);
    tables[table] = rows.rows.map(encode);
    counts[table] = rows.rowCount;
    const cols = await services.db.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [table]);
    columns[table] = Object.fromEntries(cols.rows.map((c) => [String(c.column_name), String(c.data_type)]));
  }
  const payload = { format: "weildbuild-backup", version: 1, reason, createdAt: new Date().toISOString(), counts, columns, tables };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 9 });
  const sha256 = crypto.createHash("sha256").update(gz).digest("hex");
  const day = payload.createdAt.slice(0, 10);
  const time = payload.createdAt.slice(11, 19).replace(/:/g, "");
  const name = `${day}/backup-${time}.json.gz`;
  await services.storage.put("weildbuild-backups", name, gz, "application/gzip");
  return { file: `weildbuild-backups/${name}`, sha256, bytes: gz.length, counts };
}

export async function listBackups(services: Services): Promise<unknown[]> {
  try {
    return await services.storage.list("weildbuild-backups");
  } catch {
    throw errors.unavailable("Backups are not available right now.", "no_backup");
  }
}
