// WeildBuild Shared, environment config
import dotenv from "dotenv";

// Load .env for local dev (Render injects env vars directly)
dotenv.config();

// v1.4.6: SINGLE source of truth for the version every /health endpoint
// reports. The health handlers used to hardcode "1.4.4" and kept lying
// after package.json was bumped to 1.4.5 - a fully deployed production
// server still LOOKED like the old version (a very confusing debugging
// session). Runtime require (not import) because package.json lives
// outside tsc's rootDir.
const pkg = require("../../package.json") as { version: string };
export const SERVER_VERSION: string = pkg.version || "0.0.0";

export const config = {
  // Ports (Render assigns PORT; these are local-dev defaults)
  mainPort: parseInt(process.env.PORT || "8000", 10),
  realtimePort: parseInt(process.env.PORT || "3003", 10),
  gamehostPort: parseInt(process.env.PORT || "3004", 10),

  // Auth (REQUIRED)
  authSecret: process.env.AUTH_SECRET || "",
  internalToken: process.env.INTERNAL_TOKEN || "",

  // CORS
  allowedOrigins: (process.env.ALLOWED_ORIGINS ||
    "http://localhost:3000,http://localhost:8000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  // Storage lives on the laptop behind the bridge; the only setting kept
  // here is the name of the folder the item assets are served from.
  b2: {
    assetsBucket: process.env.B2_ASSETS_BUCKET || "weildbuild",
  },

  // Client version gate
  // One version exists: package.json "version". The gate is neutral by
  // default (no minimum); the Admin CTRL app or the env vars can set one.
  client: {
    latestVersion: process.env.CLIENT_LATEST_VERSION || pkg.version,
    minVersion: process.env.CLIENT_MIN_VERSION || "",
    downloadUrl: process.env.CLIENT_DOWNLOAD_URL || "https://weildbuild.vercel.app",
  },

  // Game host
  host: {
    mainServerUrl: (process.env.MAIN_SERVER_URL || "http://localhost:8000").replace(/\/$/, ""),
    publicUrl: (process.env.HOST_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "http://localhost:3004").replace(/\/$/, ""),
    id: process.env.HOST_ID || "server-1",
    label: process.env.HOST_LABEL || "Server 1",
    priority: parseInt(process.env.HOST_PRIORITY || "1", 10),
    maxInstances: parseInt(process.env.MAX_INSTANCES_PER_HOST || "6", 10),
    maxPlayersPerInstance: parseInt(process.env.MAX_PLAYERS_PER_INSTANCE || "10", 10),
    emptyGraceMs: parseInt(process.env.EMPTY_GRACE_MS || "20000", 10),
    heartbeatIntervalMs: parseInt(process.env.HEARTBEAT_INTERVAL_MS || "15000", 10),
  },

  // Realtime (v1.4.7: Main pushes moderation events to Realtime so a
  //    warn/ban reaches the player's open socket INSTANTLY, the client
  // shows the pop-up the moment it happens, no polling delay)
  realtimeUrl: (process.env.REALTIME_SERVER_URL || "http://localhost:3003").replace(/\/$/, ""),
};

export function assertSecrets(serviceName: string): void {
  const problems: string[] = [];
  if (!config.authSecret) problems.push("AUTH_SECRET is not set");
  if (problems.length > 0) {
    console.error(`\n[${serviceName}] ✗ Missing required environment variables:`);
    for (const p of problems) console.error(`    - ${p}`);
    console.error(`  See .env.example for the full list.\n`);
    // Don't crash realtime/gamehost if they can still run, but main MUST have it.
    if (serviceName === "main") process.exit(1);
  }
}
