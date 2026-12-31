// WeildBuild Laptop Bridge, database backups (runs on the computer).
// A backup is ONE gzip'd JSON file with every row of every table, taken inside a
// read-only repeatable-read transaction so the tables are consistent with each other.
// Files live in wb-storage/weildbuild-backups/<date>/backup-<time>.json.gz and carry a
// sha256. `node scripts/restore-backup.mjs <file>` puts one back.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const BACKUP_TABLES = [
  "users", "sessions", "items", "games", "game_worlds", "notifications", "transaction_logs",
  "reports", "server_settings", "vote_ideas", "vote_votes", "dms", "messages",
];

function encode(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return { $date: true, v: value.toISOString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { $bytes: true, v: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(encode);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encode(v);
    return out;
  }
  return value;
}

function backupDir(storageDir) {
  return path.join(storageDir, "weildbuild-backups");
}

/** Column name -> data type for one table (so a restore can format every literal correctly). */
async function columnTypes(client, table) {
  const res = await client.query(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
    [table]
  );
  return Object.fromEntries(res.rows.map((r) => [r.column_name, r.data_type]));
}

export async function runBackup({ pool, storageDir, keep, reason, log }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = {};
    const columns = {};
    const counts = {};
    for (const table of BACKUP_TABLES) {
      const exists = await client.query("SELECT to_regclass($1) AS name", [`public.${table}`]);
      if (!exists.rows[0].name) continue;
      const res = await client.query(`SELECT * FROM "${table}"`);
      tables[table] = res.rows.map(encode);
      columns[table] = await columnTypes(client, table);
      counts[table] = res.rowCount;
    }
    await client.query("COMMIT");
    const payload = { format: "weildbuild-backup", version: 1, reason, createdAt: new Date().toISOString(), counts, columns, tables };
    const json = Buffer.from(JSON.stringify(payload), "utf8");
    const gz = zlib.gzipSync(json, { level: 9 });
    const sha = crypto.createHash("sha256").update(gz).digest("hex");
    const day = payload.createdAt.slice(0, 10);
    const time = payload.createdAt.slice(11, 19).replace(/:/g, "");
    const dir = path.join(backupDir(storageDir), day);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `backup-${time}.json.gz`);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, file);
    fs.writeFileSync(`${file}.sha256`, `${sha}  ${path.basename(file)}\n`);
    prune(storageDir, keep);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    log.info(`backup written (${reason}): ${path.relative(storageDir, file)} (${total} rows, ${gz.length} bytes)`);
    return { file: path.relative(storageDir, file).split(path.sep).join("/"), sha256: sha, bytes: gz.length, counts };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export function listBackups(storageDir) {
  const root = backupDir(storageDir);
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const day of fs.readdirSync(root).sort().reverse()) {
    const dir = path.join(root, day);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir).sort().reverse()) {
      if (!name.endsWith(".json.gz")) continue;
      const full = path.join(dir, name);
      out.push({ key: `weildbuild-backups/${day}/${name}`, bytes: fs.statSync(full).size, modifiedAt: fs.statSync(full).mtime.toISOString() });
    }
  }
  return out;
}

/** Keep only the newest `keep` backup files. */
export function prune(storageDir, keep) {
  const all = listBackups(storageDir);
  let removed = 0;
  for (const old of all.slice(Math.max(1, keep))) {
    const full = path.join(storageDir, ...old.key.split("/"));
    try {
      fs.unlinkSync(full);
      fs.unlinkSync(`${full}.sha256`);
      removed++;
    } catch {}
  }
  return removed;
}

/** Read a backup file back into its payload object. */
export function readBackup(file) {
  const gz = fs.readFileSync(file);
  const json = zlib.gunzipSync(gz);
  const payload = JSON.parse(json.toString("utf8"));
  if (payload.format !== "weildbuild-backup" || !payload.tables) throw new Error("not a WeildBuild backup file");
  return payload;
}

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** Format one value as a SQL literal for a column of `type` (Postgres data_type name). */
export function sqlLiteral(value, type) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object" && value.$date === true) return quote(value.v);
  if (typeof value === "object" && value.$bytes === true) return `'\\x${Buffer.from(String(value.v), "base64").toString("hex")}'::bytea`;
  if (type === "ARRAY") {
    const items = (Array.isArray(value) ? value : []).map((v) => `"${String(v ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    return quote(`{${items.join(",")}}`);
  }
  if (type === "jsonb" || type === "json") return `${quote(JSON.stringify(value ?? null))}::jsonb`;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return quote(value);
}

/** Restore a backup into the database (replaces the content of every table in the file). Runs in ONE transaction. */
export async function restoreBackup(pool, file, log = console.log) {
  const payload = readBackup(file);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [table, rows] of Object.entries(payload.tables)) {
      if (!BACKUP_TABLES.includes(table)) continue;
      const types = payload.columns?.[table] || {};
      await client.query(`TRUNCATE "${table}"`);
      for (const row of rows) {
        const cols = Object.keys(row);
        const names = cols.map((c) => `"${c}"`).join(", ");
        const values = cols.map((c) => sqlLiteral(row[c], types[c])).join(", ");
        await client.query(`INSERT INTO "${table}" (${names}) VALUES (${values})`);
      }
      log(`restored ${rows.length} row(s) into ${table}`);
    }
    await client.query("COMMIT");
    return payload.counts;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
