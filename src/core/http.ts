// WeildBuild server, HTTP helpers (Express).
// - asyncHandler: wraps a route so thrown AppErrors become clean JSON and nothing else escapes.
// - parseBody: validates the JSON body with a Zod schema (400 with the first issue on failure).
// - gzipResponses: compresses JSON bodies when the client accepts gzip.
// - origin helpers: one CORS/CSRF policy for every route.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ZodError, type ZodType } from "zod";
import { loadConfig } from "./config";
import { AppError, errors, isAppError } from "./errors";
import { createLogger } from "./logger";

const log = createLogger("http");

type RouteFn = (req: Request, res: Response) => Promise<unknown>;

/** Wrap an async route. AppError → its status/body; anything else → 500 (logged, details hidden). */
export function asyncHandler(fn: RouteFn): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        next(e);
        return;
      }
      if (isAppError(e)) {
        if (e.status === 429 && typeof e.extra.retryAfter === "number") res.setHeader("Retry-After", String(Math.ceil(e.extra.retryAfter)));
        res.status(e.status).json(e.toJSON());
        return;
      }
      log.error(`unhandled error in ${req.method} ${req.originalUrl}`, { error: e instanceof Error ? e : new Error(String(e)) });
      res.status(500).json(errors.internal().toJSON());
    });
  };
}

/** Validate `req.body` with a Zod schema; throws a 400 AppError with the first issue message. */
export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const first = (parsed.error as ZodError).issues[0];
  throw errors.badRequest(first ? first.message : "Invalid request body", "invalid_body");
}

/** Read a string query parameter; empty string counts as absent. */
export function qp(req: Request, name: string): string | null {
  const v = req.query[name];
  if (typeof v === "string" && v.length > 0) return v;
  if (Array.isArray(v) && typeof v[0] === "string" && v[0].length > 0) return v[0];
  return null;
}

/** True when `origin` may call the API. Localhost (any port), configured origins, *.vercel.app and *.onrender.com. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // non-browser clients (curl, server-to-server) send no Origin
  const clean = origin.replace(/\/$/, "");
  if (loadConfig().allowedOrigins.some((o) => o.replace(/\/$/, "") === clean)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)) return true;
  if (/^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(clean)) return true;
  if (/^https:\/\/[a-z0-9-]+\.vercel\.(app|dev)$/i.test(clean)) return true;
  return false;
}

export function corsOrigin(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void): void {
  callback(null, isAllowedOrigin(origin));
}

/** CSRF check for mutating requests: Origin or Referer must be an allowed origin when present. */
export function requireAllowedOrigin(req: Request): void {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
  const header = req.headers.origin || req.headers.referer;
  if (!header) return; // API clients without browser semantics; the session token itself is the credential
  if (!isAllowedOrigin(header)) throw errors.forbidden("Invalid origin. Request blocked for security.", "bad_origin");
}

/** Client IP. `app.set("trust proxy", 1)` makes req.ip honour exactly one proxy hop (never a spoofable header). */
export function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

const GZIP_MIN_BYTES = 1024;

/** Compress res.json/res.send bodies larger than 1 KB when the client accepts gzip. Mount before routers. */
export function gzipResponses(): RequestHandler {
  return (_req, res, next) => {
    if (!/\bgzip\b/.test(String(_req.headers["accept-encoding"] || ""))) {
      next();
      return;
    }
    const zlib = require("zlib") as typeof import("zlib");
    const send = (body: Buffer, contentType: string): void => {
      if (res.headersSent) return;
      res.setHeader("Content-Type", contentType);
      res.removeHeader("Content-Length");
      if (body.length >= GZIP_MIN_BYTES) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.end(zlib.gzipSync(body, { level: body.length > 512 * 1024 ? 1 : 6 }));
      } else {
        res.end(body);
      }
    };
    res.json = ((obj: unknown) => {
      send(Buffer.from(JSON.stringify(obj)), "application/json; charset=utf-8");
      return res;
    }) as typeof res.json;
    next();
  };
}

/** Turn body-parser failures into readable JSON. Must be registered after the routers. */
export function bodyParseErrors(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  const e = err as { type?: string; status?: number; statusCode?: number } | undefined;
  if (!e || res.headersSent) {
    next(err);
    return;
  }
  if (e.type === "entity.too.large" || e.status === 413 || e.statusCode === 413) {
    res.status(413).json(errors.tooLarge("This is too big to upload. Try removing some parts from your world.").toJSON());
    return;
  }
  if (e.status === 400 || e.statusCode === 400 || err instanceof SyntaxError) {
    res.status(400).json({ error: "The request body could not be read.", code: "body_unreadable" });
    return;
  }
  next(err);
}

export type { AppError };
