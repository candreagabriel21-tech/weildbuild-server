// WeildBuild server, composition root.
// Builds the configuration, the database access (direct or through the Laptop Bridge), the
// services, the HTTP app (API + bridge endpoints + realtime + rooms) and starts listening.
// Every failure at start-up is reported with a clear message and a non-zero exit code.

import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import http from "http";
import { loadConfig, assertSecrets } from "./core/config";
import { createLogger } from "./core/logger";
import { asyncHandler, bodyParseErrors, corsOrigin, gzipResponses } from "./core/http";
import { errors, isAppError } from "./core/errors";
import { DirectDb, type Db } from "./db/client";
import { applySchemaWithPool } from "./db/migrations";
import { TaggedCache } from "./db/cache";
import { BridgeQueue } from "./bridge/queue";
import { BridgeDb } from "./bridge/db";
import { BridgeStorage, LocalStorage } from "./bridge/storage";
import { createBridgeRouter } from "./bridge/routes";
import { buildServices, type Services } from "./services";
import { RoomManager } from "./features/gamehost/rooms";
import { attachRealtime, type RealtimeHandle } from "./features/realtime/socket";
import { authRouter } from "./features/auth";
import { usersRouter } from "./features/users";
import { friendsRouter } from "./features/friends";
import { gamesRouter } from "./features/games";
import { itemsRouter } from "./features/items";
import { notificationsRouter } from "./features/notifications";
import { bootstrapRouter } from "./features/bootstrap";
import { storageRouter } from "./features/storage";
import { instancesRouter } from "./features/instances";
import { adminRouter } from "./features/admin";
import { reportsRouter } from "./features/reports";
import { votesRouter } from "./features/votes";
import { seedAtBoot } from "./boot";

const log = createLogger("main");

export interface App {
  app: Express;
  server: http.Server;
  services: Services;
  close(): Promise<void>;
  startedAt: number;
}

