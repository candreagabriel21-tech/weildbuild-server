// WeildBuild Main, /auth routes (faithful port of the Next.js
// auth API route; now returns JWT tickets as the session token)
import { Router } from "express";
import { z } from "zod";
import {
  createUser, verifyLogin, getUser, saveUser,
  secureHashPassword, generateSalt, validateUsername, verifyPassword, stripSensitiveFields,
  isGuestUser, createGuestUser, purgeGuestUser,
} from "../../db/users";
import { createNotification } from "../../db/data";
import {
  createSession, verifySession, deleteSession, deleteUserSessions, countUserSessions,
} from "../../db/sessions";
import { requireRateLimit, resetRateLimit } from "../../db/ratelimits";
import { safeHandler, validateBody, clientIp } from "../../shared/http";
import { requireAuth, originOk, setSessionCookie, clearSessionCookie, extractToken } from "../middleware";

export const authRouter = Router();

const registerSchema = z.object({
  action: z.literal("register"),
  username: z.string().min(3).max(20).regex(/^[a-zA-Z0-9_]+$/, "Username can only contain letters, numbers, and underscores"),
  password: z.string().min(6, "Password must be at least 6 characters").max(128),
});
const loginSchema = z.object({
  action: z.literal("login"),
  username: z.string().min(1, "Username is required"),
  password: z.string().min(1, "Password is required"),
});
const changePasswordSchema = z.object({
  action: z.literal("changePassword"),
  username: z.string().min(1),
  oldPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string()
    .min(8, "New password must be at least 8 characters").max(128)
    .regex(/[A-Z]/, "New password must contain at least one uppercase letter")
    .regex(/[a-z]/, "New password must contain at least one lowercase letter")
    .regex(/[0-9]/, "New password must contain at least one number"),
  endOtherSessions: z.boolean().default(false),
});
const logoutSchema = z.object({ action: z.literal("logout") });
// v1.9.2: "Continue as Guest" - creates an ephemeral Guest-NNNN account.
// No username/password from the client: the server invents both (the
// password is random and unknown to anyone, so the account can never be
// logged into again). Deleting on Sign Out is handled by the logout branch.
const guestSchema = z.object({ action: z.literal("guest"), number: z.string().max(20).optional() });
const authActionSchema = z.discriminatedUnion("action", [registerSchema, loginSchema, changePasswordSchema, logoutSchema, guestSchema]);

