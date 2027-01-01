// Run the whole platform on this computer:  npm run local
// Uses its OWN test database in .local-test/, never your real one.
import { spawn, execSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const data = join(root, ".local-test");
mkdirSync(data, { recursive: true });

const MAIN = "http://localhost:8765";
const REALTIME = "http://localhost:8766";
// Every value is set here so a .env holding real settings can't leak in.
const env = {
  ...process.env,
  NODE_ENV: "development",
  RENDER_URL: MAIN,
  USE_BRIDGE: "1",
  MAIN_SERVER_URL: MAIN,
  MAIN_PUBLIC_URL: MAIN,
  REALTIME_SERVER_URL: REALTIME,
  HOST_PUBLIC_URL: "http://localhost:8767",
  HOST_ID: "local",
  HOST_LABEL: "Local test",
  ALLOWED_ORIGINS: "http://localhost:3000",
  AUTH_SECRET: "local-testing-only-not-a-real-secret-0000",
  INTERNAL_TOKEN: "local-testing-only-token",
  USE_EMBEDDED_PG: "1",
  PG_DATA_DIR: join(data, "pgdata"),
  PG_PORT: "5455",
  PG_USER: "postgres",
  PG_PASSWORD: "localtest",
  PG_DB_NAME: "weildbuild_local",
  DATABASE_URL: "postgresql://postgres:localtest@127.0.0.1:5455/weildbuild_local",
  STORAGE_DIR: join(data, "storage"),
  WB_STATUS_PORT: "7879",
  // The bridge's self-updater must never rewrite the checkout under test.
  BRIDGE_UPDATE_CHECK: "0",
};

const children = [];
function start(name, file, extra = {}) {
  const child = spawn(process.execPath, [join(root, file)], { cwd: root, env: { ...env, ...extra }, stdio: "inherit" });
  child.on("exit", (code) => {
    if (code) console.error(`\n[local] ${name} stopped (code ${code}). Press Ctrl+C and scroll up for the reason.`);
  });
  children.push(child);
}

async function waitFor(test, what, seconds) {
  for (let i = 0; i < seconds; i++) {
    try {
      if (await test()) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${what} did not start in ${seconds} seconds`);
}

function stop() {
  for (const c of children) c.kill("SIGINT");
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  if (!existsSync(join(root, "node_modules"))) execSync("npm install", { cwd: root, stdio: "inherit" });
  execSync("npm run build", { cwd: root, stdio: "inherit" });

  start("main server", "dist/main/index.js", { PORT: "8765" });
  await waitFor(async () => (await fetch(`${MAIN}/health`)).ok, "Main server", 60);
  start("database bridge", "laptop-bridge.mjs");
  await waitFor(async () => (await (await fetch(`${MAIN}/health`)).json()).bridge.connected, "Database", 180);
  execSync("npx tsx prisma/seed.ts", { cwd: root, env, stdio: "inherit" });
  start("realtime server", "dist/realtime/index.js", { PORT: "8766" });
  start("game host", "dist/gamehost/index.js", { PORT: "8767" });

  console.log("\n[local] Servers are ready: main :8765, realtime :8766, game host :8767, bridge :7879.");
  console.log("[local] Run the web app from its own folder:");
  console.log("        NEXT_PUBLIC_API_URL=http://localhost:8765 NEXT_PUBLIC_REALTIME_URL=http://localhost:8766 npm run dev");
  console.log("        then open http://localhost:3000   (Ctrl+C here to stop the servers)\n");
} catch (e) {
  console.error("\n[local] " + e.message);
  stop();
}
