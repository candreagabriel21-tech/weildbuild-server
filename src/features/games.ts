// WeildBuild server, feature: games.
//   GET    /api/games            list (light rows, no worlds)
//   GET    /api/games?id=        one game WITH its studioState
//   POST   /api/games            publish a new game      { name, description, max_players, studioState, thumbnail }
//   PUT    /api/games            update an owned game    { id, ...fields }
//   DELETE /api/games?id=        delete an owned game
// The creator is ALWAYS the signed-in user; ownership (or admin) is checked on every change.

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, requireAllowedOrigin, clientIp } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAccount, authOf } from "../core/auth";
import { GAME_NAME_MAX, DESCRIPTION_MAX } from "../shared/constants";
import { toApiGame, sanitizeGameMeta, assertValidWorld, decodeLegacyWorldB64, type GameRecord } from "../db/repos/games";
import { base64ToBuffer, isWbworldBuffer } from "../db/repos/wbworld-compat";
import type { Services } from "../services";

const createSchema = z.object({
  name: z.string().max(GAME_NAME_MAX).optional(),
  description: z.string().max(DESCRIPTION_MAX).optional(),
  max_players: z.number().int().min(1).max(50).optional(),
  spawn_point: z.array(z.number()).length(3).optional(),
  thumbnail: z.string().max(300_000).optional(),
  game_mode: z.string().max(40).optional(),
  studioState: z.unknown().optional(),
  world_b64: z.string().max(6_000_000).optional(),
});

const updateSchema = createSchema.extend({ id: z.string().min(1).max(64) });

/** Turn a request body into { meta, studioState }. Accepts a plain studioState or a legacy encrypted world_b64. */
function extractWorld(body: z.infer<typeof createSchema>): { meta: ReturnType<typeof sanitizeGameMeta>; studioState: unknown | undefined } {
  const meta = sanitizeGameMeta(body as unknown as Record<string, unknown>);
  if (body.studioState !== undefined && body.studioState !== null) {
    assertValidWorld(body.studioState);
    return { meta, studioState: body.studioState };
  }
  if (typeof body.world_b64 === "string" && body.world_b64.length > 0) {
    const buf = base64ToBuffer(body.world_b64);
    if (!buf || !isWbworldBuffer(buf)) throw errors.badRequest("The world file is damaged or not a .wbworld file.", "invalid_world");
    const studioState = decodeLegacyWorldB64(body.world_b64);
    if (!studioState) throw errors.badRequest("The world file could not be read.", "invalid_world");
    return { meta, studioState };
  }
  return { meta, studioState: undefined };
}

async function requireOwned(services: Services, req: Request, res: Response, id: string): Promise<GameRecord | null> {
  const username = requireAccount(req, res);
  if (!username) return null;
  const game = await services.games.get(id, false);
  if (!game) {
    res.status(404).json({ error: "Game not found", code: "not_found" });
    return null;
  }
  if (game.creator === username) return game;
  const me = await services.users.get(username);
  if (me && me.admin_role !== "none") return game;
  res.status(403).json({ error: "You can only change your own games.", code: "forbidden" });
  return null;
}

export function gamesRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", clientIp(req));
      const id = qp(req, "id");
      if (id !== null) {
        const game = await services.games.get(id, true);
        if (!game) throw errors.notFound("Game not found");
        res.json(toApiGame(game));
        return;
      }
      res.json((await services.games.list()).map((g) => toApiGame({ ...g, studioState: undefined })));
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAccount(req, res);
      if (!username) return;
      rateLimit("create_game", clientIp(req));
      const body = parseBody(createSchema, req.body);
      const { meta, studioState } = extractWorld(body);
      const game = await services.games.create({
        name: body.name || "Untitled Game",
        description: body.description || "",
        creator: username,
        meta,
        studioState,
      });
      await services.events.emit("game:changed", { id: game.id, creator: username, change: "created" });
      res.status(201).json(toApiGame(game));
    })
  );

  router.put(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      rateLimit("general_api", authOf(req).username || clientIp(req));
      const body = parseBody(updateSchema, req.body);
      const existing = await requireOwned(services, req, res, body.id);
      if (!existing) return;
      const { meta, studioState } = extractWorld(body);
      const game = await services.games.update(body.id, {
        name: body.name,
        description: body.description,
        meta,
        studioState,
      });
      if (!game) throw errors.notFound("Game not found");
      await services.events.emit("game:changed", { id: game.id, creator: game.creator, change: "updated" });
      res.json(toApiGame(game));
    })
  );

  router.delete(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      if (!requireAccount(req, res)) return; // 401/403 before any body validation
      rateLimit("general_api", authOf(req).username || clientIp(req));
      const id = qp(req, "id");
      if (id === null) throw errors.badRequest("Game ID required");
      const existing = await requireOwned(services, req, res, id);
      if (!existing) return;
      // Anybody still playing it is sent home by the room manager.
      services.rooms.closeGame(id);
      const ok = await services.games.delete(id);
      if (!ok) throw errors.internal("Failed to delete game");
      await services.events.emit("game:changed", { id, creator: existing.creator, change: "deleted" });
      res.json({ success: true, id });
    })
  );

  return router;
}
