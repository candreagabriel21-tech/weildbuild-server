// Put a database backup back. Usage:  node scripts/restore-backup.mjs <backup-file.json.gz>
// Reads the database connection from .env exactly like the bridge (embedded Postgres).
// The whole restore is ONE transaction: either every table is replaced or nothing changes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadLaptopConfig, databaseUrl } from "../bridge/laptop/config.mjs";
import { restoreBackup, readBackup } from "../bridge/laptop/backup.mjs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error("Usage: node scripts/restore-backup.mjs <backup-file.json.gz>");
  console.error("Backups live in wb-storage/weildbuild-backups/<date>/.");
  process.exit(1);
}
const payload = readBackup(file);
console.log(`Backup from ${payload.createdAt} (${payload.reason}):`);
for (const [t, n] of Object.entries(payload.counts)) console.log(`  ${t}: ${n} rows`);
const cfg = loadLaptopConfig();
const pool = new pg.Pool({ connectionString: databaseUrl(cfg), max: 1 });
try {
  await restoreBackup(pool, file, console.log);
  console.log("Restore complete.");
} finally {
  await pool.end();
}
