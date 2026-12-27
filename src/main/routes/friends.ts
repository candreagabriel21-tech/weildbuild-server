// ═══════════════════════════════════════════════════════════
// WeildBuild Main, /friends routes (faithful port of the Next.js
// friends API route). ALL friend actions REQUIRE authentication;
// the server determines identity from the session, NEVER from the
// request body alone.
// ═══════════════════════════════════════════════════════════
import { Router, Request } from "express";
import { z } from "zod";
import {
  getUser, saveUser, searchUsers, stripSensitiveFields, sanitizeString, isGuestUser,
} from "../../db/users";
import {
  sendFriendRequest, acceptFriendRequest, declineFriendRequest,
  removeFriend, cancelFriendRequest, saveDMMessage, getDMMessages, createNotification,
} from "../../db/data";
import { requireRateLimit } from "../../db/ratelimits";
import { safeHandler, validateBody, clientIp } from "../../shared/http";
import { attachUser, requireAuth, originOk } from "../middleware";
import { publicProfile, isGuestName } from "../../shared/safety";
import { getGame } from "../../db/data";
import { withUserLock } from "../../shared/lock";

export const friendsRouter = Router();

// Attach req.authUser (session identity) for every request
friendsRouter.use(attachUser);

const friendActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("request"), from: z.string().min(1), to: z.string().min(1) }),
  z.object({ action: z.literal("cancel"), from: z.string().min(1), to: z.string().min(1) }),
  z.object({ action: z.literal("accept"), username: z.string().min(1), friend: z.string().min(1) }),
  z.object({ action: z.literal("decline"), username: z.string().min(1), friend: z.string().min(1) }),
  z.object({ action: z.literal("remove"), username: z.string().min(1), friend: z.string().min(1) }),
  z.object({ action: z.literal("block"), username: z.string().min(1), target: z.string().min(1) }),
  z.object({ action: z.literal("unblock"), username: z.string().min(1), target: z.string().min(1) }),
  z.object({
    action: z.literal("send_message"),
    from: z.string().min(1),
    to: z.string().min(1),
    content: z.string().min(1).max(1000),
  }),
  // (user request) multiplayer game invite. Persisted as a notification
  // for the recipient (inbox) + pushed realtime by the sender's client.
  z.object({
    action: z.literal("game_invite"),
    to: z.string().min(1),
    gameId: z.string().min(1),
    gameName: z.string().max(80).optional(),
    link: z.string().max(200).optional(),
    instanceId: z.string().max(64).optional(),
  }),
]);

/** Read a single string query param (empty string counts as absent). */
function qp(req: Request, name: string): string | null {
  const v = req.query[name];
  return typeof v === "string" && v.length > 0 ? v : null;
}

// GET /friends, read friend data. REQUIRES authentication for own data.
friendsRouter.get("/", safeHandler(async (req, res) => {
  const rl = await requireRateLimit("general_api", clientIp(req));
  if (rl) return res.status(429).json({ error: rl.error, retryAfter: rl.retryAfter });

  const username = qp(req, "username");
  const searchQuery = qp(req, "search");
  const action = qp(req, "action");
  const user1 = qp(req, "user1");
  const user2 = qp(req, "user2");

  // Get DM messages, REQUIRES authentication
  if (action === "get_messages" && user1 && user2) {
    const sessionUser = await requireAuth(req, res);
    if (!sessionUser) return;

    // Only allow reading your own messages
    if (sessionUser !== user1 && sessionUser !== user2) {
      return res.status(403).json({ error: "Not authorized." });
    }

    const messages = await getDMMessages(user1, user2);
    return res.json(messages);
  }

  // Search users, public
  if (searchQuery) {
    const results = await searchUsers(searchQuery);
    return res.json(results.map((u: any) => publicProfile(u, (req as any).authUser)));
  }

  // Get friend list, REQUIRES authentication
  if (username) {
    const sessionUser = await requireAuth(req, res);
    if (!sessionUser) return;

    // Only allow reading your own friend data
    if (sessionUser !== username) {
      return res.status(403).json({ error: "Not authorized." });
    }

    const user = await getUser(username);
    if (!user) return res.status(404).json({ error: "User not found" });
    const safe = stripSensitiveFields(user);
    return res.json({
      friends: safe.friends || [],
      friend_requests: safe.friend_requests || [],
      // v1.4.5: outgoing requests so the client can separate Incoming vs
      // Sent (the old API only exposed friend_requests, and the UI treated
      // a received request as one YOU sent).
      sent_requests: safe.sent_requests || [],
    });
  }

  return res.status(400).json({ error: "Username or search required" });
}));

