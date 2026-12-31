// WeildBuild server, feature: bootstrap.
//   GET /api/bootstrap   everything the app needs on boot in ONE request:
//   version gate, the signed-in user (if any), the games list, the item catalog, the inbox.

import { Router, type Request, type Response } from "express";
import { asyncHandler, clientIp } from "../core/http";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, authOf } from "../core/auth";
import { stripSensitive } from "../db/repos/users";
import { toApiGame } from "../db/repos/games";
import type { Services } from "../services";

export function bootstrapRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", clientIp(req));
      const username = authOf(req).username;
      const [settings, games, items, user, notifications] = await Promise.all([
        services.settings.effective(),
        services.games.list(),
        services.items.list(),
        username ? services.users.get(username) : Promise.resolve(null),
        username ? services.notifications.listFor(username) : Promise.resolve([]),
      ]);
      res.json({
        versionGate: {
          latest: settings.latestVersion,
          minimum: settings.minVersion,
          maintenance: settings.maintenanceMode,
          downloadUrl: settings.downloads.web,
          downloads: settings.downloads,
        },
        user: user ? stripSensitive(user) : null,
        authenticated: !!username,
        games: games.map((g) => toApiGame({ ...g, studioState: undefined })),
        items,
        notifications,
        unread: notifications.filter((n) => !n.read).length,
        server: { version: settings.latestVersion, time: new Date().toISOString() },
      });
    })
  );

  return router;
}
