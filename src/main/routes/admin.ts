// ═══════════════════════════════════════════════════════════
// WeildBuild Main, /admin routes (faithful port of the Next.js
// admin backup + admin cleanup API routes). Backups now dump the
// full Prisma database and upload to Backblaze B2 (was Dropbox).
// ═══════════════════════════════════════════════════════════
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/client";
import { runCleanup, trimUserNotificationArrays, createNotification } from "../../db/data";
import { sanitizeString } from "../../db/users";
import { config } from "../../shared/config";
import { safeHandler, validateBody } from "../../shared/http";
import { attachUser, requireAdmin, originOk } from "../middleware";
import { uploadBackup } from "../../b2/b2";
import { getEffectiveSettings, saveSettings, EffectiveSettings } from "../../db/settings";
import { listInstancesDetailed, sweepStale } from "../../db/instances";
import { deleteUserSessions } from "../../db/sessions";

export const adminRouter = Router();

// ─── v1.4.7: instant moderation push ───
// After a warn/ban lands in the database, tell the Realtime server so the
// player's OPEN app gets the pop-up immediately (no polling delay). Fire
// and forget: a Realtime hiccup must never fail the moderation action
// itself, the notification inbox + session kick still happened.
function pushModerationToRealtime(payload: {
  action: "warn" | "ban" | "unban";
  username: string;
  message?: string;
  reason?: string;
  from?: string;
}): void {
  if (!config.internalToken) return; // push disabled, client falls back to login-time detection
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  fetch(`${config.realtimeUrl}/internal/moderation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": config.internalToken },
    body: JSON.stringify(payload),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) console.warn(`[moderate] realtime push rejected (HTTP ${res.status})`);
    })
    .catch(() => { /* realtime asleep/unreachable, non-fatal by design */ })
    .finally(() => clearTimeout(timer));
}

// ─── v1.9.0: announcement push ───
// After announcement notifications are saved, tell the Realtime server so
// every ONLINE recipient gets the small toast + letter instantly (offline
// players find the letter in their notification inbox on next login). Fire
// and forget, exactly like the moderation push.
function pushAnnouncementToRealtime(payload: {
  usernames: string[] | "all";
  title: string;
  message: string;
  from: string;
  category?: string;
}): void {
  if (!config.internalToken) return; // push disabled, the heartbeat delivers within 20s
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  fetch(`${config.realtimeUrl}/internal/announcement`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": config.internalToken },
    body: JSON.stringify(payload),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) console.warn(`[announce] realtime push rejected (HTTP ${res.status})`);
    })
    .catch(() => { /* realtime asleep/unreachable, non-fatal by design */ })
    .finally(() => clearTimeout(timer));
}

// Attach req.authUser (session identity) for every request
adminRouter.use(attachUser);

// All tables we back up (in dependency order so restores work cleanly).
// Keys are the names used in the backup JSON; values dump the Prisma models.
const BACKUP_DUMPERS: Record<string, () => Promise<any[]>> = {
  users: () => prisma.user.findMany(),
  games: () => prisma.game.findMany(),
  items: () => prisma.item.findMany(),
  notifications: () => prisma.notification.findMany(),
  dms: () => prisma.dm.findMany(),
  messages: () => prisma.message.findMany(),
  sessions: () => prisma.session.findMany(),
  rateLimits: () => prisma.rateLimit.findMany(),
  transactionLogs: () => prisma.transactionLog.findMany(),
  gameInstances: () => prisma.gameInstance.findMany(),
  serverHosts: () => prisma.serverHost.findMany(),
  reports: () => prisma.report.findMany(),
};

// GET /admin/backup, returns backup status/info (no side effects)
adminRouter.get("/backup", safeHandler(async (req, res) => {
  // Verify admin
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  return res.json({
    message: "Use POST to trigger a backup. Backups are uploaded to Backblaze B2.",
    b2Configured: !!(config.b2.keyId && config.b2.applicationKey),
    tablesBackedUp: Object.keys(BACKUP_DUMPERS),
    note: "Backups include password hashes, keep your B2 keys secret!",
  });
}));

// POST /admin/backup, dump ALL tables and upload the JSON to B2
adminRouter.post("/backup", safeHandler(async (req, res) => {
  // Verify admin
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const now = new Date();
    const timestamp = now.toISOString();
    // Filename: weildbuild-backup-2026-07-17-023045.json
    const filename = `weildbuild-backup-${timestamp.slice(0, 10)}-${timestamp.slice(11, 19).replace(/:/g, "")}.json`;

    console.log(`[backup] Starting backup at ${timestamp}`);

    // Step 1: Dump all tables (a failed table becomes an empty list.
    // the backup still continues, exactly like the original)
    const tables: Record<string, { rowCount: number; bytes: number }> = {};
    const data: Record<string, any[]> = {};
    for (const [table, dump] of Object.entries(BACKUP_DUMPERS)) {
      try {
        const rows = (await dump()) || [];
        tables[table] = {
          rowCount: rows.length,
          bytes: Buffer.byteLength(JSON.stringify(rows), "utf8"),
        };
        data[table] = rows;
      } catch (e: any) {
        console.error(`[backup] Failed to dump ${table}:`, e.message);
        tables[table] = { rowCount: 0, bytes: 0 };
        data[table] = [];
      }
    }

    const totalBytes = Object.values(tables).reduce((sum, t) => sum + t.bytes, 0);

    // Step 2: Build the backup object with metadata (same _meta shape
    // as the original backups, so restores keep working)
    const backup = {
      _meta: {
        version: 1,
        timestamp,
        app: "WeildBuild",
        tableCount: Object.keys(tables).length,
        totalBytes,
        tables: Object.fromEntries(
          Object.entries(tables).map(([k, v]) => [k, v.rowCount])
        ),
      },
      data,
    };

    // Step 3: Upload to B2
    const uploadResult = await uploadBackup(filename, backup);
    if (uploadResult.error || !uploadResult.key) {
      const error = uploadResult.error || "Upload failed";
      return res.status(500).json({
        success: false,
        error,
        partial: { success: false, timestamp, filename, tables, totalBytes, error },
      });
    }

    console.log(`[backup] Success! Uploaded ${filename} (${totalBytes} bytes) to B2 key ${uploadResult.key}`);
    return res.json({
      triggeredBy: admin,
      success: true,
      timestamp,
      filename,
      b2Key: uploadResult.key,
      tables,
      totalBytes,
    });
  } catch (e: any) {
    return res.status(500).json({ error: "Backup failed: " + e.message });
  }
}));

// GET /admin/cleanup, returns a preview of the retention policy (dry run)
adminRouter.get("/cleanup", safeHandler(async (req, res) => {
  // Verify admin
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  // Dry run, just return the current cleanup status
  return res.json({
    message: "Use POST to run cleanup. This endpoint deletes old data from the database.",
    retentionPolicy: {
      readNotifications: "7 days",
      unreadNotifications: "30 days",
      dmMessages: "90 days",
      chatMessages: "90 days",
      rateLimits: "1 hour",
      expiredSessions: "immediately",
      transactionLogs: "90 days",
      userNotificationArray: "last 50 entries",
    },
  });
}));

// POST /admin/cleanup, actually runs the cleanup
adminRouter.post("/cleanup", safeHandler(async (req, res) => {
  // Verify admin
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  try {
    const result = await runCleanup();
    const trimmed = await trimUserNotificationArrays();

    return res.json({
      success: true,
      triggeredBy: admin,
      result: {
        ...result,
        userArraysTrimmed: trimmed,
      },
    });
  } catch (e: any) {
    return res.status(500).json({ error: "Cleanup failed: " + e.message });
  }
}));

// ═══════════════════════════════════════════════════════════
// v1.3, WB Admin CTRL support: settings + one-click overview
// ═══════════════════════════════════════════════════════════


// GET /admin/settings, the effective version gate + download links
// (DB overrides merged over env defaults, with a per-field source map)
adminRouter.get("/settings", safeHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const settings = await getEffectiveSettings();
  return res.json({ settings });
}));

const settingsUpdateSchema = z.object({
  clientLatestVersion: z.string().max(30).optional(),
  clientMinVersion: z.string().max(30).optional(),
  downloadWindows: z.string().max(300).optional(),
  downloadMacos: z.string().max(300).optional(),
  downloadLinux: z.string().max(300).optional(),
  downloadAndroid: z.string().max(300).optional(),
  downloadWeb: z.string().max(300).optional(),
  maintenanceMode: z.boolean().optional(),
});

// PUT /admin/settings, update the version gate / download links.
// Empty string on a field = "clear the override" (falls back to env).
adminRouter.put("/settings", safeHandler(async (req, res) => {
  if (!originOk(req, res)) return;
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const parsed = validateBody(settingsUpdateSchema, req.body, res);
  if ("error" in parsed) return;
  const update = parsed.data;

  // Version strings must look like semver when non-empty
  const semverish = /^\d+\.\d+\.\d+/;
  for (const v of [update.clientLatestVersion, update.clientMinVersion]) {
    if (v !== undefined && v !== "" && !semverish.test(v)) {
      return res.status(400).json({ error: `Version must look like 1.2.3, got "${v}"` });
    }
  }
  // Download links must look like URLs or paths when non-empty
  for (const [field, v] of Object.entries(update)) {
    if (field.startsWith("download") && typeof v === "string" && v !== "" && !/^(https?:\/\/|\/)/.test(v)) {
      return res.status(400).json({ error: `${field} must start with http(s):// or /, got "${v}"` });
    }
  }

  try {
    await saveSettings(update, admin);
    const settings: EffectiveSettings = await getEffectiveSettings();
    return res.json({ success: true, settings });
  } catch (e: any) {
    return res.status(500).json({ error: "Failed to save settings: " + e.message });
  }
}));

