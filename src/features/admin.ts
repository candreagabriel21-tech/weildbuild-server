// WeildBuild server, feature: admin (moderation, announcements, accounts, settings, backups).
//   GET  /api/admin/users?search=          players with role / ban / warnings
//   GET  /api/admin/reports                open reports
//   GET  /api/admin/status                 rooms, bridge, cache, uptime
//   POST /api/admin/moderate               warn | ban | unban | make_admin | remove_admin
//   POST /api/admin/delete-user            { username, confirm: "YES" }
//   POST /api/admin/announce               letter to all or to listed players (top admin)
//   POST /api/admin/backup                 write a database backup on the computer
//   GET/POST /api/admin/settings           version gate, maintenance mode, download links

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler, parseBody, qp, requireAllowedOrigin } from "../core/http";
import { errors } from "../core/errors";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAdmin, requireTopAdmin } from "../core/auth";
import { cleanText, isGuestName } from "../shared/safety";
import { stripSensitive } from "../db/repos/users";
import type { Services } from "../services";
import { runBackup } from "../db/backup";

const moderateSchema = z.object({
  action: z.enum(["warn", "ban", "unban", "make_admin", "remove_admin"]),
  username: z.string().min(1).max(40),
  message: z.string().max(500).optional(),
  reason: z.string().max(200).optional(),
  durationMinutes: z.number().int().min(1).max(60 * 24 * 365).optional(),
});
const deleteUserSchema = z.object({ username: z.string().min(1).max(40), confirm: z.string() });
const announceSchema = z.object({
  title: z.string().min(1).max(100),
  message: z.string().min(1).max(2000),
  category: z.string().max(40).optional(),
  usernames: z.union([z.literal("all"), z.array(z.string().min(1).max(40)).max(500)]),
});
const settingsSchema = z.object({
  client_latest_version: z.string().max(40).optional(),
  client_min_version: z.string().max(40).optional(),
  download_windows: z.string().max(300).optional(),
  download_macos: z.string().max(300).optional(),
  download_linux: z.string().max(300).optional(),
  download_android: z.string().max(300).optional(),
  download_web: z.string().max(300).optional(),
  maintenance_mode: z.boolean().optional(),
});

