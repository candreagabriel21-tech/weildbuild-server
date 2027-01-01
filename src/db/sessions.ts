// WeildBuild DB, sessions (JWT tickets + revocation rows)
import { prisma } from "./client";
import { signSessionToken, verifyTicket } from "../shared/jwt";
import { MAX_SESSIONS_PER_USER, GUEST_SESSION_SECONDS } from "../shared/constants";
import { isGuestName } from "../shared/safety";
import { ApiError } from "../shared/http";

/**
 * "Could not check the session" - NOT "signed out".
 *
 * verifySession() has three different answers:
 *   • a username          -> the session is valid
 *   • null                -> the session is definitively gone (logout, password
 *                            change, ban, device limit, forged ticket)
 *   • throws this error   -> the check itself failed (database / bridge
 *                            unreachable). The session may be perfectly valid,
 *                            so NOTHING may treat this as a logout.
 * Routes let it surface: safeHandler answers 503 { code:
 * "session_check_unavailable" }, and the client keeps its login untouched.
 * Before this class existed a failed lookup returned null, so one flaky
 * database moment answered "authenticated: false" and every player who
 * reloaded the page was logged out for good (their saved login was deleted).
 */
export class SessionCheckUnavailable extends ApiError {
  constructor() {
    super(
      503,
      "Your login could not be checked just now (the server can't reach its database). You are still signed in - please try again in a moment.",
      "session_check_unavailable",
    );
    this.name = "SessionCheckUnavailable";
  }
}

// v1.10.3: in-memory session cache
// verifySession() runs on EVERY authenticated request and used to hit
// Postgres each time. A small cache removes that round trip. Entries
// live 60 s at most, and EVERY revocation path (logout, password
// change, admin kick/ban, device-limit eviction) drops the affected
// entries immediately, so a revoked session is never accepted again
// after its revoking request ran. Single-instance deployments (the
// Render service) are always authoritative; with multiple instances a
// revocation could lag up to the TTL on the other instances.
const SESSION_CACHE_TTL_MS = 60_000;
const SESSION_CACHE_MAX = 5000;
const sessionCache = new Map<string, { username: string; at: number }>();

function cacheGet(token: string): string | null {
  const hit = sessionCache.get(token);
  if (!hit) return null;
  if (Date.now() - hit.at > SESSION_CACHE_TTL_MS) {
    sessionCache.delete(token);
    return null;
  }
  return hit.username;
}

function cachePut(token: string, username: string): void {
  sessionCache.set(token, { username, at: Date.now() });
  if (sessionCache.size > SESSION_CACHE_MAX) {
    // Hard cap: drop the oldest third so memory can never balloon.
    let dropped = 0;
    const target = Math.floor(sessionCache.size / 3);
    for (const k of sessionCache.keys()) {
      if (dropped >= target) break;
      sessionCache.delete(k);
      dropped++;
    }
  }
}

function cacheDropToken(token: string): void {
  sessionCache.delete(token);
}

function cacheDropUser(username: string): void {
  for (const [k, v] of sessionCache) if (v.username === username) sessionCache.delete(k);
}

/**
 * Create a session: sign a JWT ticket and store it in the sessions
 * table (enables logout / password-change revocation + the 5-device
 * limit, exactly like the original system).
 */
export async function createSession(username: string): Promise<string> {
  // Guests have no database rows at all: the signed ticket IS the session.
  if (isGuestName(username)) return signSessionToken(username);

  // Enforce the 5-device limit: evict the oldest sessions first
  const existing = await prisma.session.findMany({
    where: { username },
    orderBy: { createdAt: "asc" },
    select: { token: true },
  });
  if (existing.length >= MAX_SESSIONS_PER_USER) {
    const toEvict = existing.slice(0, existing.length - MAX_SESSIONS_PER_USER + 1);
    await prisma.session.deleteMany({ where: { token: { in: toEvict.map((s) => s.token) } } });
    cacheDropUser(username); // evicted sessions must not stay cache-valid
  }

  // v1.3.2: unique jti makes tokens unique, but keep a one-shot retry
  // as a safety net against any future token-collision edge case.
  for (let attempt = 0; ; attempt++) {
    const token = await signSessionToken(username);
    try {
      await prisma.session.create({ data: { token, username } });
      return token;
    } catch (e: any) {
      if (attempt === 0 && e?.code === "P2002") continue; // duplicate token → mint a fresh one
      throw e;
    }
  }
}

/**
 * Full verification: valid JWT signature AND live session row.
 * Used by the Main Server (source of truth).
 * v1.10.3: served from the in-memory cache when warm (see above);
 * the DB is only hit on the first use of a token / after its TTL.
 *
 * Returns the username, or null when the session is DEFINITIVELY invalid.
 * Throws SessionCheckUnavailable when the lookup itself fails: an outage
 * must never be mistaken for "signed out" (see the class comment).
 */
export async function verifySession(token: string): Promise<string | null> {
  if (!token) return null;
  const cached = cacheGet(token);
  if (cached) return cached;
  const payload = await verifyTicket(token);
  if (!payload) return null;
  if (isGuestName(payload.username)) {
    // Old 10-year guest tickets are refused.
    const fresh = payload.expiresAt <= Date.now() / 1000 + GUEST_SESSION_SECONDS;
    return fresh ? payload.username : null;
  }
  try {
    const row = await prisma.session.findUnique({ where: { token } });
    if (!row) return null; // revoked (logout / password change / device eviction)
    if (row.username !== payload.username) return null;
    cachePut(token, row.username);
    return row.username;
  } catch {
    // The row could not be READ. That says nothing about whether it exists.
    throw new SessionCheckUnavailable();
  }
}

/**
 * For Realtime/Game Hosts. Unlike the old verifySession it THROWS when the
 * database can't be reached, so an outage is never mistaken for "signed out".
 * Bans and sign-outs delete the session row, so this covers both.
 * Returns false ONLY when the lookup succeeded and found no live session.
 */
export async function sessionExists(token: string): Promise<boolean> {
  if (await verifySession(token)) return true;
  const payload = await verifyTicket(token);
  if (!payload || isGuestName(payload.username)) return false;
  const row = await prisma.session.findUnique({ where: { token } });
  return row?.username === payload.username;
}

export async function deleteSession(token: string) {
  if (!token) return;
  cacheDropToken(token);
  try {
    await prisma.session.deleteMany({ where: { token } });
  } catch {}
}

export async function deleteUserSessions(username: string, excludeToken?: string) {
  cacheDropUser(username);
  try {
    await prisma.session.deleteMany({
      where: { username, ...(excludeToken ? { NOT: { token: excludeToken } } : {}) },
    });
  } catch {}
}

export async function countUserSessions(username: string): Promise<number> {
  try {
    return await prisma.session.count({ where: { username } });
  } catch {
    return 0;
  }
}
