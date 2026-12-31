// WeildBuild server, sessions table.
// A session = a stored ticket. Verification = valid signature AND a live row, so signing out,
// a password change, a ban or an admin kick all take effect at once (the row is deleted and
// the in-process cache entry is dropped in the same call). Guests have no row.

import type { Db } from "../client";
import type { TaggedCache } from "../cache";
import { signSessionToken, verifyTicket, GUEST_SESSION_S, type TicketPayload } from "../../shared/jwt";
import { isGuestName } from "../../shared/safety";
import { MAX_SESSIONS_PER_USER } from "../../shared/constants";

const CACHE_TTL_MS = 60_000;

export class SessionsRepo {
  constructor(private readonly db: Db, private readonly cache: TaggedCache) {}

  /** Mint a ticket for `username` and store it (evicting the oldest device past the limit). */
  async create(username: string): Promise<string> {
    const token = await signSessionToken(username);
    if (isGuestName(username)) return token;
    const existing = await this.db.query("SELECT token FROM sessions WHERE username = $1 ORDER BY created_at ASC", [username]);
    if (existing.rows.length >= MAX_SESSIONS_PER_USER) {
      const evict = existing.rows.slice(0, existing.rows.length - MAX_SESSIONS_PER_USER + 1).map((r) => r.token);
      await this.db.query("DELETE FROM sessions WHERE token = ANY($1::text[])", [evict]);
      this.cache.invalidateByPrefix("sessions:");
    }
    await this.db.query("INSERT INTO sessions (token, username) VALUES ($1, $2)", [token, username]);
    this.cache.set(`sessions:${token}`, [`sessions:${token}`], username, CACHE_TTL_MS);
    return token;
  }

  /** Username for a valid, non-revoked ticket; null otherwise. Never throws. */
  async verify(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    const key = `sessions:${token}`;
    const cached = await this.cache.wrap<string | null>(key, [key], async () => {
      const payload = await verifyTicket(token);
      if (!payload) return null;
      if (payload.guest || isGuestName(payload.username)) {
        const fresh = payload.expiresAt - Date.now() / 1000 > 0 && payload.expiresAt <= Date.now() / 1000 + GUEST_SESSION_S;
        return fresh ? payload.username : null;
      }
      const r = await this.db.query("SELECT username FROM sessions WHERE token = $1", [token]);
      return r.rows[0] && r.rows[0].username === payload.username ? payload.username : null;
    }, CACHE_TTL_MS);
    return cached;
  }

  /** Signature check only (for sockets): the database is not consulted. */
  async peek(token: string | undefined): Promise<TicketPayload | null> {
    if (!token) return null;
    const payload = await verifyTicket(token);
    if (!payload) return null;
    if (payload.guest || isGuestName(payload.username)) return payload.expiresAt <= Date.now() / 1000 + GUEST_SESSION_S ? payload : null;
    return payload;
  }

  async delete(token: string): Promise<void> {
    if (!token) return;
    await this.db.query("DELETE FROM sessions WHERE token = $1", [token]);
    this.cache.invalidate(`sessions:${token}`);
  }

  async deleteAllFor(username: string, exceptToken?: string): Promise<void> {
    await this.db.query("DELETE FROM sessions WHERE username = $1 AND ($2::text IS NULL OR token <> $2)", [username, exceptToken ?? null]);
    this.cache.invalidateByPrefix("sessions:");
  }

  async countFor(username: string): Promise<number> {
    const r = await this.db.query("SELECT count(*)::int AS n FROM sessions WHERE username = $1", [username]);
    return Number(r.rows[0]?.n ?? 0);
  }
}

/** Public shape attached to every request: the verified username (or null). */
export interface AuthContext {
  username: string | null;
  token: string | null;
  isGuest: boolean;
}

export function newAuthContext(): AuthContext {
  return { username: null, token: null, isGuest: false };
}
