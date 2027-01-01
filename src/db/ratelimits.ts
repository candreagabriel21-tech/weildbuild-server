// WeildBuild DB, rate limiting (ported from security.ts)
import { prisma } from "./client";
import { RATE_LIMITS } from "../shared/constants";

export async function checkRateLimit(
  identifier: string,
  maxAttempts: number,
  windowMs: number
): Promise<{ allowed: boolean; remainingAttempts: number; unavailable?: boolean }> {
  const now = new Date();
  try {
    const existing = await prisma.rateLimit.findUnique({ where: { identifier } });
    if (existing) {
      // Reset if window expired
      if (now.getTime() - existing.windowStart.getTime() > windowMs) {
        await prisma.rateLimit.update({
          where: { identifier },
          data: { attempts: 1, windowStart: now },
        });
        return { allowed: true, remainingAttempts: maxAttempts - 1 };
      }
      if (existing.attempts >= maxAttempts) {
        return { allowed: false, remainingAttempts: 0 };
      }
      const newAttempts = existing.attempts + 1;
      await prisma.rateLimit.update({
        where: { identifier },
        data: { attempts: newAttempts },
      });
      return { allowed: true, remainingAttempts: maxAttempts - newAttempts };
    }
    await prisma.rateLimit.create({ data: { identifier, attempts: 1, windowStart: now } });
    return { allowed: true, remainingAttempts: maxAttempts - 1 };
  } catch {
    // The counter could not be read or written (database unreachable). This
    // is NOT "too many requests": the caller gets `unavailable: true` and
    // decides per endpoint what to do (see requireRateLimit).
    return { allowed: false, remainingAttempts: 0, unavailable: true };
  }
}

export async function resetRateLimit(identifier: string) {
  try {
    await prisma.rateLimit.deleteMany({ where: { identifier } });
  } catch {}
}

/**
 * Presets that let a request through when the counter itself is unavailable.
 *
 *   general_api     - the browsing/read budget (600/min per IP). Every page
 *                     load pays it, so blocking here turned a database
 *                     outage into "Too many requests" for EVERYONE, and the
 *                     lobby (which never learned the difference) showed an
 *                     empty game list. The request proceeds and either
 *                     succeeds from the in-memory view or fails honestly
 *                     with "database offline".
 *   join_instance   - per SIGNED-IN player, and placement is an in-memory
 *                     operation; a player must be able to re-enter a game
 *                     while the database is away.
 *
 * Every other preset (login, register, guest, purchases, publishing ...)
 * stays closed during an outage, but with an honest 503 instead of 429:
 * those actions need the database anyway and could not succeed.
 */
const FAIL_OPEN = new Set(["general_api", "join_instance"]);

export type RateLimitBlock = { status: 503 | 429; error: string; retryAfter: number; code: string };

/** Convenience: check one of the named presets. Returns the response fields if blocked, null if allowed. */
export async function requireRateLimit(
  endpoint: string,
  identity: string
): Promise<RateLimitBlock | null> {
  const preset = RATE_LIMITS[endpoint] || RATE_LIMITS.general_api;
  const result = await checkRateLimit(`${endpoint}_${identity}`, preset.maxAttempts, preset.windowMs);
  if (result.allowed) return null;
  if (result.unavailable) {
    if (FAIL_OPEN.has(endpoint)) return null;
    return {
      status: 503,
      code: "database_offline",
      error: "The server can't reach its database right now, so this can't be done yet. Please try again in a moment.",
      retryAfter: 10,
    };
  }
  return {
    status: 429,
    code: "rate_limited",
    error: "Too many requests. Please try again later.",
    retryAfter: Math.ceil(preset.windowMs / 1000),
  };
}
