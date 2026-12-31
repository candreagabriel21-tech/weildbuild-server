// WeildBuild server, notifications table (the inbox: friend requests, invites, letters, moderation).

import crypto from "crypto";
import type { Db, Row } from "../client";
import { cleanText, sanitizeString, isGuestName } from "../../shared/safety";

export interface Notification {
  id: string;
  username: string;
  type: string;
  title: string;
  category: string;
  message: string;
  game_id: string;
  instance_id: string;
  from_user: string;
  read: boolean;
  timestamp: string;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

function toRow(r: Row): Notification {
  return {
    id: String(r.id),
    username: String(r.username),
    type: String(r.type || ""),
    title: String(r.title || ""),
    category: String(r.category || ""),
    message: String(r.message || ""),
    game_id: String(r.game_id || ""),
    instance_id: String(r.instance_id || ""),
    from_user: String(r.from_user || ""),
    read: r.read === true,
    timestamp: iso(r.timestamp),
  };
}

export interface NewNotification {
  type: string;
  message: string;
  from?: string;
  title?: string;
  category?: string;
  gameId?: string;
  instanceId?: string;
}

export class NotificationsRepo {
  constructor(private readonly db: Db) {}

  /** Store one notification. Guests have no inbox (returns null). */
  async create(username: string, n: NewNotification): Promise<Notification | null> {
    if (isGuestName(username)) return null;
    const row: Notification = {
      id: crypto.randomBytes(6).toString("hex"),
      username,
      type: sanitizeString(n.type, 30),
      title: sanitizeString(n.title || "", 100),
      category: sanitizeString(n.category || "", 40),
      message: cleanText(n.message, n.type === "announcement" ? 2000 : 500),
      game_id: typeof n.gameId === "string" ? n.gameId.slice(0, 64) : "",
      instance_id: typeof n.instanceId === "string" ? n.instanceId.slice(0, 64) : "",
      from_user: sanitizeString(n.from || "", 30),
      read: false,
      timestamp: new Date().toISOString(),
    };
    const r = await this.db.query(
      "INSERT INTO notifications (id, username, type, title, category, message, game_id, instance_id, from_user, read, timestamp) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10) RETURNING *",
      [row.id, row.username, row.type, row.title, row.category, row.message, row.game_id, row.instance_id, row.from_user, row.timestamp]
    );
    return toRow(r.rows[0]);
  }

  async listFor(username: string, limit = 200): Promise<Notification[]> {
    const r = await this.db.query("SELECT * FROM notifications WHERE username = $1 ORDER BY timestamp DESC LIMIT $2", [username, limit]);
    return r.rows.map(toRow);
  }

  async unreadCount(username: string): Promise<number> {
    const r = await this.db.query("SELECT count(*)::int AS n FROM notifications WHERE username = $1 AND read = false", [username]);
    return Number(r.rows[0]?.n ?? 0);
  }

  async markAllRead(username: string): Promise<number> {
    const r = await this.db.query("UPDATE notifications SET read = true WHERE username = $1 AND read = false RETURNING id", [username]);
    return r.rowCount;
  }

  async deleteAllFor(username: string): Promise<number> {
    const r = await this.db.query("DELETE FROM notifications WHERE username = $1", [username]);
    return r.rowCount;
  }
}
