// WeildBuild Shared, HTTP helpers (Express)
import { Request, Response, NextFunction } from "express";
import { ZodError, ZodType } from "zod";
import { config } from "./config";

/** JSON body parser error → clean 400. */
export function malformedBody(res: Response): Response {
  return res.status(400).json({ error: "Invalid JSON body" });
}

/** Validate a request body against a Zod schema. Returns null on success or the error response. */
export function validateBody<T>(schema: ZodType<T>, body: unknown, res: Response): { data: T } | { error: Response } {
  try {
    return { data: schema.parse(body) };
  } catch (e) {
    if (e instanceof ZodError) {
      const issues = (e as any).issues || (e as any).errors || [];
      const first = issues[0];
      return { error: res.status(400).json({ error: first?.message || "Invalid input" }) };
    }
    return { error: res.status(400).json({ error: "Invalid request body" }) };
  }
}

/**
 * Wrap an async route handler with safe error handling.
 * NEVER exposes internal error details to the client.
 */
export function safeHandler(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (e) {
      console.error(`[API Error] ${req.method} ${req.baseUrl || ""}${req.path}:`, e instanceof Error ? e.stack || e.message : e);
      if (!res.headersSent) {
        res.status(500).json({ error: "An internal error occurred. Please try again later." });
      }
    }
  };
}

/** CORS origin check: allow configured origins; also allow requests with no Origin (curl / server-to-server). */
export function corsOrigin(origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
  // No Origin header = non-browser client (curl, server-to-server) → allow. Browsers always send Origin on cross-origin calls.
  if (!origin) return callback(null, true);
  if (isAllowedOrigin(origin)) return callback(null, true);
  return callback(null, false);
}

/**
 * v1.3.2: one shared origin checker. Local development origins are
 * ALWAYS allowed, no matter what ALLOWED_ORIGINS says:
 *   • http(s)://localhost:<any port> and http(s)://127.0.0.1:<any port>
 *     (the web client on :3000, WB Admin CTRL in browser mode on :5173,
 *      any future local tool on any port, no more "add my port to the
 *      env var" dance)
 * Localhost is the machine itself, so this is safe to allow broadly.
 * Production origins still come from ALLOWED_ORIGINS.
 *
 * v1.8.0 (renumbered from the staged v1.4.8): any https://*.vercel.app
 * (and *.vercel.dev) origin is allowed, the official web app runs on
 * Vercel (plus its deploy previews). This is
 * the same trust level as localhost above: the session cookie is
 * SameSite=Lax (never sent cross-site by browsers), so a page on another
 * origin cannot authenticate as anyone, cross-origin clients log in and
 * authenticate with the X-Session-Token header, which only our own client
 * ever holds. Custom domains still go through ALLOWED_ORIGINS.
 */
export function isAllowedOrigin(origin: string): boolean {
  const clean = origin.replace(/\/$/, "");
  if (config.allowedOrigins.some((o) => o.replace(/\/$/, "") === clean)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)) return true;
  // Allow any Render URL (server-to-server between our own services)
  if (/^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(clean)) return true;
  // v1.8.0: the Vercel-hosted web app + its deploy previews
  if (/^https:\/\/[a-z0-9-]+\.vercel\.(app|dev)$/i.test(clean)) return true;
  return false;
}

/** CSRF-style origin validation for mutating requests (ported from security.ts). */
export function validateOrigin(req: Request, res: Response): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  if (!origin && !referer) return true; // API clients
  const header = (origin || referer || "").replace(/\/$/, "");
  if (isAllowedOrigin(header)) return true;
  res.status(403).json({ error: "Invalid origin. Request blocked for security." });
  return false;
}

/**
 * Extract the client IP (Render proxy sends x-forwarded-for).
 *
 * v1.2.1 security fix: the old code took x-forwarded-for[0] - the
 * LEFTMOST entry, which is fully client-controlled. A spoofed XFF header
 * bypassed every IP-keyed rate limit (register, guest, general_api...).
 * With `app.set("trust proxy", 1)` set in main/index.ts, Express's
 * req.ip already parses XFF correctly (only trusting the ONE proxy hop
 * in front of us), so prefer req.ip and fall back to the socket address.
 */
export function clientIp(req: Request): string {
  const viaExpress = (req as unknown as { ip?: string }).ip;
  if (typeof viaExpress === "string" && viaExpress.length > 0) return viaExpress;
  return req.socket.remoteAddress || "unknown";
}

/** Internal (server-to-server) auth check. */
export function isInternalRequest(req: Request): boolean {
  const token = req.headers["x-internal-token"];
  return !!config.internalToken && token === config.internalToken;
}

// v1.3.0: gzip JSON responses + clean body-parser errors
import zlib from "zlib";

const GZIP_MIN_BYTES = 1024;

/**
 * Compress JSON responses when the client accepts gzip. Game
 * worlds and the lobby list are highly repetitive JSON (measured
 * 10-40x smaller), so this cuts the download of a game from
 * megabytes to tens of kilobytes. Small bodies are sent as-is.
 * Mount BEFORE the routers; it wraps res.json / res.send.
 */
export function gzipResponses(): (req: Request, res: Response, next: NextFunction) => void {
  return (_req, res, next) => {
    const accepts = /\bgzip\b/.test(String(_req.headers["accept-encoding"] || ""));
    if (!accepts) { next(); return; }
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    const alreadyEncoded = () => res.getHeader("Content-Encoding") !== undefined;
    const finish = (body: Buffer, contentType: string | undefined) => {
      if (contentType) res.setHeader("Content-Type", contentType);
      res.removeHeader("Content-Length");
      if (body.length >= GZIP_MIN_BYTES && !alreadyEncoded()) {
        const gz = zlib.gzipSync(body, { level: body.length > 512 * 1024 ? 1 : 6 });
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.end(gz);
      } else {
        res.end(body);
      }
    };
    (res as any).json = (obj: any) => {
      if (res.headersSent) return res;
      finish(Buffer.from(JSON.stringify(obj)), "application/json; charset=utf-8");
      return res;
    };
    (res as any).send = (obj: any) => {
      if (res.headersSent) return res;
      if (typeof obj === "string") finish(Buffer.from(obj), "text/html; charset=utf-8");
      else if (Buffer.isBuffer(obj)) finish(obj, undefined);
      else if (obj === undefined || obj === null) { res.end(); return res; }
      else finish(Buffer.from(JSON.stringify(obj)), "application/json; charset=utf-8");
      return res;
    };
    next();
  };
}

/** Turn body-parser failures (too large, invalid JSON, bad gzip) into JSON the client can read. */
export function bodyParseErrors(err: any, _req: Request, res: Response, next: NextFunction) {
  if (!err || res.headersSent) return next(err);
  if (err?.type === "entity.too.large" || err?.status === 413 || err?.statusCode === 413) {
    return res.status(413).json({ error: "This is too big to upload. Try removing some parts from your world.", code: "body_too_large" });
  }
  if (err instanceof SyntaxError && "body" in err || err?.status === 400 || err?.statusCode === 400) {
    return res.status(400).json({ error: "The request body could not be read.", code: "body_unreadable" });
  }
  return next(err);
}
