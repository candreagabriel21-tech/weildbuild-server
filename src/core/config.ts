// WeildBuild server, environment configuration.
// ONE place that reads process.env. Every other module imports `config`.
// Invalid configuration fails the process at start-up with a clear message
// instead of producing a half-working server.

export type Environment = "development" | "test" | "staging" | "production";

export interface Config {
  env: Environment;
  version: string;
  port: number;
  authSecret: string;
  internalToken: string;
  allowedOrigins: string[];
  /** The laptop bridge is used when USE_BRIDGE is "1" (Render). Otherwise the server talks to DATABASE_URL directly. */
  useBridge: boolean;
  databaseUrl: string;
  /** How long a bridge job may take before the caller gets a timeout error. */
  bridgeJobTimeoutMs: number;
  /** When set, an admin account with this name is created at boot if missing (password never overwritten). */
  adminUsername: string;
  adminPassword: string;
  clientDownloadUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envName(raw: string | undefined): Environment {
  switch (raw) {
    case "staging": return "staging";
    case "production": return "production";
    case "test": return "test";
    default: return "development";
  }
}

function loadDotEnv(file: string): void {
  // Minimal .env loader (no dependency). Values already set in the environment win.
  try {
    const fs = require("fs") as typeof import("fs");
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      if (process.env[m[1]] !== undefined) continue;
      let v = m[2];
      const hash = v.indexOf(" #");
      if (hash >= 0) v = v.slice(0, hash);
      v = v.trim().replace(/^["']|["']$/g, "");
      process.env[m[1]] = v;
    }
  } catch {
    // unreadable .env is not fatal; real environment variables still work
  }
}

let cached: Config | null = null;

export function loadConfig(): Config {
  if (cached) return cached;
  loadDotEnv(require("path").join(process.cwd(), ".env"));

  const env = envName(process.env.WB_ENV || (process.env.NODE_ENV === "production" ? "production" : undefined));
  const pkg = require("../../package.json") as { version?: string };
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || "http://localhost:3000,http://localhost:8000")
    .split(",").map((s) => s.trim()).filter(Boolean);

  cached = {
    env,
    version: pkg.version || "0.0.0",
    port: int("PORT", 8000),
    authSecret: process.env.AUTH_SECRET || "",
    internalToken: process.env.INTERNAL_TOKEN || "",
    allowedOrigins,
    useBridge: process.env.USE_BRIDGE === "1",
    databaseUrl: process.env.DATABASE_URL || "postgresql://postgres:password@127.0.0.1:5432/weildbuild",
    bridgeJobTimeoutMs: int("BRIDGE_JOB_TIMEOUT_MS", 60_000),
    adminUsername: process.env.ADMIN_USERNAME || "",
    adminPassword: process.env.ADMIN_PASSWORD || "",
    clientDownloadUrl: process.env.CLIENT_DOWNLOAD_URL || "https://weildbuild.vercel.app",
    logLevel: (process.env.LOG_LEVEL as Config["logLevel"]) || "info",
  };
  return cached;
}

/** For tests: clear the cached config so the next loadConfig() re-reads the environment. */
export function resetConfigForTests(): void {
  cached = null;
}

/** Throw a descriptive error when a secret that this deployment needs is missing. Never log secret values. */
export function assertSecrets(): void {
  const c = loadConfig();
  const missing: string[] = [];
  if (!c.authSecret) missing.push("AUTH_SECRET");
  if (c.useBridge && !c.internalToken) missing.push("INTERNAL_TOKEN");
  if (!c.useBridge && !process.env.DATABASE_URL) missing.push("DATABASE_URL");
  if (missing.length) {
    throw new Error(
      `Missing required configuration: ${missing.join(", ")}. ` +
      `Set ${missing.length === 1 ? "it" : "them"} in the environment (or .env) and start the server again.`
    );
  }
  if (c.authSecret.length < 32) {
    throw new Error("AUTH_SECRET is too short (needs at least 32 characters). Generate one with: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"");
  }
}