// GET /admin/overview, ONE call with everything WB Admin CTRL shows:
// counts, version gate, game hosts, live instances + player names,
// recent DMs and open reports.
adminRouter.get("/overview", safeHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  await sweepStale();

  const [userCount, gameCount, itemCount, sessionCount, openReports, hosts, instances, recentDms, recentGames, settings] =
    await Promise.all([
      prisma.user.count(),
      prisma.game.count(),
      prisma.item.count(),
      prisma.session.count(),
      prisma.report.count({ where: { status: "open" } }),
      prisma.serverHost.findMany({ orderBy: { priority: "asc" } }),
      listInstancesDetailed(),
      prisma.dm.findMany({ orderBy: { timestamp: "desc" }, take: 50 }),
      prisma.game.findMany({ select: { id: true, name: true, creator: true, plays: true }, take: 200 }),
      getEffectiveSettings(),
    ]);

  const gameNameById = new Map(recentGames.map((g) => [g.id, g]));
  const totalPlayers = instances.reduce((sum: number, i: any) => sum + i.players, 0);

  return res.json({
    fetchedBy: admin,
    server: {
      version: "1.3.0",
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    },
    counts: { users: userCount, games: gameCount, items: itemCount, sessions: sessionCount, openReports },
    players: { online: totalPlayers, inInstances: instances.length },
    versionGate: settings,
    hosts: hosts.map((h) => ({
      id: h.id,
      label: h.label || h.id,
      url: h.url,
      priority: h.priority,
      maxInstances: h.maxInstances,
      currentInstances: h.currentInstances,
      currentPlayers: h.currentPlayers,
      uptimeSeconds: h.uptimeSeconds,
      status: h.status,
      lastHeartbeat: h.lastHeartbeat.toISOString(),
    })),
    instances: instances.map((i: any) => ({
      ...i,
      gameName: gameNameById.get(i.gameId)?.name || i.gameId,
    })),
    recentDms: recentDms.map((d) => ({
      id: d.id,
      from: d.from,
      to: d.to,
      content: d.content,
      timestamp: d.timestamp.toISOString(),
    })),
  });
}));