export function adminRouter(services: Services, startedAt: number): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.get(
    "/users",
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireAdmin(services, req, res))) return;
      const users = await services.users.list({ search: qp(req, "search") || undefined, limit: 200 });
      res.json(users.filter((u) => !isGuestName(u.username)).map((u) => ({ username: u.username, admin_role: u.admin_role, banned: u.banned, warnings: u.warnings, is_guest: u.is_guest, created: u.created, last_login: u.last_login, description: u.description, avatar: u.avatar })));
    })
  );

  router.get(
    "/reports",
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireAdmin(services, req, res))) return;
      const r = await services.db.query("SELECT * FROM reports ORDER BY created_at DESC LIMIT 200");
      res.json(r.rows);
    })
  );

  router.get(
    "/status",
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireAdmin(services, req, res))) return;
      res.json({
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        db: services.db.kind,
        cache: services.cache.stats(),
        rooms: services.rooms.stats(),
        sockets: services.push.socketCount(),
      });
    })
  );

  router.post(
    "/moderate",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const me = await requireAdmin(services, req, res);
      if (!me) return;
      const body = parseBody(moderateSchema, req.body);
      const target = await services.users.get(body.username);
      if (!target) throw errors.notFound("Player not found");
      if (target.username === me.username && body.action !== "unban") throw errors.badRequest("You can't moderate yourself.");

      switch (body.action) {
        case "warn": {
          if (!body.message) throw errors.badRequest("A warning needs a message.");
          const updated = await services.users.update(target.username, { warnings: target.warnings + 1 });
          await services.notifications.create(target.username, { type: "moderation", message: `Warning from the WeildBuild team: ${cleanText(body.message, 400)}`, from: me.username, title: "You received a warning" });
          await services.events.emit("moderation", { action: "warn", username: target.username, message: cleanText(body.message, 400) });
          res.json({ success: true, user: updated ? stripSensitive(updated) : null });
          return;
        }
        case "ban": {
          if (target.admin_role === "top_admin") throw errors.forbidden("The top admin can't be banned.", "forbidden");
          if (target.admin_role === "admin" && me.admin_role !== "top_admin") throw errors.forbidden("Only the top admin can ban an admin.", "forbidden");
          const until = body.durationMinutes ? new Date(Date.now() + body.durationMinutes * 60_000).toISOString() : undefined;
          const banned = { is_banned: true, reason: cleanText(body.reason || "No reason given", 200), ...(until ? { until } : {}) };
          const updated = await services.users.update(target.username, { banned });
          await services.notifications.create(target.username, { type: "moderation", message: `Your account was banned: ${banned.reason}${until ? ` (until ${until})` : ""}`, from: me.username, title: "Your account was banned" });
          await services.events.emit("moderation", { action: "ban", username: target.username, reason: banned.reason, until });
          res.json({ success: true, user: updated ? stripSensitive(updated) : null });
          return;
        }
        case "unban": {
          const updated = await services.users.update(target.username, { banned: { is_banned: false, reason: "" } });
          res.json({ success: true, user: updated ? stripSensitive(updated) : null });
          return;
        }
        case "make_admin": {
          if (me.admin_role !== "top_admin") throw errors.forbidden("Only the top admin can promote players.", "forbidden");
          const updated = await services.users.update(target.username, { admin_role: "admin" });
          res.json({ success: true, user: updated ? stripSensitive(updated) : null });
          return;
        }
        case "remove_admin": {
          if (me.admin_role !== "top_admin") throw errors.forbidden("Only the top admin can demote admins.", "forbidden");
          const updated = await services.users.update(target.username, { admin_role: "none" });
          await services.events.emit("auth:revoked", { username: target.username, reason: "banned" });
          res.json({ success: true, user: updated ? stripSensitive(updated) : null });
          return;
        }
      }
    })
  );

  router.post(
    "/delete-user",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const me = await requireTopAdmin(services, req, res);
      if (!me) return;
      rateLimit("general_api", me.username);
      const body = parseBody(deleteUserSchema, req.body);
      if (body.confirm !== "YES") throw errors.badRequest("Type YES to confirm deleting this account.");
      const target = await services.users.get(body.username);
      if (!target) throw errors.notFound("Player not found");
      if (target.username === me.username) throw errors.badRequest("You can't delete your own account.");
      if (target.admin_role === "top_admin") throw errors.forbidden("The top admin can't be deleted.", "forbidden");
      const games = await services.games.listByCreator(target.username);
      for (const g of games) services.rooms.closeGame(g.id);
      await services.db.tx([
        { sql: "DELETE FROM game_worlds WHERE game_id IN (SELECT id FROM games WHERE creator = $1)", params: [target.username] },
        { sql: "DELETE FROM games WHERE creator = $1", params: [target.username] },
        { sql: "DELETE FROM sessions WHERE username = $1", params: [target.username] },
        { sql: "DELETE FROM notifications WHERE username = $1", params: [target.username] },
        { sql: "DELETE FROM vote_votes WHERE username = $1", params: [target.username] },
        { sql: "DELETE FROM reports WHERE reporter = $1", params: [target.username] },
        { sql: "DELETE FROM users WHERE username = $1 RETURNING username", params: [target.username] },
      ]);
      services.cache.invalidate(`users:${target.username}`, "games:list");
      services.cache.invalidateByPrefix("sessions:");
      await services.events.emit("auth:revoked", { username: target.username, reason: "deleted" });
      res.json({ success: true, username: target.username, gamesRemoved: games.length });
    })
  );

  router.post(
    "/announce",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const me = await requireTopAdmin(services, req, res);
      if (!me) return;
      rateLimit("announce", me.username);
      const body = parseBody(announceSchema, req.body);
      const title = cleanText(body.title, 100);
      const message = cleanText(body.message, 2000);
      const category = cleanText(body.category || "Announcement", 40);
      let recipients: string[];
      if (body.usernames === "all") {
        const all = await services.users.list({ limit: 5000 });
        recipients = all.filter((u) => !u.is_guest).map((u) => u.username);
      } else {
        recipients = body.usernames;
      }
      let created = 0;
      for (const username of recipients) {
        const n = await services.notifications.create(username, { type: "announcement", message, from: me.username, title, category });
        if (n) created += 1;
      }
      await services.events.emit("announcement", { usernames: body.usernames === "all" ? "all" : recipients, title, message, from: me.username, category });
      res.json({ success: true, recipients: created });
    })
  );

  router.post(
    "/backup",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      if (!(await requireAdmin(services, req, res))) return;
      const result = await runBackup(services, "manual");
      res.json({ success: true, ...result });
    })
  );

  router.get(
    "/settings",
    asyncHandler(async (req: Request, res: Response) => {
      if (!(await requireAdmin(services, req, res))) return;
      res.json(await services.settings.effective());
    })
  );

  router.post(
    "/settings",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const me = await requireAdmin(services, req, res);
      if (!me) return;
      const body = parseBody(settingsSchema, req.body);
      res.json({ success: true, settings: await services.settings.update(body, me.username) });
    })
  );

  return router;
}

