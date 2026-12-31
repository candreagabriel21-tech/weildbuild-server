// WeildBuild server, feature: items (avatar wardrobe).
//   GET  /api/items            catalog (optionally ?type=face|shirt|pants)
//   GET  /api/items?id=        one item
//   POST /api/items            buy { itemId }  (race-safe; the balance changes in one statement)

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, clientIp } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAccount } from "../core/auth";
import { stripSensitive } from "../db/repos/users";
import type { Services } from "../services";

export function itemsRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", clientIp(req));
      const id = qp(req, "id");
      if (id !== null) {
        const item = await services.items.get(id);
        if (!item) throw errors.notFound("Item not found");
        res.json(item);
        return;
      }
      res.json(await services.items.list(qp(req, "type") || undefined));
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const username = requireAccount(req, res);
      if (!username) return;
      rateLimit("general_api", username);
      const body = parseBody(z.object({ itemId: z.string().min(1).max(40) }), req.body);
      const { webuy, item } = await services.items.purchase(username, body.itemId);
      const user = await services.users.get(username);
      res.json({ success: true, webuy, item, user: user ? stripSensitive(user) : null });
    })
  );

  return router;
}