// ─────────────── v1.4: Player moderation ───────────────
// GET /admin/users?search=, player list for the Admin tab (v13.9 client).
// Returns the exact AdminUserRow shape the client renders: username,
// admin_role, banned, warnings, created, last_login. 50 most recent by
// default; case-insensitive substring search when ?search= is given.
adminRouter.get("/users", safeHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const rows = await prisma.user.findMany({
    where: search ? { username: { contains: search, mode: "insensitive" } } : {},
    orderBy: { created: "desc" },
    take: 50,
    select: {
      username: true, adminRole: true, banned: true, warnings: true,
      created: true, lastLogin: true,
    },
  });

  return res.json({
    users: rows.map((r) => ({
      username: r.username,
      admin_role: r.adminRole,
      banned: (r.banned as any) || { is_banned: false, reason: "" },
      warnings: r.warnings || 0,
      created: r.created instanceof Date ? r.created.toISOString() : r.created,
      last_login: r.lastLogin instanceof Date ? r.lastLogin.toISOString() : r.lastLogin,
    })),
  });
}));

const moderateSchema = z.object({
  action: z.enum(["warn", "ban", "unban", "make_admin", "remove_admin"]),
  username: z.string().min(1).max(30),
  message: z.string().max(200).optional(), // warn: custom warning text
  reason: z.string().max(200).optional(),  // ban: required reason
  // v1.2.1 (user request): timed bans. durationMinutes is OPTIONAL - when
  // missing/0/null the ban is PERMANENT. Stored as banned.until (ISO
  // string); a ban whose until has passed no longer blocks login.
  durationMinutes: z.number().int().min(0).max(60 * 24 * 365).optional(),
});

