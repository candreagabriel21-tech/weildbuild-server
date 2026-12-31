// WeildBuild Laptop Bridge, configuration (runs on the computer).
// Reads .env next to the repository root; real environment variables win.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    const hash = v.indexOf(" #");
    if (hash >= 0) v = v.slice(0, hash);
    v = v.trim().replace(/^["']|["']$/g, "");
    if (process.env[m[1]] === undefined || process.env[m[1]] === "") process.env[m[1]] = v;
  }
}

export function loadLaptopConfig(env = process.env) {
  loadDotEnv(path.join(ROOT_DIR, ".env"));
  const int = (name, fallback) => {
    const n = Number(env[name]);
    return env[name] !== undefined && Number.isFinite(n) ? n : fallback;
  };
  return {
    rootDir: ROOT_DIR,
    renderUrl: (env.RENDER_URL || "").replace(/\/+$/, ""),
    internalToken: env.INTERNAL_TOKEN || "",
    storageDir: env.STORAGE_DIR || path.join(ROOT_DIR, "wb-storage"),
    statusPort: int("WB_STATUS_PORT", 7878),
    useEmbeddedPg: (env.USE_EMBEDDED_PG ?? "1") !== "0",
    pgDataDir: env.PG_DATA_DIR || path.join(ROOT_DIR, "pgdata"),
    pgPort: int("PG_PORT", 5433),
    pgUser: env.PG_USER || "postgres",
    pgPassword: env.PG_PASSWORD || "",
    dbName: env.PG_DB_NAME || "weildbuild",
    pollConcurrency: int("BRIDGE_POLL_CONCURRENCY", 4),
    pollIdleGapMs: int("BRIDGE_POLL_IDLE_GAP_MS", 200),
    // Backups: daily at this local hour ("" = off), keep this many files.
    backupHour: env.WB_BACKUP_HOUR === undefined ? "3" : env.WB_BACKUP_HOUR,
    backupKeep: int("WB_BACKUP_KEEP", 14),
    updateCheck: (env.BRIDGE_UPDATE_CHECK ?? "1") !== "0",
    updateIntervalHours: Number(env.BRIDGE_UPDATE_INTERVAL_HOURS || "6"),
  };
}

/** The embedded database wins unless USE_EMBEDDED_PG=0, so a stray DATABASE_URL in the environment can never hijack the bridge. */
export function databaseUrl(cfg) {
  if (!cfg.useEmbeddedPg && process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return `postgresql://${cfg.pgUser}:${encodeURIComponent(cfg.pgPassword)}@127.0.0.1:${cfg.pgPort}/${cfg.dbName}`;
}

/** Rotating file + console logger used by every laptop module. */
export function createLaptopLog(cfg) {
  const file = path.join(cfg.rootDir, "bridge-log.txt");
  const old = path.join(cfg.rootDir, "bridge-log.old.txt");
  const MAX = 2 * 1024 * 1024;
  const write = (line) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX) {
        try { fs.unlinkSync(old); } catch {}
        fs.renameSync(file, old);
      }
      fs.appendFileSync(file, line + "\n");
    } catch {}
  };
  const stamp = () => new Date().toISOString().slice(11, 19);
  return {
    info: (...a) => { const l = `[wb-bridge ${stamp()}] ${a.join(" ")}`; console.log(l); write(l); },
    warn: (...a) => { const l = `[wb-bridge ${stamp()}] ! ${a.join(" ")}`; console.warn(l); write(l); },
    error: (...a) => { const l = `[wb-bridge ${stamp()}] ✗ ${a.join(" ")}`; console.error(l); write(l); },
  };
}
