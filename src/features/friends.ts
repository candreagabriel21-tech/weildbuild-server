// WeildBuild server, feature: friends.
//   GET  /api/friends?username=     own relationship lists
//   GET  /api/friends?search=       find players
//   POST /api/friends               { action: request | cancel | accept | decline | remove | block | unblock | game_invite }
// Every relationship change is published on the event bus; the realtime module pushes it to
// every open socket of BOTH users, so an unfriend is seen by the other person immediately.

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, requireAllowedOrigin, clientIp } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, authOf, requireAccount } from "../core/auth";
import { withLock } from "../core/lock";
import { cleanText, isGuestName } from "../shared/safety";
import { stripSensitive, type ApiUser, type PublicUser } from "../db/repos/users";
import type { FriendChange } from "../db/repos/friends";
import type { Services } from "../services";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("request"), to: z.string().min(1).max(40) }),
  z.object({ action: z.literal("cancel"), to: z.string().min(1).max(40) }),
  z.object({ action: z.literal("accept"), from: z.string().min(1).max(40) }),
  z.object({ action: z.literal("decline"), from: z.string().min(1).max(40) }),
  z.object({ action: z.literal("remove"), friend: z.string().min(1).max(40) }),
  z.object({ action: z.literal("block"), target: z.string().min(1).max(40) }),
  z.object({ action: z.literal("unblock"), target: z.string().min(1).max(40) }),
  z.object({ action: z.literal("game_invite"), to: z.string().min(1).max(40), gameId: z.string().min(1).max(64), instanceId: z.string().max(64).optional() }),
]);

/** What the other person's profile looks like to `viewer` (respecting privacy and blocks). */
export function publicProfile(user: ApiUser, viewer: string | null): PublicUser {
  const safe = stripSensitive(user);
  const hidden = !user.profile_visible && viewer !== user.username;
  const viewerBlocked = viewer ? user.blocked_users.includes(viewer) : false;
  return {
    ...safe,
    ...(hidden ? { description: "", friends: [], friend_requests: [], sent_requests: [], items_owned: [] } : {}),
    ...(viewerBlocked ? { friends: [], friend_requests: [], sent_requests: [] } : {}),
    // Relationship lists are private: a viewer only ever sees their own relationship to this user.
    ...(viewer !== user.username ? { friends: [], friend_requests: [], sent_requests: [], blocked_users: [] } : {}),
    user_key: hidden ? null : user.user_key,
  };
}

/** Push a relationship change to both users. `state.a` belongs to `change.a`, `state.b` to `change.b`. */
export function pushFriendChange(services: Services, change: FriendChange): void {
  services.push.toUser(change.a, "social:update", { kind: change.kind, other: change.b, autoAccepted: change.autoAccepted === true, relationship: change.state.a });
  services.push.toUser(change.b, "social:update", { kind: change.kind, other: change.a, autoAccepted: change.autoAccepted === true, relationship: change.state.b });
}

export function friendsRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", clientIp(req));
      const search = qp(req, "search");
      if (search !== null) {
        rateLimit("search", clientIp(req));
        const viewer = authOf(req).username;
        const results = await services.users.search(cleanText(search, 40), 20);
        res.json(results.filter((u) => !isGuestName(u.username)).map((u) => publicProfile(u, viewer)));
        return;
      }
      const username = requireAccount(req, res);
      if (!username) return;
      const user = await services.users.get(username);
      if (!user) throw errors.notFound("User not found");
      res.json({ friends: user.friends, friend_requests: user.friend_requests, sent_requests: user.sent_requests, blocked_users: user.blocked_users });
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAccount(req, res);
      if (!username) return;
      const body = parseBody(actionSchema, req.body);
      rateLimit("general_api", username);

      // Invites are not a relationship change: persist to the inbox and push a toast.
      if (body.action === "game_invite") {
        const target = await services.users.get(body.to);
        if (!target || isGuestName(target.username)) throw errors.notFound("Player not found.");
        if (!target.friends.includes(username) || target.blocked_users.includes(username)) throw errors.forbidden("You can only invite your friends.", "not_friends");
        const game = await services.games.get(body.gameId, false);
        const name = game?.name || (body.gameId.startsWith("preadded-") ? "a game" : null);
        if (!name) throw errors.notFound("Game not found.");
        const n = await services.notifications.create(target.username, {
          type: "game_invite",
          message: `${username} invited you to play "${name}".`,
          from: username,
          title: `${username} invited you to play!`,
          gameId: body.gameId,
          instanceId: body.instanceId || "",
        });
        services.push.toUser(target.username, "game:invite", { from: username, to: target.username, gameId: body.gameId, gameName: name.slice(0, 50), instanceId: body.instanceId || undefined, notificationId: n?.id });
        res.json({ success: true });
        return;
      }

      const other = "to" in body ? body.to : "from" in body ? body.from : "friend" in body ? body.friend : body.target;
      const change = await withLock([`friends:${username}`, `friends:${other}`], async () => {
        const friends = services.friends;
        switch (body.action) {
          case "request": return friends.request(username, body.to);
          case "cancel": return friends.cancel(username, body.to);
          case "accept": return friends.accept(username, body.from);
          case "decline": return friends.decline(username, body.from);
          case "remove": return friends.remove(username, body.friend);
          case "block": return friends.block(username, body.target);
          case "unblock": return friends.unblock(username, body.target);
        }
      });
      const fresh = await services.users.get(username);
      await services.events.emit("social:changed", { a: change.a, b: change.b, kind: change.kind });
      pushFriendChange(services, change);
      res.json({ success: true, kind: change.kind, autoAccepted: change.autoAccepted === true, user: fresh ? stripSensitive(fresh) : null, relationship: change.state.a });
    })
  );

  return router;
}
