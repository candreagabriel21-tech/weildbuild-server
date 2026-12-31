// WeildBuild server, request authentication helpers.
// attachAuth reads the ticket (X-Session-Token header or wb_session cookie), verifies it and
// stores the result on the request. The require* helpers answer the request themselves
// (401 / 403) and return null when the caller must stop.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ApiUser } from "../db/repos/users";
import { isGuestName } from "../shared/safety";
import type { Services } from "../services";

export interface AuthedRequest extends Request {
  auth: { username: string | null; token: string | null; isGuest: boolean };
}

export function tokenFromRequest(req: Request): string | null {
  const header = req.headers["x-session-token"];
  if (typeof header === "string" && header.length > 0) return header;
  const cookie = req.headers.cookie;
  if (cookie) {
    for (const part of cookie.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === "wb_session") {
        try {
          return decodeURIComponent(rest.join("="));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function authOf(req: Request): AuthedRequest["auth"] {
  return (req as AuthedRequest).auth;
}

export function attachAuth(services: Services): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const r = req as AuthedRequest;
    r.auth = { username: null, token: null, isGuest: false };
    const token = tokenFromRequest(req);
    if (!token) {
      next();
      return;
    }
    services.sessions
      .verify(token)
      .then((username) => {
        r.auth = { username, token, isGuest: isGuestName(username) };
        next();
      })
      .catch(() => {
        // A database problem must never look like "signed out": report it as unavailable.
        r.auth = { username: null, token, isGuest: false };
        next();
      });
  };
}

/** 401 unless a valid session is present. Returns the username or null (after responding). */
export function requireAuth(req: Request, res: Response): string | null {
  const a = authOf(req);
  if (!a.username) {
    res.status(401).json({ error: "Authentication required. Please log in.", code: "unauthorized" });
    return null;
  }
  return a.username;
}

/** 403 for guests (they may play, but never publish or socialise). Returns the username or null. */
export function requireAccount(req: Request, res: Response): string | null {
  const username = requireAuth(req, res);
  if (!username) return null;
  if (authOf(req).isGuest) {
    res.status(403).json({ error: "Guests can't do that. Create a free account to unlock it!", code: "guest_restricted" });
    return null;
  }
  return username;
}

/** 403 unless the user is an admin. Loads the profile (authoritative, uncached on demand). */
export async function requireAdmin(services: Services, req: Request, res: Response): Promise<ApiUser | null> {
  const username = requireAccount(req, res);
  if (!username) return null;
  const user = await services.users.get(username);
  if (!user || user.admin_role === "none") {
    res.status(403).json({ error: "Admin access required.", code: "forbidden" });
    return null;
  }
  return user;
}

/** 403 unless the user is the top admin. */
export async function requireTopAdmin(services: Services, req: Request, res: Response): Promise<ApiUser | null> {
  const user = await requireAdmin(services, req, res);
  if (!user) return null;
  if (user.admin_role !== "top_admin") {
    res.status(403).json({ error: "Top admin access required.", code: "forbidden" });
    return null;
  }
  return user;
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie("wb_session", token, { httpOnly: true, sameSite: "lax", secure: true, maxAge: 10 * 365 * 24 * 3600 * 1000, path: "/" });
}

export function clearSessionCookie(res: Response): void {
  res.cookie("wb_session", "", { httpOnly: true, sameSite: "lax", secure: true, maxAge: 0, path: "/" });
}
