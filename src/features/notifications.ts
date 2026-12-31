// WeildBuild server, feature: notifications (inbox).
//   GET  /api/notifications           the signed-in user's inbox + unread count
//   POST /api/notifications            { action: "markRead" } | { action: "clear" }

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, requireAllowedOrigin } from "../core/http";
import { attachAuth, requireAccount } from "../core/auth";
import type { Services } from "../services";

export function notificationsRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (_req: Request, res: Response) => {
      const username = requireAccount(_req, res);
      if (!username) return;
      const notifications = await services.notifications.listFor(username);
      res.json({ notifications, unread: notifications.filter((n) => !n.read).length });
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAccount(req, res);
      if (!username) return;
      const body = parseBody(z.discriminatedUnion("action", [z.object({ action: z.literal("markRead") }), z.object({ action: z.literal("clear") })]), req.body);
      if (body.action === "markRead") {
        res.json({ success: true, changed: await services.notifications.markAllRead(username) });
      } else {
        res.json({ success: true, changed: await services.notifications.deleteAllFor(username) });
      }
    })
  );

  return router;
}
