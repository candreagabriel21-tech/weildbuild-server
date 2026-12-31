// WeildBuild server, feature: votes (admins post update ideas, players vote yes/no anonymously).
//   GET  /api/votes                      ideas with counts and the caller's own vote
//   POST /api/votes                      { ideaId, value: 1 | -1 | 0 }  (0 = retract)
//   POST /api/admin/votes                { action: create | stamp | close, ... }  (admin)

import { Router, type Request, type Response } from "express";
import crypto from "crypto";
import { z } from "zod";
import { asyncHandler, parseBody, requireAllowedOrigin } from "../core/http";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAccount, requireAdmin } from "../core/auth";
import { errors } from "../core/errors";
import { cleanText } from "../shared/safety";
import type { Services } from "../services";

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

function ideaRow(r: Record<string, unknown>, yes: number, no: number, mine: number) {
  const openUntil = iso(r.open_until);
  const closed = r.closed === true || (openUntil !== null && Date.parse(openUntil) <= Date.now());
  return {
    id: String(r.id),
    title: String(r.title || ""),
    message: String(r.message || ""),
    createdBy: String(r.created_by || ""),
    closed,
    stamp: String(r.stamp || ""),
    stampedBy: String(r.stamped_by || ""),
    stampedAt: iso(r.stamped_at),
    openUntil,
    closedAt: iso(r.closed_at),
    createdAt: iso(r.created_at),
    votes: { yes, no },
    myVote: mine,
  };
}

export function votesRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      rateLimit("general_api", req.ip || "unknown");
      const me = (req as { auth?: { username: string | null } }).auth?.username ?? null;
      const ideas = await services.db.query("SELECT * FROM vote_ideas ORDER BY created_at DESC LIMIT 200");
      const counts = await services.db.query("SELECT idea_id, value, count(*)::int AS n FROM vote_votes GROUP BY idea_id, value");
      const mineRows = me ? await services.db.query("SELECT idea_id, value FROM vote_votes WHERE username = $1", [me]) : { rows: [] };
      const mine = new Map(mineRows.rows.map((r) => [String(r.idea_id), Number(r.value)]));
      res.json(ideas.rows.map((r) => {
        let yes = 0, no = 0;
        for (const c of counts.rows) if (c.idea_id === r.id) (Number(c.value) > 0 ? (yes += Number(c.n)) : (no += Number(c.n)));
        return ideaRow(r, yes, no, mine.get(String(r.id)) ?? 0);
      }));
    })
  );

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAccount(req, res);
      if (!username) return;
      rateLimit("general_api", username);
      const body = parseBody(z.object({ ideaId: z.string().min(1).max(64), value: z.union([z.literal(1), z.literal(-1), z.literal(0)]) }), req.body);
      const idea = await services.db.query("SELECT id, closed, open_until FROM vote_ideas WHERE id = $1", [body.ideaId]);
      if (!idea.rows[0]) throw errors.notFound("Idea not found");
      const openUntil = iso(idea.rows[0].open_until);
      if (idea.rows[0].closed === true || (openUntil && Date.parse(openUntil) <= Date.now())) throw errors.badRequest("Voting on this idea is closed.");
      if (body.value === 0) {
        await services.db.query("DELETE FROM vote_votes WHERE idea_id = $1 AND username = $2", [body.ideaId, username]);
      } else {
        await services.db.query(
          "INSERT INTO vote_votes (id, idea_id, username, value) VALUES ($1, $2, $3, $4) ON CONFLICT (idea_id, username) DO UPDATE SET value = EXCLUDED.value, timestamp = now()",
          [`${body.ideaId}:${username}`, body.ideaId, username, body.value]
        );
      }
      res.json({ success: true, ideaId: body.ideaId, myVote: body.value });
    })
  );

  router.post(
    "/admin",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const me = await requireAdmin(services, req, res);
      if (!me) return;
      const body = parseBody(z.discriminatedUnion("action", [
        z.object({ action: z.literal("create"), title: z.string().min(1).max(100), message: z.string().min(1).max(2000), openUntil: z.string().datetime().optional() }),
        z.object({ action: z.literal("stamp"), id: z.string().min(1).max(64), stamp: z.enum(["approved", "not_approved", "considering", "implemented"]) }),
        z.object({ action: z.literal("close"), id: z.string().min(1).max(64) }),
      ]), req.body);
      if (body.action === "create") {
        const id = crypto.randomBytes(6).toString("hex");
        await services.db.query("INSERT INTO vote_ideas (id, title, message, created_by, open_until) VALUES ($1, $2, $3, $4, $5::timestamptz)", [id, cleanText(body.title, 100), cleanText(body.message, 2000), me.username, body.openUntil ?? null]);
        res.status(201).json({ success: true, id });
      } else if (body.action === "stamp") {
        await services.db.query("UPDATE vote_ideas SET stamp = $2, stamped_by = $3, stamped_at = now() WHERE id = $1", [body.id, body.stamp, me.username]);
        res.json({ success: true });
      } else {
        await services.db.query("UPDATE vote_ideas SET closed = true, closed_at = now() WHERE id = $1", [body.id]);
        res.json({ success: true });
      }
    })
  );

  return router;
}
