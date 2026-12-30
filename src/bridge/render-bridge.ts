// WeildBuild Bridge, Render side (v1.3.0)
// The Render end of the laptop pull-bridge.
//
//   - createBridgePrisma(): the Proxy every route uses as `prisma`.
//     Each call is either served by the FAST STORE (see
//     fast-store.ts: journaled on Render, flushed + verified in the
//     background) or queued as a job for the laptop, exactly as
//     before.
//   - /__bridge/poll    the laptop pulls the next job(s) (long poll)
//   - /__bridge/result  the laptop pushes a job result back
//   - /__bridge/status  public health numbers
//   - /__bridge/view/reset  forget the fast store's cached rows
//     (token protected; the laptop's db console calls it after a
//     direct SQL change)
//
// Transport (v1.3.0): when the laptop sends Accept-Encoding: gzip
// the poll response is gzipped; results may arrive gzipped too
// (express.json inflates them). The laptop advertises what it
// understands in the x-wb-cap header ("tx,gzip"), so an older
// laptop keeps working unchanged.
//
// Security (unchanged from v1.11):
//   - INTERNAL_TOKEN via the x-internal-token header (preferred) or
//     the ?token= query (legacy laptop). An unset token fails closed.
//   - /__bridge/status is unauthenticated (no secrets in it).
//   - storage.put buckets are allowlisted here AND on the laptop.

import { Router } from "express";
import crypto from "crypto";
import zlib from "zlib";
import { toTransportSafe, reviveTransport } from "./transport";
import { initFastStore, fastStoreHandle, fastStoreStatus, flushAll as fastStoreFlush, resetView, warmUp as fastStoreWarmUp, type FsOp } from "./fast-store";

const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
// A slow storage.put (a multi-MB world on a cold laptop disk) needs room.
const JOB_TIMEOUT_MS = parseInt(process.env.BRIDGE_JOB_TIMEOUT_MS || "60000", 10);
// One long-poll covers the laptop's full 30 s poll timeout window.
const POLL_HOLD_MS = parseInt(process.env.BRIDGE_POLL_HOLD_MS || "30000", 10);
const POLL_BATCH_MAX = parseInt(process.env.BRIDGE_POLL_BATCH_MAX || "5", 10);
const RESULT_MAX_BYTES = 32 * 1024 * 1024; // a db.tx read-back can carry several rows
const GZIP_MIN_BYTES = 1024;
const BARRIER_TIMEOUT_MS = 30_000;
let lastPollAt = 0;
const laptopCaps = new Set<string>();

const ALLOWED_BUCKETS = new Set([
  "weildbuild", "weildbuild-gamefiles", "weildbuild-reports", "weildbuild-backups",
]);

interface PendingEntry {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}
export interface BridgeJob {
  jobId: string;
  type: "db" | "db.tx" | "storage.put" | "storage.get";
  model?: string;
  op?: string;
  args?: unknown;
  ops?: FsOp[];
  verify?: Array<{ model: string; pk: string; key: string }>;
  bucket?: string;
  key?: string;
  bodyB64?: string;
  contentType?: string;
  sha256?: string;
}

const pending = new Map<string, PendingEntry>();
const queue: BridgeJob[] = [];
let waiters: (() => void)[] = [];

export function enqueueBridgeJob(job: Omit<BridgeJob, "jobId">): Promise<unknown> {
  // RENDER NEVER WAITS FOR THE LAPTOP to boot. Bind the port, answer
  // requests, let the laptop dial in when it can.
  if (!isBridgeConnected()) {
    return Promise.reject(new Error("bridge offline - laptop not connected (fast-fail)"));
  }
  if (job.type === "storage.put" && job.bucket && !ALLOWED_BUCKETS.has(job.bucket)) {
    return Promise.reject(new Error(`bridge rejects unknown bucket ${job.bucket}`));
  }
  const jobId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(jobId)) reject(new Error("bridge job timed out - laptop offline or slow?"));
    }, JOB_TIMEOUT_MS);
    pending.set(jobId, { resolve, reject, timer });
    queue.push({ ...job, jobId } as BridgeJob);
    waiters.shift()?.(); // wake one long-poll waiter
  });
}

export function isBridgeConnected(): boolean {
  return lastPollAt > 0 && Date.now() - lastPollAt < 60000;
}

initFastStore({
  enqueue: enqueueBridgeJob,
  isConnected: isBridgeConnected,
  caps: () => laptopCaps,
});

/** Raw SQL / unknown $ methods may touch any table: flush the fast store first so the laptop is current. */
async function enqueueRaw(job: Omit<BridgeJob, "jobId">): Promise<unknown> {
  await fastStoreFlush(BARRIER_TIMEOUT_MS);
  return enqueueBridgeJob(job);
}

