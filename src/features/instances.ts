// WeildBuild server, feature: instances (joining a game).
//   POST /api/instances/join   { gameId, instanceId? }  -> { roomId, gameId, created }
//   GET  /api/instances        live rooms (id, game, players); ?gameId= to filter
// The REST call places the player in a room; the client then emits `room:join { roomId }`
// on its socket. Placement is in memory only, so a join can never block or hide anything.

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, requireAllowedOrigin } from "../core/http";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAuth } from "../core/auth";
import { errors } from "../core/errors";
import type { Services } from "../services";

/** Built-in games the client ships with; they have no database row. */
export const PREADDED_GAMES: Record<string, { name: string; maxPlayers: number }> = {
  "preadded-build-to-survive": { name: "Build to Survive", maxPlayers: 4 },
  "preadded-tower-sword-fight": { name: "Tower Sword Fight", maxPlayers: 1 },
};

const joinSchema = z.object({
  gameId: z.string().min(1).max(64),
  instanceId: z.string().min(1).max(64).optional(),
  avatar: z.unknown().optional(),
});

export function instancesRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.post(
    "/join",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAuth(req, res);
      if (!username) return;
      rateLimit("join_instance", username);
      const body = parseBody(joinSchema, req.body);
      const { gameId } = body;

      let maxPlayers: number | undefined;
      let gameName: string;
      if (gameId.startsWith("preadded-")) {
        const preset = PREADDED_GAMES[gameId];
        if (!preset) throw errors.notFound("Game not found");
        maxPlayers = preset.maxPlayers;
        gameName = preset.name;
      } else {
        const game = await services.games.get(gameId, false);
        if (!game) throw errors.notFound("Game not found");
        maxPlayers = game.extra.max_players;
        gameName = game.name;
      }

      let created = false;
      let roomId: string;
      if (body.instanceId && services.rooms.isJoinable(body.instanceId)) {
        // Join a friend's session. A session that ended or filled up falls back to normal placement.
        roomId = body.instanceId;
      } else if (body.instanceId) {
        const target = services.rooms.get(body.instanceId);
        if (target && target.players.size >= target.maxPlayers) {
          res.status(409).json({ error: "That session is full.", code: "room_full" });
          return;
        }
        roomId = services.rooms.findOrCreate(gameId, maxPlayers).id;
        created = false;
      } else {
        const placed = services.rooms.findOrCreateWithStatus(gameId, maxPlayers);
        if (placed.room.players.size >= placed.room.maxPlayers) {
          res.status(503).json({ error: "All sessions of this game are full right now. Try again in a moment.", code: "no_room" });
          return;
        }
        created = placed.created;
        roomId = placed.room.id;
      }
      const room = services.rooms.get(roomId)!;
      if (!gameId.startsWith("preadded-")) await services.games.incrementPlays(gameId);
      res.json({ roomId, gameId, gameName, created, players: room.players.size, maxPlayers: room.maxPlayers });
    })
  );

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const gameId = qp(req, "gameId");
      const rooms = services.rooms.list().filter((r) => !gameId || r.gameId === gameId);
      res.json({ instances: rooms.map((r) => ({ id: r.id, gameId: r.gameId, players: r.players, maxPlayers: r.maxPlayers, created: new Date(r.created).toISOString() })) });
    })
  );

  return router;
}