// POST /admin/moderate, warn / ban / unban / DELETE a player (v13.9 client Admin tab).
//   warn:   warnings counter +1 and a "warning" notification lands in the
//           player's inbox (custom message or a default).
//   ban:    sets banned {is_banned, reason}, notifies, and deletes ALL the
//           player's sessions so an active login is kicked out instantly.
//   unban:  clears the ban flag and notifies.
//   delete: (v1.4.4) PERMANENTLY removes the account and every trace:
//           sessions, notifications, their games, DMs, chat messages,
//           rate limits, transaction logs, reports by/about them, and
//           their name out of everyone's friends/requests/blocked lists
//           and live game instances. Requires confirm = exact username.
// Rails (enforced server-side, no exceptions):
//   • nobody moderates or deletes themselves
//   • only a top_admin may target an admin
//   • a ban ALWAYS needs a reason; a delete ALWAYS needs the confirm name
adminRouter.post("/moderate", safeHandler(async (req, res) => {
  if (!originOk(req, res)) return;
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const parsed = validateBody(moderateSchema, req.body, res);
  if ("error" in parsed) return;
  const { action, username, message, reason } = parsed.data;
  // Guests have no account to warn, ban or promote (and can't chat).
  if (/^Guest-\d+$/.test(String((parsed.data as any).username))) {
    return res.status(400).json({ error: "Guests have no account to moderate." });
  }

  if (username === admin) {
    return res.status(400).json({ error: "You cannot moderate yourself." });
  }

  const targetRow = await prisma.user.findUnique({ where: { username } });
  if (!targetRow) return res.status(404).json({ error: "User not found" });

  // Only top_admin may moderate admins
  const adminRow = await prisma.user.findUnique({ where: { username: admin } });
  const targetIsAdmin = targetRow.adminRole === "admin" || targetRow.adminRole === "top_admin";
  const actorIsTop = adminRow?.adminRole === "top_admin";
  if (targetIsAdmin && !actorIsTop) {
    return res.status(403).json({ error: "Only the top admin can moderate admins." });
  }

  if (action === "warn") {
    const count = (targetRow.warnings || 0) + 1;
    await prisma.user.update({ where: { username }, data: { warnings: count } });
    const warnText = message || `You have received a warning from ${admin} (warning #${count}).`;
    await createNotification(username, "warning", warnText, admin);
    // v1.4.7: pop the warning on the player's screen RIGHT NOW if online.
    pushModerationToRealtime({ action: "warn", username, message: warnText, from: admin });
    return res.json({ success: true, username, warnings: count });
  }

  if (action === "ban") {
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: "A reason is required to ban a player." });
    }
    // v1.2.1: timed ban support. No duration = permanent.
    const minutes = parsed.data.durationMinutes ?? 0;
    const until = minutes > 0 ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
    await prisma.user.update({
      where: { username },
      data: {
        banned: {
          is_banned: true,
          reason: reason.trim(),
          ...(until ? { until } : {}),
        } as any,
      },
    });
    const banText = until
      ? `Your account has been banned by ${admin} until ${new Date(until).toUTCString()}. Reason: ${reason.trim()}`
      : `Your account has been permanently banned by ${admin}. Reason: ${reason.trim()}`;
    await createNotification(username, "banned", banText, admin);
    // Kick every active session, a banned player is logged out mid-game.
    await deleteUserSessions(username);
    // v1.4.7: deliver the ban pop-up to any OPEN app instantly, then the
    // Realtime server force-disconnects their sockets.
    pushModerationToRealtime({ action: "ban", username, reason: reason.trim(), from: admin, ...(until ? { until } : {}) });
    return res.json({ success: true, username, banned: { is_banned: true, reason: reason.trim(), ...(until ? { until } : {}) } });
  }

  // ─── v1.9.0: admin role management (TOP ADMIN ONLY) ───
  //   make_admin:    promote a regular player to "admin"
  //   remove_admin:  demote an "admin" back to "player"
  // Rails (beyond the general ones above):
  //   • only a top_admin may ever change admin roles
  //   • you can never change your OWN role (a top admin demoting
  //     themselves would lock the platform out)
  //   • make_admin only promotes plain players (never touches admins)
  //   • remove_admin only demotes "admin" (never a fellow "top_admin")
  if (action === "make_admin" || action === "remove_admin") {
    if (adminRow?.adminRole !== "top_admin") {
      return res.status(403).json({ error: "Only the top admin can manage admin roles." });
    }
    if (username === admin) {
      return res.status(400).json({ error: "You cannot change your own admin role." });
    }

    if (action === "make_admin") {
      if (targetIsAdmin) {
        return res.status(400).json({ error: `${username} is already an admin.` });
      }
      await prisma.user.update({ where: { username }, data: { adminRole: "admin" } });
      await createNotification(
        username, "admin_role",
        `${admin} made you an admin! You now have access to the Admin panel (warn and ban players) and the admin chat commands.`,
        admin,
      );
      console.log(`[admin] ${admin} promoted ${username} to admin`);
      return res.json({ success: true, username, admin_role: "admin" });
    }

    // remove_admin
    if (targetRow.adminRole !== "admin") {
      return res.status(400).json({
        error: targetRow.adminRole === "top_admin"
          ? "The top admin's role cannot be removed."
          : `${username} is not an admin.`,
      });
    }
    await prisma.user.update({ where: { username }, data: { adminRole: "none" } });
    await createNotification(
      username, "admin_role",
      `${admin} removed your admin role. You are a regular player again.`,
      admin,
    );
    console.log(`[admin] ${admin} demoted ${username} from admin`);
    return res.json({ success: true, username, admin_role: "none" });
  }

  // unban
  await prisma.user.update({
    where: { username },
    data: { banned: { is_banned: false, reason: "" } as any },
  });
  await createNotification(username, "unbanned", `Your account has been unbanned by ${admin}. Welcome back!`, admin);
  return res.json({ success: true, username, banned: { is_banned: false, reason: "" } });
}));

