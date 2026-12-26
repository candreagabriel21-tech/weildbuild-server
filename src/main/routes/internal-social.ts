// Server-to-server checks used by Realtime and the Game Hosts.
import { Router } from "express";
import { safeHandler, isInternalRequest } from "../../shared/http";
import { verifySession } from "../../db/sessions";
import { getUser } from "../../db/users";

export const internalSocialRouter = Router();

internalSocialRouter.use((req, res, next) => {
  if (!isInternalRequest(req)) return res.status(401).json({ error: "Unauthorized" });
  next();
});

internalSocialRouter.post("/session", safeHandler(async (req, res) => {
  const username = await verifySession(String(req.body?.token || ""));
  if (!username) return res.json({ valid: false });
  const user = await getUser(username);
  const ban: any = user?.banned;
  const expired = ban?.until && Date.parse(ban.until) <= Date.now();
  return res.json({ valid: !!user && !(ban?.is_banned && !expired) });
}));

internalSocialRouter.post("/contact", safeHandler(async (req, res) => {
  const { from, to, kind } = req.body || {};
  const sender = await getUser(String(from || ""));
  const target = await getUser(String(to || ""));
  if (!sender || !target) return res.json({ allowed: false });
  const blocked =
    (target.blocked_users || []).includes(sender.username) ||
    (sender.blocked_users || []).includes(target.username);
  const linked = kind === "request"
    ? (target.friend_requests || []).includes(sender.username)
    : (target.friends || []).includes(sender.username);
  return res.json({ allowed: !blocked && linked });
}));
