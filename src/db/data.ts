// WeildBuild DB, items, games, notifications, transactions
import { isGuestName, cleanText } from "../shared/safety";
import { randomBytes } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "./client";
import { roomRegistry } from "./room-registry";
import { sanitizeString } from "./users";

// ITEMS

export function rowToItem(row: any): any {
  return {
    id: row.id,
    display_name: row.displayName,
    item_type: row.itemType,
    price: row.price,
    description: row.description,
    creator: row.creator,
    color: row.color,
    date_created: row.dateCreated instanceof Date ? row.dateCreated.toISOString() : row.dateCreated,
    data: row.data,
  };
}

export async function getItemsByType(type: string) {
  try {
    const rows = await prisma.item.findMany({ where: { itemType: type } });
    return rows.map(rowToItem);
  } catch {
    return [];
  }
}

export async function getAllItems() {
  try {
    const rows = await prisma.item.findMany();
    return rows.map(rowToItem);
  } catch {
    return [];
  }
}

export async function getItem(itemId: string) {
  if (!itemId || itemId.includes("..") || itemId.includes("/") || itemId.includes("\\")) return null;
  try {
    const row = await prisma.item.findUnique({ where: { id: itemId } });
    return row ? rowToItem(row) : null;
  } catch {
    return null;
  }
}

/**
 * Buy an item, SERVER-AUTHORITATIVE and race-condition safe.
 * The balance deduction and ownership append happen in ONE atomic
 * conditional UPDATE: it only succeeds if the user can afford the
 * item AND doesn't already own it. Two simultaneous buys can never
 * double-spend or double-append.
 */
export async function buyItemAtomic(username: string, itemId: string): Promise<
  { success: true; balanceBefore: number; balanceAfter: number } | { error: string }
> {
  const item = await getItem(itemId);
  if (!item) return { error: "Item not found" };

  const user = await prisma.user.findUnique({ where: { username }, select: { webuy: true, itemsOwned: true } });
  if (!user) return { error: "User not found" };
  if ((user.itemsOwned || []).includes(itemId)) return { error: "You already own this item" };
  if (user.webuy < item.price) return { error: "Insufficient WeBuy balance" };

  const balanceBefore = user.webuy;

  try {
    const updated = await prisma.$executeRaw`
      UPDATE users
      SET webuy = webuy - ${item.price},
          items_owned = array_append(items_owned, ${itemId}::text)
      WHERE username = ${username}
        AND webuy >= ${item.price}
        AND NOT (${itemId}::text = ANY(items_owned))
    `;
    if (updated !== 1) {
      // Lost the race (another request spent the balance or bought the item first)
      return { error: "Purchase failed. Please try again" };
    }
    const after = await prisma.user.findUnique({ where: { username }, select: { webuy: true } });
    return { success: true, balanceBefore, balanceAfter: after?.webuy ?? balanceBefore - item.price };
  } catch (e: any) {
    console.error("[db] buyItemAtomic error:", e.message);
    return { error: "Purchase failed. Please try again." };
  }
}

// GAMES
// v2.0 (user decision): the server stores game worlds as PLAIN JSON
// (extra_data.studioState). Encryption now happens ONLY when a player
// exports/downloads a game file in the create tab (.wbworld). Encrypted
// blobs on the server caused bugs while working on games, so:
//   • publishes carry a plain studioState (legacy world_b64 from older
//     clients is decrypted on arrival and stored plain)
//   • rows saved by the v1.x encrypted format live in the GameWorld side
//     table; a boot migration (ensure.ts) decrypts them back into
//     extra_data.studioState and removes the side rows
//   • list views still never see the heavy studioState field

import {
  decryptWbworldBuffer,
  bufferFromBase64,
} from "../shared/wbworld";
import { packWorld, unpackWorld, isPackedWorld } from "../shared/world-store";
import { fastStoreTx } from "../bridge/fast-store";

/** Read the stored world of a game. Understands every format that can be on the laptop:
 *  v1.3 packed (game_worlds, WBGZ1), v2.0 plain JSON (extra_data.studioState), v1.x encrypted (game_worlds, WBWD1). */