// ─── v1.4.4: DELETE a user account (full cascade) ───
// Mounted on the same router as a dedicated route so the moderate schema
// stays lean; same admin rails as /moderate.
const deleteSchema = z.object({
  username: z.string().min(1).max(30),
  confirm: z.string().min(1).max(30),
});

adminRouter.post("/delete-user", safeHandler(async (req, res) => {
  if (!originOk(req, res)) return;
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const parsed = validateBody(deleteSchema, req.body, res);
  if ("error" in parsed) return;
  const { username, confirm } = parsed.data;

  if (username === admin) {
    return res.status(400).json({ error: "You cannot delete your own account." });
  }
  if (confirm !== username) {
    return res.status(400).json({ error: "Confirmation failed - type the player's exact username." });
  }

  const targetRow = await prisma.user.findUnique({ where: { username } });
  if (!targetRow) return res.status(404).json({ error: "User not found" });

  // Only top_admin may delete an admin
  const adminRow = await prisma.user.findUnique({ where: { username: admin } });
  const targetIsAdmin = targetRow.adminRole === "admin" || targetRow.adminRole === "top_admin";
  const actorIsTop = adminRow?.adminRole === "top_admin";
  if (targetIsAdmin && !actorIsTop) {
    return res.status(403).json({ error: "Only the top admin can delete admin accounts." });
  }

  // Full cascade - leave no trace of the account anywhere.
  await deleteUserSessions(username);
  await prisma.notification.deleteMany({ where: { OR: [{ username }, { fromUser: username }] } });
  const games = await prisma.game.deleteMany({ where: { creator: username } });
  await prisma.dm.deleteMany({ where: { OR: [{ from: username }, { to: username }] } });
  await prisma.message.deleteMany({ where: { sender: username } });
  await prisma.rateLimit.deleteMany({ where: { identifier: { contains: username } } });
  await prisma.transactionLog.deleteMany({ where: { username } });
  await prisma.report.deleteMany({
    where: { OR: [{ reporter: username }, { AND: [{ targetType: "user" }, { targetId: username }] }] },
  });

  // Pull the name out of everyone's friends / requests / blocked lists
  const others = await prisma.user.findMany({
    where: { OR: [{ friends: { has: username } }, { friendRequests: { has: username } }, { blockedUsers: { has: username } }] },
  });
  for (const o of others) {
    await prisma.user.update({
      where: { username: o.username },
      data: {
        friends: o.friends.filter((f) => f !== username),
        friendRequests: o.friendRequests.filter((f) => f !== username),
        blockedUsers: o.blockedUsers.filter((f) => f !== username),
      },
    });
  }

  // Remove from live game instance player lists
  const instances = await prisma.gameInstance.findMany({ where: { playerNames: { has: username } } });
  for (const inst of instances) {
    await prisma.gameInstance.update({
      where: { id: inst.id },
      data: { playerNames: inst.playerNames.filter((p) => p !== username) },
    });
  }

  // Finally, the account itself
  await prisma.user.delete({ where: { username } });

  return res.json({ success: true, deleted: username, gamesRemoved: games.count, cleanedFrom: others.length });
}));

