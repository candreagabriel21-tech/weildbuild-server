// WeildBuild Bridge, Render side (v1.3.0)
// The Render end of the laptop pull-bridge.
//
//   - createBridgePrisma(): the Proxy every route uses as `prisma`.
//     Each call is either served by the FAST STORE (see
//     fast-store.ts: journaled on Render, flushed + verified in the
//     background) or queued as a job for the laptop, exactly as
//     before.
//   - /__bridge/poll    the laptop pulls the next job(s) (long poll)
//   - /__bridge/ack     the laptop confirms it received the job(s) (v1.3)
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
// laptop keeps working unchanged. A laptop that advertises "ack" also
// confirms every delivery the moment it has parsed the response, so a job
// written into a connection that had already gone away is back in the queue
// within seconds instead of being lost until the job timeout.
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
// v2.0: the job timeout depends on what the job is. A plain query that the
// laptop does not answer within DB_TIMEOUT_MS is reported (504 "the
// database took too long") instead of holding the page for a minute.
// Flush transactions (db.tx) can carry multi-MB worlds and run in the
// background, storage jobs travel a home connection: both keep a minute+.
const DB_TIMEOUT_MS = parseInt(process.env.BRIDGE_DB_TIMEOUT_MS || "20000", 10);
const RAW_TIMEOUT_MS = parseInt(process.env.BRIDGE_RAW_TIMEOUT_MS || "30000", 10);
const STORE_TIMEOUT_MS = parseInt(process.env.BRIDGE_JOB_TIMEOUT_MS || "60000", 10);
const TX_TIMEOUT_MS = parseInt(process.env.BRIDGE_TX_TIMEOUT_MS || "120000", 10);
function timeoutFor(job: BridgeJob): number {
  if (job.type === "db.tx") return TX_TIMEOUT_MS;
  if (job.type === "db" && job.model === "$") return RAW_TIMEOUT_MS;
  if (job.type === "db") return DB_TIMEOUT_MS;
  return STORE_TIMEOUT_MS;
}
// How long an empty long-poll is held open. It must stay WELL under the
// laptop's own poll timeout (40 s, laptop-bridge.mjs): with both at 30 s the
// laptop gave up first on every idle poll ("poll error ... aborted due to
// timeout"), and a job handed over in that last moment was lost until the
// 60 s job timeout.
const POLL_HOLD_MS = parseInt(process.env.BRIDGE_POLL_HOLD_MS || "25000", 10);
const POLL_BATCH_MAX = parseInt(process.env.BRIDGE_POLL_BATCH_MAX || "5", 10);
const RESULT_MAX_BYTES = 32 * 1024 * 1024; // a db.tx read-back can carry several rows
/** How long an ack-capable laptop has to confirm it received a job. The
 *  laptop acks the instant it parses the poll response, so a missing ack means
 *  the response went into a connection that had already gone away. */
const ACK_TIMEOUT_MS = parseInt(process.env.BRIDGE_ACK_TIMEOUT_MS || "5000", 10);
/** Ack timers of jobs handed to a poll, keyed by job id. */
const unacked = new Map<string, NodeJS.Timeout>();
/** A job is written into a poll response at most this many times. */
const MAX_SENDS = 3;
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
  /** The laptop confirmed it received this job (ack-capable laptops only). */
  acked: boolean;
  /** How many times the job was written into a poll response. */
  sent: number;
  /** The job is waiting in the queue (false: it is on its way to the laptop). */
  inQueue: boolean;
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

/** Wake the oldest long-poll waiter for a job that is queued now. */
function wakeWaiter(): void {
  waiters.shift()?.();
}

/** Take a job out of the queue for delivery (it is now on its way to the laptop). */
function takeFromQueue(job: BridgeJob): PendingEntry | undefined {
  const entry = pending.get(job.jobId);
  if (entry) entry.inQueue = false;
  return entry;
}

/** Put a job (back) at the front of the queue and give it a fresh job timeout. */
function requeue(job: BridgeJob, entry: PendingEntry): void {
  entry.inQueue = true;
  queue.unshift(job);
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => onJobTimeout(job, entry), timeoutFor(job));
  wakeWaiter();
}

function removeFromQueue(jobId: string): void {
  const i = queue.findIndex((j) => j.jobId === jobId);
  if (i >= 0) queue.splice(i, 1);
}

function forgetJob(jobId: string): void {
  clearTimeout(unacked.get(jobId));
  unacked.delete(jobId);
  removeFromQueue(jobId);
}