async function loadStudioState(gameId: string, extraData: any): Promise<any | null> {
  try {
    const worldRow = await prisma.gameWorld.findUnique({ where: { gameId }, select: { world: true } });
    if (worldRow && isPackedWorld(worldRow.world)) {
      const unpacked = unpackWorld(worldRow.world);
      if (!unpacked) console.error(`[world] game ${gameId}: stored world failed its checksum check`);
      return unpacked?.studioState ?? null;
    }
    const plain = extraData?.studioState;
    if (plain && typeof plain === "object") {
      if (worldRow) {
        // v1.x side row plus a plain copy (migration pending): both are the same world.
        return plain;
      }
      return plain;
    }
    if (worldRow) {
      const payload = decryptWbworldBuffer(Buffer.from(worldRow.world));
      return payload?.studioState ?? null;
    }
  } catch { /* table may not exist yet on first boot */ }
  return null;
}

export function flattenGame(row: any, opts?: { includeWorld?: boolean; studioState?: any }): any {
  if (!row) return null;
  const base = {
    id: row.id,
    name: row.name,
    description: row.description,
    creator: row.creator,
    plays: row.plays,
    created: row.created instanceof Date ? row.created.toISOString() : row.created,
    last_update: row.lastUpdate instanceof Date ? row.lastUpdate.toISOString() : row.lastUpdate,
  };
  // v1.4 RENAME FIX: base columns LAST. Older rows can carry a stale copy of
  // name/description/creator/plays INSIDE extra_data (leaked there by an old
  // createGameRecord bug). Spreading base last means the real column always
  // wins on read, so renames show up everywhere immediately.
  const extra = { ...(row.extraData || {}) };
  // LIST views never see the heavy fields. Single-game GETs attach the
  // plain studioState explicitly (below).
  if (!opts?.includeWorld) {
    delete extra.studioState;
    delete extra.primitives;
  }
  const game = { ...extra, ...base };
  if (opts?.includeWorld && opts.studioState && typeof opts.studioState === "object") {
    game.studioState = opts.studioState;
  }
  return game;
}

export async function getGame(gameId: string) {
  if (!gameId || gameId.includes("..") || gameId.includes("/") || gameId.includes("\\")) return null;
  try {
    const row = await prisma.game.findUnique({ where: { id: gameId } });
    if (!row) return null;
    const studioState = await loadStudioState(gameId, row.extraData as any);
    return flattenGame(row, { includeWorld: true, studioState });
  } catch {
    return null;
  }
}

/** Every public game, newest first (light rows: no world blobs).
 *  THROWS when the list cannot be read (database unreachable). The old
 *  version swallowed the error and answered an empty list, so an outage
 *  looked exactly like "nobody has published anything" - the lobby said
 *  "No games yet!" and nobody could tell why. Callers report the failure. */
export async function getAllGames() {
  const rows = await prisma.game.findMany({ orderBy: { created: "desc" } });
  // v1.1: light list - no world blobs, no studioState, no primitives.
  // The lobby only needs name/desc/creator/plays/thumbnail/flags.
  return rows.map((r) => flattenGame(r));
}

const GAME_TOP_LEVEL_FIELDS = ["name", "description", "creator", "plays", "id"];

/** Hard cap on the serialized plain studioState (protects the DB + API). */
const STUDIO_STATE_MAX_BYTES = 8_000_000;

/**
 * v2.0: normalize an incoming world into a PLAIN studioState object.
 * Accepts either:
 *   • studioState, plain JSON (what current clients send)
 *   • world_b64, legacy clients still send the encrypted export blob;
 *     it is decrypted here and stored plain
 * Returns { studioState, worldMeta } where worldMeta carries the light
 * metadata that should live in extra_data (max_players, multiplayer,
 * spawn_point...).
 */
function extractWorld(gameData: any): { studioState: any; worldMeta: any } {
  const meta: any = {};
  // Light metadata always travels alongside (tiny, used by lobby cards
  // and the gamehost without touching the world itself).
  for (const k of ["max_players", "multiplayer", "spawn_point", "public"]) {
    if (gameData[k] !== undefined) meta[k] = gameData[k];
  }

  // Preferred path: plain studioState JSON (stored as-is).
  if (gameData.studioState && typeof gameData.studioState === "object") {
    try {
      if (JSON.stringify(gameData.studioState).length > STUDIO_STATE_MAX_BYTES) {
        return { studioState: null, worldMeta: meta };
      }
    } catch {
      return { studioState: null, worldMeta: meta };
    }
    return { studioState: gameData.studioState, worldMeta: meta };
  }

  // Legacy path: encrypted .wbworld blob -> decrypt into plain JSON.
  if (typeof gameData.world_b64 === "string" && gameData.world_b64.length > 0) {
    const buf = bufferFromBase64(gameData.world_b64);
    if (!buf) return { studioState: null, worldMeta: meta };
    try {
      const payload = decryptWbworldBuffer(buf);
      const studioState = payload?.studioState;
      if (studioState && typeof studioState === "object") {
        return { studioState, worldMeta: meta };
      }
    } catch {
      // Tampered / unknown blob: drop it (game row is still created).
    }
  }

  return { studioState: null, worldMeta: meta };
}