// ═══════════════════════════════════════════════════════════
// v1.9.0, Announcements ("WeildBuild Updates")
// ═══════════════════════════════════════════════════════════
// TOP ADMIN ONLY. Writes a "letter" to one, several or ALL players:
//   • every recipient gets an "announcement" notification in their inbox
//     (the full message + optional title survive there)
//   • online players ALSO get the small toast + letter instantly via the
//     Realtime push (offline players simply find the letter in the inbox)
//   • recipients may turn the pop-up off per-category in Settings
//     (WeildBuild Updates toggle), the inbox copy always lands
const announceSchema = z.object({
  title: z.string().max(100).optional(),
  message: z.string().min(1).max(2000),
  // v1.9.3: the announcement category, the "type" the admin picked:
  // WeildBuild Update, Announcement, Notice, Admin Message,
  // Important Message, or any custom text (max 40 chars). Falls back
  // to "WeildBuild Update" when missing (older clients).
  category: z.string().max(40).optional(),
  // "all" = every account; otherwise an array of exact usernames
  recipients: z.union([z.literal("all"), z.array(z.string().min(1).max(30)).min(1).max(500)]),
});

adminRouter.post("/announce", safeHandler(async (req, res) => {
  if (!originOk(req, res)) return;
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  // Announcements are official "WeildBuild Updates" from the platform
  // itself: only the top admin may speak with that voice.
  const adminRow = await prisma.user.findUnique({ where: { username: admin } });
  if (adminRow?.adminRole !== "top_admin") {
    return res.status(403).json({ error: "Only the top admin can send announcements." });
  }

  const parsed = validateBody(announceSchema, req.body, res);
  if ("error" in parsed) return;
  const { title, message, recipients, category } = parsed.data;

  const trimmedMessage = message.trim();
  if (!trimmedMessage) {
    return res.status(400).json({ error: "The message cannot be empty." });
  }
  const letterTitle = (title || "").trim() || "WeildBuild Update";
  // v1.9.3: the category labels the letter (its heading). Sanitized +
  // defaulted so the client always receives a clean string.
  const letterCategory = sanitizeString((category || "").trim(), 40) || "WeildBuild Update";

  // Resolve the recipient list
  let usernames: string[];
  const skipped: string[] = [];
  if (recipients === "all") {
    const rows = await prisma.user.findMany({ select: { username: true } });
    usernames = rows.map((r) => r.username);
  } else {
    const unique = [...new Set(recipients.map((u) => u.trim()).filter(Boolean))];
    const rows = await prisma.user.findMany({
      where: { username: { in: unique } },
      select: { username: true },
    });
    const found = new Set(rows.map((r) => r.username));
    usernames = unique.filter((u) => found.has(u));
    for (const u of unique) if (!found.has(u)) skipped.push(u);
  }

  if (usernames.length === 0) {
    return res.status(400).json({
      error: "No valid recipients. " + (skipped.length ? `Unknown: ${skipped.join(", ")}` : "").trim(),
    });
  }

  // Save the inbox copy for every recipient (the letter itself).
  for (const username of usernames) {
    await createNotification(username, "announcement", trimmedMessage, admin, {
      title: letterTitle,
      category: letterCategory,
      maxLen: 2000,
    });
  }

  // Instant delivery to online players (fire-and-forget).
  pushAnnouncementToRealtime({
    usernames: recipients === "all" ? "all" : usernames,
    title: letterTitle,
    message: trimmedMessage,
    from: admin,
    category: letterCategory,
  });

  console.log(`[announce] ${admin} sent "${letterTitle}" (${letterCategory}) to ${usernames.length} player(s)` +
    (skipped.length ? ` (skipped unknown: ${skipped.join(", ")})` : ""));

  return res.json({
    success: true,
    title: letterTitle,
    category: letterCategory,
    recipientCount: usernames.length,
    ...(skipped.length ? { skippedUnknown: skipped } : {}),
  });
}));