// POST /auth, register | login | changePassword | logout
authRouter.post("/", safeHandler(async (req, res) => {
  if (!originOk(req, res)) return;

  const parsed = validateBody(authActionSchema, req.body, res);
  if ("error" in parsed) return;
  const body = parsed.data;

  // REGISTER
  if (body.action === "register") {
    const rl = await requireRateLimit("register", clientIp(req));
    if (rl) return res.status(rl.status).json({ code: rl.code, error: rl.error, retryAfter: rl.retryAfter });

    const { username, password: pwd } = body;
    const usernameValidation = validateUsername(username);
    if (!usernameValidation.valid) return res.status(400).json({ error: usernameValidation.error });
    if (!pwd || pwd.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

    const result = await createUser(username, pwd);
    if (result.error) return res.status(400).json({ error: result.error });

    const { user } = result;
    if (!user) return res.status(500).json({ error: "Failed to create user" });

    // v1.9.3: the welcome letter. A copy lands in the new player's
    // notification inbox; the CLIENT shows the big welcome popup once,
    // right after signup (it flags it locally at registration time, so
    // this row is the permanent keepsake, not the trigger).
    try {
      await createNotification(username, "welcome", `Welcome to WeildBuild, ${username}! Have fun playing!`, "WeildBuild", {
        title: "Welcome to WeildBuild!",
      });
    } catch {
      // A missing welcome row must never block registration.
    }

    const token = await createSession(username);
    setSessionCookie(res, token);
    return res.json({ success: true, user: stripSensitiveFields(user), sessionToken: token });
  }

  // LOGIN
  if (body.action === "login") {
    const { username, password: pwd } = body;
    // Keyed by IP + account, so a stranger's wrong guesses can't lock you out.
    const account = username.toLowerCase().slice(0, 30);
    const attemptKey = `${clientIp(req)}_${account}`;
    const rl = (await requireRateLimit("login", attemptKey))
      || (await requireRateLimit("login_account", account));
    if (rl) return res.status(rl.status).json({ code: rl.code, error: rl.error, retryAfter: rl.retryAfter });

    const result = await verifyLogin(username, pwd);
    if (result.error) {
      // v1.4.2 BAN VISIBILITY FIX: banned logins return 403 (Forbidden), not
      // 401 (Unauthorized). The client's apiFetch treats ANY 401 on a write
      // as "stale session" and swaps the real message for "Session expired.
      // Please log in again.", so banned players never saw WHY. With 403 the
      // client surfaces this error verbatim: "Account is banned: <reason>".
      // (verifyLogin's message starts with "Account is banned" when banned.)
      const banned = result.error.startsWith("Account is banned");
      if (banned) {
        const reason = result.error.slice("Account is banned:".length).trim() || "No reason given";
        // v1.2.1: include the expiry (if any) so the client ban card can
        // say "Banned until <date>" vs "Banned Permanently".
        const bannedUser = await getUser(username);
        const until = (bannedUser?.banned as any)?.until;
        return res.status(403).json({
          error: result.error,
          banned: true,
          reason,
          ...(typeof until === "string" && until ? { until } : {}),
        });
      }
      return res.status(401).json({ error: result.error });
    }

    const { user } = result;
    if (!user) return res.status(500).json({ error: "Login failed" });

    await resetRateLimit(`login_${attemptKey}`);
    await resetRateLimit(`login_account_${account}`);
    const token = await createSession(username);
    setSessionCookie(res, token);
    return res.json({ success: true, user: stripSensitiveFields(user), sessionToken: token });
  }

  // GUEST (v1.9.2)
  if (body.action === "guest") {
    const rl = await requireRateLimit("guest", clientIp(req));
    if (rl) return res.status(rl.status).json({ code: rl.code, error: rl.error, retryAfter: rl.retryAfter });

    const old = extractToken(req);
    const previous = old ? await verifySession(old) : null;
    const { user } = createGuestUser(body.number, previous);
    const token = await createSession(user.username);
    setSessionCookie(res, token);
    return res.json({ success: true, user: stripSensitiveFields(user), sessionToken: token });
  }

  // CHANGE PASSWORD
  if (body.action === "changePassword") {
    const { username: targetUser, oldPassword, newPassword, endOtherSessions } = body;

    const currentSessionToken = extractToken(req);
    const sessionUser = currentSessionToken ? await verifySession(currentSessionToken) : null;
    if (!sessionUser) return res.status(401).json({ error: "Authentication required." });
    if (sessionUser !== targetUser) return res.status(403).json({ error: "You can only change your own password." });

    // v1.9.2: guests have an unguessable random password nobody knows -
    // changing it would turn the ephemeral account into a permanent one.
    if (await isGuestUser(targetUser)) {
      return res.status(403).json({ error: "Guest sessions don't have a password. Create a free account instead!" });
    }

    const user = await getUser(targetUser);
    if (!user) return res.status(404).json({ error: "User not found." });

    const isValid = verifyPassword(oldPassword, user.password, user.salt, user.hash_version);
    if (!isValid) return res.status(401).json({ error: "Current password is incorrect." });

    const newSalt = generateSalt();
    user.password = secureHashPassword(newPassword, newSalt);
    user.salt = newSalt;
    user.hash_version = 1;
    await saveUser(targetUser, user);

    if (endOtherSessions) {
      await deleteUserSessions(targetUser, currentSessionToken);
    }
    if (currentSessionToken) await deleteSession(currentSessionToken);

    const newToken = await createSession(targetUser);
    const activeSessionCount = await countUserSessions(targetUser);
    setSessionCookie(res, newToken);
    return res.json({ success: true, sessionToken: newToken, activeSessions: activeSessionCount });
  }

  // LOGOUT
  if (body.action === "logout") {
    const token = extractToken(req);
    // v1.9.2 GUEST PURGE: signing out of a guest session deletes the
    // account and every trace of it ("the moment they log out, everything
    // is deleted"). purgeGuestUser also removes ALL of its sessions,
    // including this one. Non-guests keep the normal single-session delete.
    let username: string | null = null;
    if (token) {
      // The player asked to sign out. If the session cannot be looked up
      // right now (database unreachable) that must not turn the logout into
      // an error: deleteSession() below is best-effort and the client drops
      // its ticket regardless, so the player gets the sign-out they asked for.
      try {
        username = await verifySession(token);
      } catch {
        username = null;
      }
    }
    if (username && (await isGuestUser(username))) {
      await purgeGuestUser(username);
    } else if (token) {
      await deleteSession(token);
    }
    clearSessionCookie(res);
    return res.json({ success: true });
  }

  return res.status(400).json({ error: "Unknown action" });
}));

// GET /auth, session verification.
// Three answers, and they must never be confused:
//   200 { authenticated: true }   the session is valid
//   200 { authenticated: false }  the session is DEFINITIVELY gone
//   503 session_check_unavailable the check failed (database unreachable);
//                                 clients keep their login and try again.
// verifySession throws for the third case; safeHandler turns it into the 503.
authRouter.get("/", safeHandler(async (req, res) => {
  const token = extractToken(req);
  if (!token) return res.json({ authenticated: false });
  const username = await verifySession(token);
  if (!username) return res.json({ authenticated: false });
  return res.json({ authenticated: true, username });
}));