export async function createGameRecord(gameData: any) {
  const id = randomBytes(8).toString("hex");
  // v2.0: the world is stored PLAIN inside extra_data.studioState (user
  // decision: encryption only on export). The light metadata shares
  // extra_data; list views strip the heavy field on read.
  const { studioState, worldMeta } = extractWorld(gameData);
  const { primitives, spawn_point, sky_color_top, sky_color_bottom,
    baseplate_color, baseplate_size, max_players, public: isPublic,
    multiplayer, world_b64, ...rest } = gameData;

  // v1.4 RENAME FIX: strip top-level columns out of the extra-data spread.
  // The old code leaked name/description/creator/plays (and any passed id)
  // into extra_data, so a stale copy inside extra_data could shadow the real
  // column on every later read. Columns are columns; extra_data is extras.
  for (const k of GAME_TOP_LEVEL_FIELDS) delete rest[k];
  // v1.3.0: the world lives compressed in game_worlds, never inside
  // extra_data (the spread below used to copy it back in).
  delete rest.studioState;

  // The row and the world are written as ONE unit.
  const row = {
    id,
    name: gameData.name || "",
    description: gameData.description || "",
    creator: gameData.creator || "",
    plays: 0,
    extraData: {
      ...worldMeta,
      public: isPublic ?? worldMeta.public,
      ...rest,
    } as any,
  };
  const packed = studioState ? packWorld(studioState) : null;

  try {
    const created = await fastStoreTx(async () => {
      if (packed) {
        await prisma.gameWorld.create({ data: { gameId: id, world: packed, bytesLen: packed.length } });
      }
      return prisma.game.create({ data: row });
    });
    return flattenGame(created, { includeWorld: true, studioState });
  } catch (e: any) {
    console.error("[db] createGameRecord error:", e.message);
    throw e;
  }
}

export async function updateGameRecord(gameId: string, updates: any) {
  const game = await getGame(gameId);
  if (!game) return null;

  const topLevelUpdates: any = { lastUpdate: new Date() };
  const extraDataUpdates: any = {};
  // v2.0: extract a new PLAIN studioState if the update carries one
  // (plain studioState from current clients, or a legacy world_b64 blob
  // that gets decrypted here).
  let newStudioState: any = null;
  if (updates.world_b64 !== undefined || updates.studioState !== undefined) {
    const extracted = extractWorld(updates);
    newStudioState = extracted.studioState;
    // Light metadata from the world travels with every republish.
    for (const [k, v] of Object.entries(extracted.worldMeta)) {
      extraDataUpdates[k] = v;
    }
    delete updates.world_b64;
    delete updates.studioState;
    delete updates.primitives;
  }
  for (const [key, value] of Object.entries(updates)) {
    if (GAME_TOP_LEVEL_FIELDS.includes(key)) topLevelUpdates[key] = value;
    else if (key !== "primitives") extraDataUpdates[key] = value;
  }

  const existingRow = await prisma.game.findUnique({ where: { id: gameId }, select: { extraData: true } });
  // v1.4 RENAME FIX: purge any top-level-column copies out of the stored
  // extra_data as we merge. Legacy poisoned rows self-clean on first update.
  const mergedExtras = { ...((existingRow?.extraData as any) || {}), ...extraDataUpdates };
  for (const k of GAME_TOP_LEVEL_FIELDS) delete mergedExtras[k];
  // v1.3.0: the world never lives in extra_data any more. A plain copy
  // left by v2.0 is dropped here (the side row is written first, below).
  const hadPlain = mergedExtras.studioState;
  delete mergedExtras.studioState;
  delete mergedExtras.primitives;
  const newExtraData = mergedExtras;

  try {
    const packed = newStudioState ? packWorld(newStudioState) : null;
    const worldForReply = newStudioState ?? hadPlain ?? null;
    const updated = await fastStoreTx(async () => {
      if (packed) {
        // World first, then the row: if anything stops in between, the
        // newest world is the one readers see.
        await prisma.gameWorld.upsert({
          where: { gameId },
          create: { gameId, world: packed, bytesLen: packed.length },
          update: { world: packed, bytesLen: packed.length },
        });
      }
      return prisma.game.update({
        where: { id: gameId },
        data: { ...topLevelUpdates, extraData: newExtraData as any },
      });
    });
    return flattenGame(updated, { includeWorld: true, studioState: worldForReply });
  } catch (e: any) {
    console.error("[db] updateGameRecord error:", e.message);
    throw e;
  }
}

