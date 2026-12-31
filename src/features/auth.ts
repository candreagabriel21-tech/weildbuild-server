// WeildBuild server, feature: authentication.
//   POST /api/auth   { action: register | login | guest | logout | changePassword }
//   GET  /api/auth   session check
// Passwords use scrypt (N=16384) with a per-user salt, exactly like the previous version, so
// every existing account keeps working. Legacy SHA-256 hashes are upgraded on first login.

import crypto from "crypto";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, requireAllowedOrigin, clientIp } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit, rateLimitReset } from "../core/rateLimit";
import { attachAuth, authOf, requireAuth, setSessionCookie, clearSessionCookie, tokenFromRequest } from "../core/auth";
import { validateUsername, isGuestName } from "../shared/safety";
import { STARTER_ITEMS, stripSensitive } from "../db/repos/users";
import type { Services } from "../services";

// ---- passwords -------------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keyLength: 64 };

export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, SCRYPT.keyLength, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString("hex");
}

export function newSalt(): string {
  return crypto.randomBytes(16).toString("hex");
}

/** Constant-time check that understands both the current (scrypt) and the legacy (sha256) formats. */
export function verifyPassword(password: string, storedHash: string, salt: string, hashVersion?: number): boolean {
  try {
    const expected = Buffer.from(storedHash, "hex");
    const actual = storedHash.length === 128 || hashVersion === 1 ? Buffer.from(hashPassword(password, salt), "hex") : crypto.createHash("sha256").update(password + salt).digest();
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// ---- schemas -----------------------------------------------------------------------------------

const registerSchema = z.object({
  action: z.literal("register"),
  username: z.string().min(3).max(20),
  password: z.string().min(6, "Password must be at least 6 characters").max(128),
});
const loginSchema = z.object({ action: z.literal("login"), username: z.string().min(1, "Username is required").max(40), password: z.string().min(1, "Password is required").max(128) });
const guestSchema = z.object({ action: z.literal("guest"), number: z.string().max(20).optional() });
const logoutSchema = z.object({ action: z.literal("logout") });
const changePasswordSchema = z.object({
  action: z.literal("changePassword"),
  oldPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "New password must be at least 8 characters").max(128)
    .regex(/[A-Z]/, "New password must contain at least one uppercase letter")
    .regex(/[a-z]/, "New password must contain at least one lowercase letter")
    .regex(/[0-9]/, "New password must contain at least one number"),
  endOtherSessions: z.boolean().optional(),
});
const actionSchema = z.discriminatedUnion("action", [registerSchema, loginSchema, guestSchema, logoutSchema, changePasswordSchema]);

// ---- guest names --------------------------------------------------------------------------------

const takenGuestNames = new Map<string, number>();

/** A guest keeps the number saved on their device when it is valid and free; otherwise gets a random one. */
export function pickGuestName(wanted: unknown, previous: string | null): string {
  const now = Date.now();
  for (const [name, at] of takenGuestNames) if (now - at > 24 * 3600_000) takenGuestNames.delete(name);
  let name = typeof wanted === "string" && /^\d{4,10}$/.test(wanted) ? `Guest-${wanted}` : "";
  if (!isGuestName(name) || (takenGuestNames.has(name) && previous !== name)) {
    do name = `Guest-${crypto.randomInt(100000, 1000000)}`;
    while (takenGuestNames.has(name));
  }
  takenGuestNames.set(name, now);
  return name;
}

// ---- router ------------------------------------------------------------------------------------

export function authRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const body = parseBody(actionSchema, req.body);

      if (body.action === "register") {
        rateLimit("register", clientIp(req));
        validateUsername(body.username);
        if (await services.users.existsCaseInsensitive(body.username)) throw errors.conflict("Username already exists", "username_taken");
        const salt = newSalt();
        const user = await services.users.create(body.username, hashPassword(body.password, salt), salt);
        await services.notifications.create(user.username, { type: "welcome", message: `Welcome to WeildBuild, ${user.username}! Have fun playing!`, from: "WeildBuild", title: "Welcome to WeildBuild!" }).catch(() => null);
        const token = await services.sessions.create(user.username);
        setSessionCookie(res, token);
        res.status(201).json({ success: true, user: stripSensitive(user), sessionToken: token });
        return;
      }

      if (body.action === "login") {
        const account = body.username.toLowerCase().slice(0, 30);
        rateLimit("login", `${clientIp(req)}_${account}`);
        rateLimit("login", account);
        const user = await services.users.get(body.username);
        const ok = user && !user.is_guest && verifyPassword(body.password, user.password, user.salt, user.hash_version);
        if (!ok) throw errors.unauthorized("Invalid username or password");
        if (user.banned.is_banned) {
          const until = user.banned.until ? Date.parse(user.banned.until) : NaN;
          const expired = Number.isFinite(until) && until <= Date.now();
          if (!expired) {
            throw errors.forbidden(`Account is banned: ${user.banned.reason || "No reason given"}`, "banned", { banned: true, reason: user.banned.reason || "No reason given", ...(user.banned.until ? { until: user.banned.until } : {}) });
          }
          await services.users.update(user.username, { banned: { is_banned: false, reason: "" } });
          user.banned = { is_banned: false, reason: "" };
        }
        // Housekeeping on every login: upgrade legacy hashes, grant the free starter items, stamp last_login.
        if (user.hash_version < 1) {
          user.salt = newSalt();
          user.password = hashPassword(body.password, user.salt);
          user.hash_version = 1;
        }
        if (!STARTER_ITEMS.every((id) => user.items_owned.includes(id))) {
          user.items_owned = [...new Set([...user.items_owned, ...STARTER_ITEMS])];
        }
        user.last_login = new Date().toISOString();
        await services.users.save(user);
        rateLimitReset("login", `${clientIp(req)}_${account}`);
        rateLimitReset("login", account);
        const token = await services.sessions.create(user.username);
        setSessionCookie(res, token);
        res.json({ success: true, user: stripSensitive(user), sessionToken: token });
        return;
      }

      if (body.action === "guest") {
        rateLimit("guest", clientIp(req));
        const previousUser = await services.sessions.verify(tokenFromRequest(req) || undefined);
        const previousName = previousUser && isGuestName(previousUser) ? previousUser : null;
        const username = pickGuestName(body.number, previousName);
        const user = await services.users.get(username);
        const token = await services.sessions.create(username);
        setSessionCookie(res, token);
        res.json({ success: true, user: stripSensitive(user!), sessionToken: token });
        return;
      }

      if (body.action === "logout") {
        const a = authOf(req);
        if (a.token) await services.sessions.delete(a.token);
        clearSessionCookie(res);
        res.json({ success: true });
        return;
      }

      if (body.action === "changePassword") {
        const username = requireAuth(req, res);
        if (!username) return;
        if (authOf(req).isGuest) throw errors.forbidden("Guest sessions don't have a password. Create a free account instead!", "guest_restricted");
        const user = await services.users.get(username);
        if (!user) throw errors.notFound("User not found.");
        if (!verifyPassword(body.oldPassword, user.password, user.salt, user.hash_version)) throw errors.unauthorized("Current password is incorrect.");
        user.salt = newSalt();
        user.password = hashPassword(body.newPassword, user.salt);
        user.hash_version = 1;
        await services.users.save(user);
        await services.sessions.delete(authOf(req).token || "");
        if (body.endOtherSessions) await services.sessions.deleteAllFor(username, undefined);
        const token = await services.sessions.create(username);
        setSessionCookie(res, token);
        res.json({ success: true, sessionToken: token, activeSessions: await services.sessions.countFor(username) });
        return;
      }
    })
  );

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const username = await services.sessions.verify(tokenFromRequest(req) || undefined);
      res.json({ authenticated: !!username, username: username || null });
    })
  );

  return router;
}