export async function createApp(): Promise<App> {
  const cfg = loadConfig();
  assertSecrets();
  const startedAt = Date.now();

  // ---- database + storage ------------------------------------------------------------------
  let db: Db;
  let storage: LocalStorage | BridgeStorage;
  const cache = new TaggedCache();
  let queue: BridgeQueue | null = null;
  let backupJob: ((reason: "manual" | "scheduled") => Promise<unknown>) | undefined;

  if (cfg.useBridge) {
    queue = new BridgeQueue(cfg.bridgeJobTimeoutMs);
    db = new BridgeDb(queue);
    // First-run work (catalog, admin account) needs the database: retry whenever the computer connects.

    storage = new BridgeStorage(queue, "");
    backupJob = (reason) => queue!.enqueue({ type: "backup", reason });
  } else {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: cfg.databaseUrl, max: 10 });
    pool.on("error", (e) => log.error("database pool error", { error: e }));
    await applySchemaWithPool(pool);
    db = new DirectDb(pool);
    storage = new LocalStorage(process.env.WB_STORAGE_DIR || "wb-storage", "");
  }

  // ---- rooms + realtime push ----------------------------------------------------------------
  const rooms = new RoomManager();
  // The pusher is wired to the socket server below; before that it simply has nobody online.
  let realtime: RealtimeHandle | null = null;
  const services = buildServices({
    db,
    storage,
    rooms,
    push: {
      toUser: () => 0,
      toAll: () => 0,
      isOnline: () => false,
      disconnectUser: () => 0,
      socketCount: () => 0,
    },
  });
  services.backupJob = backupJob;

  // ---- HTTP app ------------------------------------------------------------------------------
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use("/__bridge/result", express.json({ limit: "48mb" }));
  app.use(express.json({ limit: "10mb" }));
  app.use(gzipResponses());

  if (queue) app.use("/__bridge", createBridgeRouter({ queue, cache }));

  app.get("/", healthHandler);
  app.get("/health", healthHandler);
  app.get("/version", asyncHandler(async (_req: Request, res: Response) => {
    const s = await services.settings.effective().catch(() => null);
    res.json({
      latest: s?.latestVersion || cfg.version,
      minimum: s?.minVersion || "",
      downloadUrl: s?.downloads.web || cfg.clientDownloadUrl,
      downloads: s?.downloads,
      maintenance: s?.maintenanceMode || false,
      service: "weildbuild",
      env: cfg.env,
      timestamp: new Date().toISOString(),
    });
  }));

  app.use("/api/auth", authRouter(services));
  app.use("/api/bootstrap", bootstrapRouter(services));
  app.use("/api/users", usersRouter(services));
  app.use("/api/friends", friendsRouter(services));
  app.use("/api/games", gamesRouter(services));
  app.use("/api/items", itemsRouter(services));
  app.use("/api/notifications", notificationsRouter(services));
  app.use("/api/instances", instancesRouter(services));
  app.use("/api/storage", storageRouter(services));
  app.use("/api/reports", reportsRouter(services));
  app.use("/api/votes", votesRouter(services));
  app.use("/api/admin", adminRouter(services, startedAt));

  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found", code: "not_found" });
  });
  app.use(bodyParseErrors);
  app.use((err: unknown, _req: Request, res: Response, _next: () => void) => {
    if (res.headersSent) return;
    if (isAppError(err)) {
      res.status(err.status).json(err.toJSON());
      return;
    }
    log.error("unhandled request error", { error: err instanceof Error ? err : new Error(String(err)) });
    res.status(500).json(errors.internal().toJSON());
  });

  function healthHandler(_req: Request, res: Response): void {
    const base = {
      status: "ok",
      service: "weildbuild",
      version: cfg.version,
      env: cfg.env,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      db: db.kind,
      bridge: queue ? queue.stats() : { connected: true, pending: 0, queued: 0 },
      rooms: rooms.stats(),
      sockets: realtime ? realtime.size() : 0,
      timestamp: new Date().toISOString(),
    };
    res.setHeader("Cache-Control", "no-store");
    res.json(base);
  }

  const server = http.createServer(app);
  realtime = attachRealtime(server, services);
  services.push = realtime.pusher;
  rooms.start();
  // First-run housekeeping (shop catalog, admin account). Fails soft; never blocks traffic.
  // With the bridge it is retried every time the computer (re)connects, so a laptop that was
  // off at boot does not leave the catalog empty for the day.
  const seed = (): void => {
    seedAtBoot(services).catch((e) => log.error("seeding failed (will retry when the computer connects)", { error: e instanceof Error ? e : new Error(String(e)) }));
  };
  seed();
  if (queue) queue.onConnected = seed;
  const guestSweep = setInterval(() => {
    services.users.purgeStaleGuests(24).catch(() => undefined);
  }, 3600_000);
  guestSweep.unref();

  return {
    app,
    server,
    services,
    startedAt,
    async close() {
      rooms.shutdown();
      await realtime?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      queue?.drain();
      await db.close?.();
    },
  };
}

async function main(): Promise<void> {
  try {
    const cfg = loadConfig();
    const { server } = await createApp();
    server.listen(cfg.port, () => {
      log.info(`WeildBuild server ${cfg.version} (${cfg.env}) listening on port ${cfg.port}`, { db: cfg.useBridge ? "laptop bridge" : "direct" });
    });
    const stop = (signal: string) => {
      log.info(`${signal} received, shutting down`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on("SIGTERM", () => stop("SIGTERM"));
    process.on("SIGINT", () => stop("SIGINT"));
    process.on("unhandledRejection", (e) => log.error("unhandled rejection", { error: e instanceof Error ? e : new Error(String(e)) }));
    process.on("uncaughtException", (e) => log.error("uncaught exception", { error: e }));
  } catch (e) {
    log.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}

if (require.main === module) {
  void main();
}