/** Fire-and-forget by design (callers do not await it): swallows every error. */
export async function incrementGamePlays(gameId: string) {
  try {
    await prisma.game.update({ where: { id: gameId }, data: { plays: { increment: 1 } } });
  } catch {}
}

// v1.4: delete a game + everything hanging off it. Rooms live in the
// in-memory registry (room-registry.ts), so forgetting them is instant and
// can never make the game delete fail. A host still running one of those
// rooms closes it on its own when it empties.
export async function deleteGameRecord(gameId: string) {
  try {
    roomRegistry.forgetRoomsOfGame(gameId);
    await prisma.game.delete({ where: { id: gameId } });
    return true;
  } catch (e: any) {
    console.error("[db] deleteGameRecord error:", e.message);
    return false;
  }
}

// NOTIFICATIONS

export async function createNotification(
  username: string,
  type: string,
  message: string,
  from?: string,
  options?: { title?: string; maxLen?: number; category?: string; gameId?: string; instanceId?: string }
) {
  if (isGuestName(username)) return null; // guests have no inbox
  const id = randomBytes(6).toString("hex");
  // v1.9.0: announcements carry an optional headline (letter subject) and
  // may be longer than the usual 500 chars (letters up to 2000).
  const maxLen = options?.maxLen ?? 500;
  const title = sanitizeString(options?.title || "", 100);
  // v1.9.3: announcements also carry the category (the "type" the admin
  // picked when sending: WeildBuild Update, Notice, custom text, ...).
  const category = sanitizeString(options?.category || "", 40);
  // v1.2.2: game invites carry the game (and the exact session) they
  // point at, so the inbox row can offer a working Join button.
  const gameId = sanitizeString(options?.gameId || "", 64);
  const instanceId = sanitizeString(options?.instanceId || "", 64);
  const notification = {
    id, username, type,
    title,
    category,
    gameId,
    instanceId,
    message: sanitizeString(message, maxLen),
    fromUser: from || "",
    read: false,
  };
  try {
    await prisma.notification.create({ data: notification });
  } catch (e: any) {
    console.error("[db] createNotification error:", e.message);
  }
  // API shape: from_user is mapped to "from" (matches original)
  return {
    id, username, type,
    title,
    category,
    gameId,
    instanceId,
    message: notification.message,
    from: notification.fromUser,
    read: false,
    timestamp: new Date().toISOString(),
  };
}

export async function getNotifications(username: string) {
  try {
    const rows = await prisma.notification.findMany({
      where: { username },
      orderBy: { timestamp: "desc" },
    });
    return rows.map((n) => ({
      id: n.id, username: n.username, type: n.type,
      title: (n as any).title || "",
      category: (n as any).category || "",
      // v1.2.2: invite rows carry the game + session they point at.
      gameId: (n as any).gameId || "",
      instanceId: (n as any).instanceId || "",
      message: n.message,
      from: n.fromUser || "", read: n.read,
      timestamp: n.timestamp instanceof Date ? n.timestamp.toISOString() : n.timestamp,
    }));
  } catch (e) {
    // Not []: an empty list is indistinguishable from "no notifications",
    // and clients would drop the inbox they already show.
    throw e;
  }
}

export async function markNotificationsRead(username: string) {
  try {
    await prisma.notification.updateMany({ where: { username, read: false }, data: { read: true } });
  } catch (e: any) {
    console.error("[db] markNotificationsRead error:", e.message);
  }
  return { success: true };
}

// TRANSACTION LOGS

export interface TransactionInput {
  type: "purchase" | "refund" | "reward" | "transfer" | "admin_adjust";
  username: string;
  itemId?: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  description: string;
  performedBy: string;
}

export async function logTransaction(t: TransactionInput): Promise<void> {
  const id = randomBytes(6).toString("hex");
  try {
    await prisma.transactionLog.create({
      data: {
        id,
        logDate: new Date(),
        timestamp: new Date(),
        type: t.type,
        username: t.username,
        itemId: t.itemId || "",
        amount: t.amount,
        balanceBefore: t.balanceBefore,
        balanceAfter: t.balanceAfter,
        description: t.description,
        performedBy: t.performedBy,
      },
    });
  } catch (e: any) {
    console.error("[db] logTransaction error:", e.message);
  }
}