// POST /friends, ALL friend actions. REQUIRES authentication.
friendsRouter.post("/", safeHandler(async (req, res) => {
  // Validate origin
  if (!originOk(req, res)) return;

  // REQUIRE authentication, NO SOFT CHECKS
  const sessionUser = await requireAuth(req, res);
  if (!sessionUser) return;

  // v1.9.2 GUEST GUARD: covers every friend action (request/cancel/accept/
  // decline/remove/block/unblock) AND sending DMs. Guests can still SEARCH
  // players and open their profiles (that's the GET side + /users), they
  // just can't connect with anyone.
  if (await isGuestUser(sessionUser)) {
    return res.status(403).json({ error: "Guests can't add friends or send messages. Create a free account to unlock this!" });
  }

  // Validate with Zod
  const parsed = validateBody(friendActionSchema, req.body, res);
  if ("error" in parsed) return;
  const body = parsed.data;

  // One friend change at a time per player, so simultaneous clicks can't
  // overwrite each other.
  const b: any = body;
  const other = String(b.to ?? b.friend ?? b.target ?? "");
  return withUserLock([sessionUser, other], async () => {
  switch (body.action) {
    case "request": {
      // CRITICAL: "from" MUST match the session user
      if (body.from !== sessionUser) {
        return res.status(403).json({ error: "You can only send requests as yourself." });
      }
      const rl = await requireRateLimit("general_api", sessionUser);
      if (rl) return res.status(429).json({ error: rl.error, retryAfter: rl.retryAfter });

      const result = await sendFriendRequest(body.from, body.to);
      if (result.error) return res.status(400).json(result);
      return res.json({ success: true });
    }

    case "cancel": {
      if (body.from !== sessionUser) {
        return res.status(403).json({ error: "You can only cancel your own requests." });
      }
      const result = await cancelFriendRequest(body.from, body.to);
      if (result.error) return res.status(400).json(result);
      // v1.4.5: return the refreshed user so the client's Sent list updates
      // immediately (it used to keep the cancelled entry until reload).
      const user = await getUser(body.from);
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "accept": {
      if (body.username !== sessionUser) {
        return res.status(403).json({ error: "You can only accept your own friend requests." });
      }
      const result = await acceptFriendRequest(body.username, body.friend);
      if (result.error) return res.status(400).json(result);
      const user = await getUser(body.username);
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "decline": {
      if (body.username !== sessionUser) {
        return res.status(403).json({ error: "You can only decline your own friend requests." });
      }
      const result = await declineFriendRequest(body.username, body.friend);
      if (result.error) return res.status(400).json(result);
      const user = await getUser(body.username);
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "remove": {
      if (body.username !== sessionUser) {
        return res.status(403).json({ error: "You can only remove your own friends." });
      }
      const result = await removeFriend(body.username, body.friend);
      if (result.error) return res.status(400).json(result);
      const user = await getUser(body.username);
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "block": {
      if (body.username !== sessionUser) {
        return res.status(403).json({ error: "You can only block users for yourself." });
      }
      const user = await getUser(body.username);
      const targetUser = await getUser(body.target);
      if (!user || !targetUser) return res.status(404).json({ error: "User not found" });
      if (body.target === body.username) return res.status(400).json({ error: "You can't block yourself." });
      if (!user.blocked_users) user.blocked_users = [];
      if (!user.blocked_users.includes(body.target)) user.blocked_users.push(body.target);
      user.friends = (user.friends || []).filter((f: string) => f !== body.target);
      user.friend_requests = (user.friend_requests || []).filter((f: string) => f !== body.target);
      // v1.4.5: also drop any OUTGOING request toward the blocked user
      user.sent_requests = (user.sent_requests || []).filter((f: string) => f !== body.target);
      await saveUser(body.username, user);
      if (targetUser) {
        targetUser.friends = (targetUser.friends || []).filter((f: string) => f !== body.username);
        targetUser.friend_requests = (targetUser.friend_requests || []).filter((f: string) => f !== body.username);
        targetUser.sent_requests = (targetUser.sent_requests || []).filter((f: string) => f !== body.username);
        await saveUser(body.target, targetUser);
      }
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "unblock": {
      if (body.username !== sessionUser) {
        return res.status(403).json({ error: "You can only unblock users for yourself." });
      }
      const user = await getUser(body.username);
      if (!user) return res.status(404).json({ error: "User not found" });
      user.blocked_users = (user.blocked_users || []).filter((f: string) => f !== body.target);
      await saveUser(body.username, user);
      return res.json({ success: true, user: stripSensitiveFields(user) });
    }

    case "send_message": {
      if (body.from !== sessionUser) {
        return res.status(403).json({ error: "You can only send messages as yourself." });
      }
      // v1.9.2: a guest can never RECEIVE either - nobody can text an
      // account that can't see messages.
      if (await isGuestUser(body.to)) {
        return res.status(403).json({ error: "That player is a guest and can't receive messages." });
      }
      // Rate limit messages
      const rl = await requireRateLimit("send_message", sessionUser);
      if (rl) return res.status(429).json({ error: rl.error, retryAfter: rl.retryAfter });

      // Safety: only friends can message each other (blocking ends a friendship).
      const recipient = await getUser(body.to);
      const me = await getUser(body.from);
      if (!recipient || !(recipient.friends || []).includes(body.from) || (me?.blocked_users || []).includes(body.to)) {
        return res.status(403).json({ error: "You can only message your friends." });
      }

      const sanitizedContent = sanitizeString(body.content, 1000);
      const message = await saveDMMessage(body.from, body.to, sanitizedContent);
      return res.json({ success: true, message });
    }

    case "game_invite": {
      // Sender = the verified session user (never trust a body 'from').
      // Recipient must exist. Creates a notification in THEIR inbox so the
      // invite survives even if they are offline (the realtime push is the
      // instant-delivery path, done by the sender's client).
      const rl = await requireRateLimit("general_api", sessionUser);
      if (rl) return res.status(429).json({ error: rl.error, retryAfter: rl.retryAfter });
      const target = await getUser(body.to);
      if (!target) return res.status(404).json({ error: "Player not found." });
      if (isGuestName(body.to) || !(target.friends || []).includes(sessionUser) || (target.blocked_users || []).includes(sessionUser)) {
        return res.status(403).json({ error: "You can only invite your friends." });
      }
      // The text is built here: nothing the sender typed (name or link) is used.
      const game = await getGame(body.gameId);
      const gameName = game?.name || (body.gameId.startsWith("preadded-") ? "a game" : null);
      if (!gameName) return res.status(404).json({ error: "Game not found." });
      // v1.2.2: persist WHICH game (and session) the invite points at. The
      // recipient's inbox row then shows a Join button that lands in the
      // inviter's actual session instead of a random room of that game.
      const instanceId = typeof body.instanceId === "string" ? body.instanceId.slice(0, 64) : "";
      await createNotification(body.to, "game_invite", `${sessionUser} invited you to play "${gameName}".`, sessionUser, {
        title: `${sessionUser} invited you to play!`,
        gameId: String(body.gameId).slice(0, 64),
        instanceId,
      });
      return res.json({ success: true });
    }
    default:
      return res.status(400).json({ error: "Unknown action" });
  }
  });
}));