/** Fires when nothing happened for JOB_TIMEOUT_MS in the job's current state. */
function onJobTimeout(job: BridgeJob, entry: PendingEntry): void {
  if (!entry.inQueue) {
    // On its way to the laptop. An unconfirmed delivery (a laptop without
    // acks, or a response written into a connection that had gone away) gets
    // exactly one more try while a laptop is connected.
    if (!entry.acked && entry.sent <= 1 && isBridgeConnected()) {
      requeue(job, entry);
      return;
    }
  }
  // Queued for a whole timeout without a poll taking it, or delivered and
  // never answered: the laptop is gone or too slow for this job.
  if (pending.get(job.jobId) === entry) {
    pending.delete(job.jobId);
    entry.reject(new Error("bridge job timed out - laptop offline or slow?"));
  }
  forgetJob(job.jobId);
}

/** Count the delivery; a laptop that understands acks must confirm it within ACK_TIMEOUT_MS. */
function trackDelivery(job: BridgeJob, entry: PendingEntry): void {
  entry.sent++;
  if (!laptopCaps.has("ack")) return;
  clearTimeout(unacked.get(job.jobId));
  unacked.set(job.jobId, setTimeout(() => {
    unacked.delete(job.jobId);
    if (entry.acked || pending.get(job.jobId) !== entry || entry.inQueue) return;
    if (entry.sent >= MAX_SENDS) return; // the job timeout decides
    // Never confirmed: the response went into a connection that was already gone.
    requeue(job, entry);
  }, ACK_TIMEOUT_MS));
}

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
    const queued = { ...job, jobId } as BridgeJob;
    const entry: PendingEntry = { resolve, reject, timer: null as unknown as NodeJS.Timeout, acked: false, sent: 0, inQueue: true };
    entry.timer = setTimeout(() => onJobTimeout(queued, entry), timeoutFor(queued));
    pending.set(jobId, entry);
    queue.push(queued);
    wakeWaiter(); // a waiting poll takes the job right away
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
//
// Jobs leave the queue only when the response can actually be written. A poll
// whose laptop has gone (timeout, network) gets nothing, and should a job
// still slip into a dead connection, the laptop's missing acknowledgement
// puts it back into the queue within ACK_TIMEOUT_MS.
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
  /** True when the laptop is still there to receive a response. */
  const clientAlive = (): boolean => !(res.writableEnded || res.destroyed || res.socket?.destroyed);
  (async () => {
    try {
      if (queue.length === 0) {
        // Hold the poll open until a job arrives, the hold ends, or the laptop goes away.
        await new Promise<void>((resolve) => {
          const finish = (): void => {
            const i = waiters.indexOf(finish);
            if (i >= 0) waiters.splice(i, 1);
            clearTimeout(timer);
            res.off("close", gone);
            resolve();
          };
          // On Node 18+ the REQUEST's 'close' fires as soon as a bodyless
          // GET has been read, so the laptop going away shows on the RESPONSE.
          const gone = (): void => finish();
          const timer = setTimeout(finish, POLL_HOLD_MS);
          waiters.push(finish);
          res.once("close", gone);
        });
      }
      if (!clientAlive()) {
        // This poll's laptop is gone: leave the jobs for a poll that can answer.
        wakeWaiter();
        return;
      }
      if (queue.length === 0) {
        sendJson(req, res, { jobs: [] });
        return;
      }
      // The laptop is there: NOW the jobs are ours to deliver.
      const batch = queue.splice(0, wantsBatch ? Math.min(POLL_BATCH_MAX, queue.length) : 1);
      const entries = batch.map(takeFromQueue);
      if (!clientAlive()) {
        // Gone in the very moment of delivery: put them back at the front.
        for (let i = batch.length - 1; i >= 0; i--) if (entries[i]) requeue(batch[i], entries[i]!);
        return;
      }
      for (let i = 0; i < batch.length; i++) if (entries[i]) trackDelivery(batch[i], entries[i]!);
      sendJson(req, res, wantsBatch ? { jobs: batch } : batch[0]);
    } catch (e) {
      if (!res.headersSent && clientAlive()) res.status(500).json({ error: String(e) });
    }
  })();
});

// POST /__bridge/ack  { jobIds: [...] }  - the laptop has the jobs (delivery confirmed).
bridgeRouter.post("/ack", (req, res) => {
  if (!tokenOk(req)) { res.status(401).json({ error: "bad token" }); return; }
  const ids = Array.isArray(req.body?.jobIds) ? req.body.jobIds : [];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    clearTimeout(unacked.get(id));
    unacked.delete(id);
    const entry = pending.get(id);
    if (!entry) continue;
    entry.acked = true;
    // A late acknowledgement (the job was already put back for a retry):
    // the laptop has the job, so the retry copy is not needed.
    if (entry.inQueue) {
      entry.inQueue = false;
      removeFromQueue(id);
    }
  }
  res.status(204).end();
});

// POST /__bridge/result  { jobId, ok, data|error }
bridgeRouter.post("/result", (req, res) => {
  if (!tokenOk(req)) { res.status(401).json({ error: "bad token" }); return; }
  const r = req.body || {};
  const entry = pending.get(r.jobId);
  if (entry) {
    pending.delete(r.jobId);
    clearTimeout(entry.timer);
    forgetJob(r.jobId);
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