// FRIENDS
// Ported from file-db.ts friend operations (arrays on user rows).

export async function sendFriendRequest(from: string, to: string) {
  const { getUser, saveUser } = await import("./users");
  const targetUser = await getUser(to);
  const fromUser = await getUser(from);
  if (!targetUser) return { error: "User not found" };
  if (from === to) return { error: "Cannot send request to yourself" };
  if (isGuestName(to)) return { error: "Guests can't receive friend requests" };
  if ((targetUser.blocked_users || []).includes(from) || (fromUser?.blocked_users || []).includes(to)) {
    return { error: "You can't send a friend request to this player" };
  }
  if ((targetUser.friends || []).includes(from)) return { error: "Already friends" };

  // v1.4.5: sent_requests on the SENDER mirrors friend_requests on the
  // TARGET, so the client can always tell the two directions apart.
  const addSentRequest = (user: any) => {
    if (!user) return;
    if (!user.sent_requests) user.sent_requests = [];
    if (!user.sent_requests.includes(to)) user.sent_requests.push(to);
  };

  // Mutual request auto-accept
  if (fromUser && (fromUser.friend_requests || []).includes(to)) {
    if (!fromUser.friends.includes(to)) fromUser.friends = [...(fromUser.friends || []), to];
    fromUser.friend_requests = (fromUser.friend_requests || []).filter((f: string) => f !== to);
    fromUser.sent_requests = (fromUser.sent_requests || []).filter((f: string) => f !== to);
    fromUser.notifications = [...(fromUser.notifications || []), `You are now friends with ${to}!`];
    await saveUser(from, fromUser);

    if (!targetUser.friends.includes(from)) targetUser.friends = [...(targetUser.friends || []), from];
    targetUser.friend_requests = (targetUser.friend_requests || []).filter((f: string) => f !== from);
    targetUser.sent_requests = (targetUser.sent_requests || []).filter((f: string) => f !== from);
    targetUser.notifications = [...(targetUser.notifications || []), `${from} accepted your friend request!`];
    await saveUser(to, targetUser);

    await createNotification(from, "friend_accepted", `You are now friends with ${to}!`, to);
    await createNotification(to, "friend_accepted", `${from} accepted your friend request!`, from);
    return { success: true, autoAccepted: true };
  }

  if ((targetUser.friend_requests || []).includes(from)) return { error: "Already requested" };
  targetUser.friend_requests = [...(targetUser.friend_requests || []), from];
  targetUser.notifications = [...(targetUser.notifications || []), `${from} sent you a friend request!`];
  await saveUser(to, targetUser);
  if (fromUser) {
    addSentRequest(fromUser);
    await saveUser(from, fromUser);
  }
  await createNotification(to, "friend_request", `${from} sent you a friend request!`, from);
  return { success: true };
}

export async function acceptFriendRequest(username: string, friend: string) {
  const { getUser, saveUser } = await import("./users");
  const user = await getUser(username);
  const friendUser = await getUser(friend);
  if (!user || !friendUser) return { error: "User not found" };
  if (!(user.friend_requests || []).includes(friend)) return { error: "There is no friend request from that player" };
  if ((user.blocked_users || []).includes(friend) || (friendUser.blocked_users || []).includes(username)) {
    return { error: "You can't add this player" };
  }
  if (!user.friends.includes(friend)) user.friends = [...(user.friends || []), friend];
  user.friend_requests = (user.friend_requests || []).filter((f: string) => f !== friend);
  user.notifications = [...(user.notifications || []), `You are now friends with ${friend}!`];
  await saveUser(username, user);

  if (!friendUser.friends.includes(username)) friendUser.friends = [...(friendUser.friends || []), username];
  // v1.4.5: the request is settled - clear it from the sender's outgoing list
  friendUser.sent_requests = (friendUser.sent_requests || []).filter((f: string) => f !== username);
  friendUser.notifications = [...(friendUser.notifications || []), `${username} accepted your friend request!`];
  await saveUser(friend, friendUser);
  await createNotification(username, "friend_accepted", `You are now friends with ${friend}!`, friend);
  await createNotification(friend, "friend_accepted", `${username} accepted your friend request!`, username);
  return { success: true };
}