// The Proxy that turns `prisma.<model>.<op>(args)` into either a
// fast-store answer or a queued RPC job. ZERO changes to callers.
export function createBridgePrisma(): unknown {
  return new Proxy({}, {
    get(_t, key) {
      const k = String(key);
      if (k.startsWith("$")) {
        if (k === "$executeRaw" || k === "$queryRaw") {
          return (...args: unknown[]) => {
            let sql: string, params: unknown[];
            if (Array.isArray(args[0]) && Object.prototype.hasOwnProperty.call(args[0], "raw")) {
              const strings = args[0] as string[];
              params = args.slice(1);
              sql = strings.map((s, i) => s + (i < params.length ? `$${i + 1}` : "")).join("");
            } else {
              sql = args[0] as string;
              params = args.slice(1);
            }
            return enqueueRaw({ type: "db", model: "$", op: k.replace("$", ""), args: { sql, params } });
          };
        }
        if (k === "$disconnect" || k === "$connect") return () => Promise.resolve();
        return (args: unknown) => enqueueRaw({ type: "db", model: "$", op: k.replace("$", ""), args });
      }
      return new Proxy({}, {
        get(_t, op) {
          const opName = String(op);
          if (typeof op === "symbol" || opName === "then") return undefined;
          return (args: unknown) => {
            const fast = fastStoreHandle(k, opName, args);
            if (fast) return fast;
            return enqueueBridgeJob({ type: "db", model: k, op: opName, args });
          };
        },
      });
    },
  });
}

// Storage shim - same surface the routes import from src/b2/b2.ts.
function guessContentType(key: string): string {
  const ext = key.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "mp3": return "audio/mpeg";
    case "wav": return "audio/wav";
    case "ogg": return "audio/ogg";
    case "json": return "application/json";
    default: return "application/octet-stream";
  }
}

function base64ToWebStream(b64: string): ReadableStream<Uint8Array> {
  const buf = Buffer.from(b64, "base64");
  return new ReadableStream<Uint8Array>({ start(c) { c.enqueue(buf); c.close(); } });
}

/** In-memory cache for the small static assets every client fetches (item images). */
const ASSET_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ASSET_CACHE_MAX = 500;
const assetCache = new Map<string, { at: number; r: { bodyB64: string; contentLength: number; contentType: string } }>();

export const bridgeB2 = {
  isB2Configured: () => true,

  uploadObject(bucket: string, key: string, body: Buffer | string, contentType = "application/octet-stream") {
    const buf = Buffer.from(body);
    return enqueueBridgeJob({
      type: "storage.put", bucket, key, contentType,
      bodyB64: buf.toString("base64"),
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    }).then(() => ({ key }));
  },

  uploadBackup(filename: string, data: object): Promise<{ key?: string; error?: string }> {
    const key = `backups/${new Date().toISOString().slice(0, 10)}/${filename}`;
    return enqueueBridgeJob({
      type: "storage.put",
      bucket: process.env.B2_BACKUPS_BUCKET || "weildbuild-backups",
      key,
      bodyB64: Buffer.from(JSON.stringify(data, null, 2)).toString("base64"),
      contentType: "application/json",
      sha256: crypto.createHash("sha256").update(Buffer.from(JSON.stringify(data, null, 2))).digest("hex"),
    })
      .then(() => ({ key }))
      .catch((e: Error) => { console.error("[bridge] uploadBackup error:", e.message); return { error: e.message }; });
  },

  uploadReportAttachment(reportId: string, filename: string, base64Data: string): Promise<{ key?: string; error?: string }> {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
    const key = `reports/${reportId}/${safeName}`;
    let sha256: string | undefined;
    try { sha256 = crypto.createHash("sha256").update(Buffer.from(base64Data, "base64")).digest("hex"); } catch {}
    return enqueueBridgeJob({
      type: "storage.put",
      bucket: process.env.B2_REPORTS_BUCKET || "weildbuild-reports",
      key, bodyB64: base64Data, sha256,
    })
      .then(() => ({ key }))
      .catch((e: Error) => { console.error("[bridge] uploadReportAttachment error:", e.message); return { error: e.message }; });
  },

  async getObject(bucket: string, key: string) {
    // Item images never change: serve them from memory after the first fetch.
    const cacheable = bucket === (process.env.B2_ASSETS_BUCKET || "weildbuild") && key.startsWith("items/");
    const hit = cacheable ? assetCache.get(key) : undefined;
    if (hit && Date.now() - hit.at < ASSET_CACHE_TTL_MS) {
      const r = hit.r;
      return { stream: base64ToWebStream(r.bodyB64), contentType: r.contentType, contentLength: r.contentLength };
    }
    const r = (await enqueueBridgeJob({ type: "storage.get", bucket, key })) as any;
    if (!r) return null;
    const out = { stream: base64ToWebStream(r.bodyB64), contentType: r.contentType || guessContentType(key), contentLength: r.contentLength };
    if (cacheable && r.bodyB64.length < 2_000_000) {
      if (assetCache.size >= ASSET_CACHE_MAX) assetCache.delete(assetCache.keys().next().value as string);
      assetCache.set(key, { at: Date.now(), r: { bodyB64: r.bodyB64, contentLength: r.contentLength, contentType: out.contentType } });
    }
    return out;
  },
};

