// WeildBuild server, feature: users.
//   GET /api/users?username=   own profile (full) or another player's public profile
//   GET /api/users?key=        public profile by USER-<key>
//   PUT /api/users             update the signed-in profile (allowed fields only)

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, requireAllowedOrigin, clientIp } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, authOf, requireAccount } from "../core/auth";
import { smallJson } from "../shared/safety";
import { filterUserUpdates, stripSensitive } from "../db/repos/users";
import { publicProfile } from "./friends";
import type { Services } from "../services";

const updateSchema = z.record(z.string(), z.unknown());

export function usersRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", clientIp(req));
      const viewer = authOf(req).username;
      const key = qp(req, "key");
      if (key !== null) {
        const user = await services.users.getByKey(key);
        if (!user) throw errors.notFound("User not found");
        res.json(publicProfile(user, viewer));
        return;
      }
      // No username: the signed-in user asks for their own profile (what the client does on every boot).
      const username = qp(req, "username") ?? viewer;
      if (username === null) throw errors.unauthorized();
      const user = await services.users.get(username);
      if (!user) throw errors.notFound("User not found");
      res.json(viewer === user.username ? stripSensitive(user) : publicProfile(user, viewer));
    })
  );

  router.put(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAccount(req, res);
      if (!username) return;
      rateLimit("general_api", username);
      const body = parseBody(updateSchema, req.body);
      if (body.avatar !== undefined && !smallJson(body.avatar)) throw errors.badRequest("Avatar data is too large.", "too_large");
      if (body.visual_settings !== undefined && !smallJson(body.visual_settings)) throw errors.badRequest("Settings are too large.", "too_large");
      const patch = filterUserUpdates(body, false);
      const user = patch && Object.keys(patch).length > 0 ? await services.users.update(username, patch) : await services.users.get(username);
      if (!user) throw errors.notFound("User not found");
      if (Object.keys(patch).length > 0) await services.events.emit("user:updated", { username });
      res.json({ success: true, user: stripSensitive(user), changed: Object.keys(patch) });
    })
  );

  return router;
}
