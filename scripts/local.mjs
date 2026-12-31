// Local stack for development: an embedded Postgres + the server in direct mode.
// Usage: node scripts/local.mjs   (then open http://localhost:8000/health; Ctrl+C stops everything)
import EmbeddedPostgres from "embedded-postgres";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, ".local-test");
fs.mkdirSync(dir, { recursive: true });
const port = Number(process.env.PORT || 8000);
const pgPort = Number(process.env.PG_PORT || 5432);

const eps = new EmbeddedPostgres({ databaseDir: path.join(dir, "pg"), port: pgPort, user: "postgres", password: "local", persistent: true, postgresFlags: ["-c", "listen_addresses=127.0.0.1"], onLog: () => {}, onError: () => {} });
if (!fs.existsSync(path.join(dir, "pg", "PG_VERSION"))) await eps.initialise();
await eps.start();
try { await eps.createDatabase("weildbuild"); } catch {}
console.log(`local Postgres on 127.0.0.1:${pgPort}`);

const env = {
  ...process.env,
  WB_ENV: "development",
  PORT: String(port),
  AUTH_SECRET: "local-development-secret-local-development-secret",
  DATABASE_URL: `postgresql://postgres:local@127.0.0.1:${pgPort}/weildbuild`,
  WB_STORAGE_DIR: path.join(dir, "storage"),
  USE_BRIDGE: "",
  ADMIN_USERNAME: process.env.ADMIN_USERNAME || "admin_local",
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || "local-admin-password",
  LOG_LEVEL: process.env.LOG_LEVEL || "info",
};
const server = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], { cwd: root, env, stdio: "inherit" });
const stop = async () => { server.kill(); await eps.stop().catch(() => {}); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("exit", (code) => { eps.stop().catch(() => {}); process.exit(code ?? 0); });