// Token check: accept EITHER the header OR the query string.
function tokenOk(req: any): boolean {
  if (!INTERNAL_TOKEN) return false;
  const header = req.headers["x-internal-token"];
  if (typeof header === "string" && header === INTERNAL_TOKEN) return true;
  const q = req.query?.token;
  return typeof q === "string" && q === INTERNAL_TOKEN;
}

function acceptsGzip(req: any): boolean {
  return /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
}

/** Send JSON, gzipped when the caller accepts it and it is worth it. */
function sendJson(req: any, res: any, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  if (buf.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
    const gz = zlib.gzipSync(buf, { level: buf.length > 512 * 1024 ? 1 : 6 });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Vary": "Accept-Encoding", "Cache-Control": "no-store" });
    res.end(gz);
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(buf);
}

// Express routes - mount with:  app.use("/__bridge", bridgeRouter);
// Must be mounted AFTER app.use(express.json(...)) so /result
// gets a parsed body.
export const bridgeRouter = Router();

// GET /__bridge/poll - laptop pulls the next job(s), held <= POLL_HOLD_MS.
bridgeRouter.get("/poll", (req, res) => {
  if (!tokenOk(req)) { res.status(401).json({ error: "bad token" }); return; }
  const wasConnected = isBridgeConnected();
  lastPollAt = Date.now();
  if (!wasConnected) {
    // The laptop just (re)appeared: load the small tables at once so
    // the first requests after a restart do not each pay a round trip.
    setTimeout(() => { void fastStoreWarmUp(); }, 0);
  }
  const capHeader = req.headers["x-wb-cap"];
  if (typeof capHeader === "string" && capHeader.length < 200) {
    laptopCaps.clear();
    for (const c of capHeader.split(",")) if (/^[a-z0-9_-]{1,32}$/.test(c.trim())) laptopCaps.add(c.trim());
  }
  const wantsBatch = req.query.batch === "1" || req.query.batch === "true";
  (async () => {
    try {
      let firstJob = queue.shift() || null;
      if (!firstJob) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(() => {
            const i = waiters.indexOf(resolve);
            if (i >= 0) waiters.splice(i, 1);
            resolve();
          }, POLL_HOLD_MS);
        });
        firstJob = queue.shift() || null;
      }
      if (!firstJob) { sendJson(req, res, wantsBatch ? { jobs: [] } : { jobs: [] }); return; }
      if (!wantsBatch) { sendJson(req, res, firstJob); return; }
      const batch = [firstJob];
      while (batch.length < POLL_BATCH_MAX) {
        const next = queue.shift();
        if (!next) break;
        batch.push(next);
      }
      sendJson(req, res, { jobs: batch });
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: String(e) });
    }
  })();
});

// POST /__bridge/result  { jobId, ok, data|error }
bridgeRouter.post("/result", (req, res) => {
  if (!tokenOk(req)) { res.status(401).json({ error: "bad token" }); return; }
  const r = req.body || {};
  const entry = pending.get(r.jobId);
  if (entry) {
    pending.delete(r.jobId);
    clearTimeout(entry.timer);
    if (r.ok) {
      try { entry.resolve(reviveTransport(r.data)); }
      catch (e) { entry.reject(new Error(`bad result payload: ${String(e)}`)); }
    } else {
      const err: any = new Error(r.error || "bridge error");
      if (typeof r.code === "string") err.code = r.code;
      entry.reject(err);
    }
  }
  res.status(204).end();
});

// POST /__bridge/view/reset - the laptop's db console calls this after a direct SQL change.
bridgeRouter.post("/view/reset", (req, res) => {
  if (!tokenOk(req)) { res.status(401).json({ error: "bad token" }); return; }
  resetView();
  res.json({ ok: true });
});

// GET /__bridge/status - always 200, never blocks, no secrets.
bridgeRouter.get("/status", (_req, res) => {
  res.json({
    connected: isBridgeConnected(),
    lastPollSecondsAgo: lastPollAt ? Math.round((Date.now() - lastPollAt) / 1000) : -1,
    pending: pending.size,
    queued: queue.length,
    caps: [...laptopCaps],
    fastStore: fastStoreStatus(),
    version: "wb-bridge-1.3",
  });
});

export async function waitForBridgeConnection(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isBridgeConnected()) return true;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return isBridgeConnected();
}