export async function declineFriendRequest(username: string, friend: string) {
  const { getUser, saveUser } = await import("./users");
  const user = await getUser(username);
  if (!user) return { error: "User not found" };
  user.friend_requests = (user.friend_requests || []).filter((f: string) => f !== friend);
  await saveUser(username, user);
  // v1.4.5: the DECLINED sender's outgoing list must be cleaned too,
  // otherwise their client keeps showing a request they can never cancel.
  const senderUser = await getUser(friend);
  if (senderUser) {
    senderUser.sent_requests = (senderUser.sent_requests || []).filter((f: string) => f !== username);
    await saveUser(friend, senderUser);
  }
  return { success: true };
}

export async function cancelFriendRequest(from: string, to: string) {
  const { getUser, saveUser } = await import("./users");
  const targetUser = await getUser(to);
  if (!targetUser) return { error: "User not found" };
  targetUser.friend_requests = (targetUser.friend_requests || []).filter((f: string) => f !== from);
  await saveUser(to, targetUser);
  // v1.4.5: also clear the sender's own outgoing list
  const fromUser = await getUser(from);
  if (fromUser) {
    fromUser.sent_requests = (fromUser.sent_requests || []).filter((f: string) => f !== to);
    await saveUser(from, fromUser);
  }
  return { success: true };
}

export async function removeFriend(username: string, friend: string) {
  const { getUser, saveUser } = await import("./users");
  const user = await getUser(username);
  const friendUser = await getUser(friend);
  if (!user) return { error: "User not found" };
  user.friends = (user.friends || []).filter((f: string) => f !== friend);
  await saveUser(username, user);
  if (friendUser) {
    friendUser.friends = (friendUser.friends || []).filter((f: string) => f !== username);
    await saveUser(friend, friendUser);
  }
  return { success: true };
}

// CLEANUP

export async function runCleanup(): Promise<any> {
  const result: any = {
    notificationsDeleted: 0, readNotificationsDeleted: 0, dmMessagesDeleted: 0,
    chatMessagesDeleted: 0, rateLimitsDeleted: 0, sessionsDeleted: 0,
    transactionLogsDeleted: 0, totalFreed: 0, errors: [],
  };
  const now = Date.now();
  const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
  const ninetyDaysAgo = new Date(now - 90 * 24 * 60 * 60 * 1000);
  const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const oneHourAgo = new Date(now - 60 * 60 * 1000);

  try { result.readNotificationsDeleted = await prisma.notification.deleteMany({ where: { read: true, timestamp: { lt: sevenDaysAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`Read notifications: ${e.message}`); }
  try { result.notificationsDeleted = await prisma.notification.deleteMany({ where: { timestamp: { lt: thirtyDaysAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`Notifications: ${e.message}`); }
  // The direct-message feature was removed. Its tables stay in the schema
  // (a schema change would be a destructive sync on the laptop), so old rows
  // are still purged here and when an account is deleted.
  try { result.dmMessagesDeleted = await prisma.dm.deleteMany({ where: { timestamp: { lt: ninetyDaysAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`DMs: ${e.message}`); }
  try { result.chatMessagesDeleted = await prisma.message.deleteMany({ where: { timestamp: { lt: ninetyDaysAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`Messages: ${e.message}`); }
  try { result.rateLimitsDeleted = await prisma.rateLimit.deleteMany({ where: { windowStart: { lt: oneHourAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`Rate limits: ${e.message}`); }
  try { result.transactionLogsDeleted = await prisma.transactionLog.deleteMany({ where: { logDate: { lt: ninetyDaysAgo } } }).then(r => r.count); } catch (e: any) { result.errors.push(`Transaction logs: ${e.message}`); }

  result.totalFreed =
    result.notificationsDeleted + result.readNotificationsDeleted + result.dmMessagesDeleted +
    result.chatMessagesDeleted + result.rateLimitsDeleted + result.sessionsDeleted +
    result.transactionLogsDeleted;
  return result;
}

export async function trimUserNotificationArrays(): Promise<number> {
  const MAX_NOTIFICATIONS = 50;
  const PAGE_SIZE = 100;
  let trimmed = 0;
  let offset = 0;
  try {
    while (true) {
      const rows = await prisma.user.findMany({
        select: { username: true, notifications: true },
        skip: offset, take: PAGE_SIZE,
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        const notifs = row.notifications || [];
        if (notifs.length > MAX_NOTIFICATIONS) {
          await prisma.user.update({
            where: { username: row.username },
            data: { notifications: notifs.slice(-MAX_NOTIFICATIONS) },
          });
          trimmed++;
        }
      }
      offset += PAGE_SIZE;
    }
  } catch {}
  return trimmed;
}
