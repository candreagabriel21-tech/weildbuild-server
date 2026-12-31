// WeildBuild Laptop Bridge, HTTP endpoints (Render side).
//   GET  /__bridge/poll        the computer takes its next jobs (long poll, token protected)
//   POST /__bridge/result      the computer returns job results (token protected)
//   GET  /__bridge/status      public numbers for /health and the laptop's status page
//   POST /__bridge/view/reset  forget cached rows after a direct SQL edit (token protected)

import type { NextFunction, Request, RequestHandler, Response } from "express";
import zlib from "zlib";
import { loadConfig } from "../core/config";
import { createLogger } from "../core/logger";
import type { TaggedCache } from "../db/cache";
import type { BridgeQueue } from "./queue";
import { BRIDGE_PROTOCOL_VERSION, type JobEnvelope, type JobResult } from "./protocol";
import { encodeValue } from "./transport";

const log = createLogger("bridge");
/** How long a poll is held when there is no job. Must stay well below the connection window. */
function pollHoldMs(): number {
  return Number(process.env.BRIDGE_POLL_HOLD_MS) || 25_000;
}
const POLL_BATCH_MAX = 8;
const GZIP_MIN_BYTES = 1024;

function tokenOk(req: Request): boolean {
  const token = loadConfig().internalToken;
  if (!token) return false;
  const header = req.headers["x-internal-token"];
  if (typeof header === "string" && header === token) return true;
  const q = req.query.token;
  return typeof q === "string" && q === token;
}

function sendJson(req: Request, res: Response, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(encodeValue(body)));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  if (buf.length >= GZIP_MIN_BYTES && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.end(zlib.gzipSync(buf, { level: buf.length > 512 * 1024 ? 1 : 6 }));
    return;
  }
  res.end(buf);
}

function readResults(body: unknown): JobResult[] {
  const list = Array.isArray(body) ? body : (body as { results?: unknown } | undefined)?.results;
  return Array.isArray(list) ? (list as JobResult[]) : [];
}

/** Watch for connect/disconnect transitions so the log tells the operator what happened and when. */
function watchConnection(queue: BridgeQueue): void {
  let wasConnected = queue.isConnected();
  const timer = setInterval(() => {
    const now = queue.isConnected();
    if (now === wasConnected) return;
    wasConnected = now;
    if (now) log.info("computer connected (database and files are available)");
    else log.warn("computer disconnected (logins and saves will fail until it is back)");
  }, 5_000);
  timer.unref();
}

export function createBridgeRouter(deps: { queue: BridgeQueue; cache: TaggedCache }): RequestHandler {
  const { queue, cache } = deps;
  watchConnection(queue);

  return (req: Request, res: Response, next: NextFunction): void => {
    const path = req.path;
    const method = req.method;

    if (method === "GET" && path === "/poll") {
      if (!tokenOk(req)) {
        res.status(401).json({ error: "bad token" });
        return;
      }
      queue.notePoll();
      res.setHeader("X-WB-Protocol", BRIDGE_PROTOCOL_VERSION);
      // A computer that vanishes mid-hold closes its socket: stop waiting then, so the
      // connection state stays truthful and its jobs are left for the next poll.
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      queue
        .take(POLL_BATCH_MAX, pollHoldMs(), gone.signal)
        .then((jobs: JobEnvelope[]) => sendJson(req, res, { jobs, protocol: BRIDGE_PROTOCOL_VERSION }))
        .catch((e: unknown) => {
          log.error("poll failed", { error: e instanceof Error ? e : new Error(String(e)) });
          if (!res.headersSent) res.status(500).json({ error: "poll failed" });
        })
        .finally(() => queue.pollEnded());
      return;
    }

    if (method === "POST" && path === "/result") {
      if (!tokenOk(req)) {
        res.status(401).json({ error: "bad token" });
        return;
      }
      // Results are decoded exactly once, by BridgeDb, right before a repository sees them.
      queue.complete(readResults(req.body));
      res.status(204).end();
      return;
    }

    if (method === "GET" && path === "/status") {
      res.setHeader("Cache-Control", "no-store");
      res.json({ ...queue.stats(), protocol: BRIDGE_PROTOCOL_VERSION, cache: cache.stats() });
      return;
    }

    if (method === "POST" && path === "/view/reset") {
      if (!tokenOk(req)) {
        res.status(401).json({ error: "bad token" });
        return;
      }
      cache.clear();
      res.json({ ok: true });
      return;
    }

    next();
  };
}
