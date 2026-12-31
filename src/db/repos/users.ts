// WeildBuild server, users table.
// The ONLY file with SQL for `users`. Reads go through the tagged cache (key = users:<name>);
// every write invalidates that key AFTER the database confirmed it, so a cached profile can
// never be ahead of the truth. The API shape uses the snake_case names the client expects.

import type { Db, Row } from "../client";
import type { TaggedCache } from "../cache";
import { errors } from "../../core/errors";
import { isGuestName, sanitizeString, smallJson, cleanText } from "../../shared/safety";

export interface BanInfo {
  is_banned: boolean;
  reason: string;
  until?: string;
}

export interface VisualSettings {
  dark_mode: boolean;
  ui_scale: number;
  animations: boolean;
  reduce_motion: boolean;
}

export interface ApiUser {
  username: string;
  password: string;
  salt: string;
  hash_version: number;
  avatar: Record<string, unknown>;
  webuy: number;
  items_owned: string[];
  friends: string[];
  friend_requests: string[];
  sent_requests: string[];
  blocked_users: string[];
  description: string;
  admin_role: "none" | "admin" | "top_admin";
  is_guest: boolean;
  banned: BanInfo;
  warnings: number;
  created: string;
  last_login: string;
  notifications: string[];
  profile_visible: boolean;
  notify_friends: boolean;
  notify_purchases: boolean;
  notify_games: boolean;
  notify_toasts: boolean;
  visual_settings: VisualSettings;
  language: string;
  email: string;
  unread_messages: number;
  user_id: number;
  user_key: string | null;
  messages: Record<string, unknown>;
  inventory: unknown[];
}

export type PublicUser = Omit<ApiUser, "password" | "salt" | "notifications" | "messages" | "email" | "unread_messages">;

export const DEFAULT_VISUAL_SETTINGS: VisualSettings = { dark_mode: false, ui_scale: 1, animations: true, reduce_motion: false };
export const GUEST_AVATAR = { shirt: "SHIRT-9", left_leg: "PANTS-2", right_leg: "PANTS-2", face: "FACE-1", skin: "#f5f0e6" };
const DEFAULT_AVATAR = { shirt: "SHIRT-1", left_leg: "PANTS-1", right_leg: "PANTS-1", face: "FACE-1", skin: "#f8ff6d" };

/** Items every account owns for free (the shop is not shown; nobody is left without basics). */
export const STARTER_ITEMS: string[] = [
  ...Array.from({ length: 9 }, (_, i) => `SHIRT-${i + 1}`),
  ...Array.from({ length: 7 }, (_, i) => `PANTS-${i + 1}`),
  "FACE-1", "FACE-7", "FACE-12", "FACE-4", "FACE-8", "FACE-9", "FACE-15", "FACE-19", "FACE-20",
];

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : new Date(0).toISOString());
const arr = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const role = (v: unknown): ApiUser["admin_role"] => (v === "admin" || v === "top_admin" ? v : "none");

export function rowToUser(row: Row): ApiUser {
  const bannedRaw = obj(row.banned);
  const banned: BanInfo = { is_banned: bannedRaw.is_banned === true, reason: String(bannedRaw.reason || "") };
  if (typeof bannedRaw.until === "string" && bannedRaw.until) banned.until = bannedRaw.until;
  return {
    username: String(row.username),
    password: String(row.password || ""),
    salt: String(row.salt || ""),
    hash_version: Number(row.hash_version ?? 1),
    avatar: obj(row.avatar),
    webuy: Number(row.webuy ?? 0),
    items_owned: arr(row.items_owned),
    friends: arr(row.friends),
    friend_requests: arr(row.friend_requests),
    sent_requests: arr(row.sent_requests),
    blocked_users: arr(row.blocked_users),
    description: String(row.description || ""),
    admin_role: role(row.admin_role),
    is_guest: row.is_guest === true,
    banned,
    warnings: Number(row.warnings ?? 0),
    created: iso(row.created),
    last_login: iso(row.last_login),
    notifications: arr(row.notifications),
    profile_visible: row.profile_visible !== false,
    notify_friends: row.notify_friends !== false,
    notify_purchases: row.notify_purchases !== false,
    notify_games: row.notify_games !== false,
    notify_toasts: row.notify_toasts !== false,
    visual_settings: { ...DEFAULT_VISUAL_SETTINGS, ...obj(row.visual_settings) } as VisualSettings,
    language: String(row.language || "en"),
    email: String(row.email || ""),
    unread_messages: Number(row.unread_messages ?? 0),
    user_id: Number(row.user_id ?? 0),
    user_key: typeof row.user_key === "string" ? row.user_key : null,
    messages: obj(row.messages),
    inventory: Array.isArray(row.inventory) ? (row.inventory as unknown[]) : [],
  };
}

export function stripSensitive<T extends Partial<ApiUser>>(user: T): PublicUser {
  const { password: _p, salt: _s, notifications: _n, messages: _m, email: _e, unread_messages: _u, ...rest } = user as ApiUser;
  return rest;
}

/** Profile fields a user may change on their own account (everything else needs an admin). */
const SELF_EDITABLE: Record<string, string> = {
  description: "description",
  language: "language",
  profile_visible: "profile_visible",
  notify_friends: "notify_friends",
  notify_purchases: "notify_purchases",
  notify_games: "notify_games",
  notify_toasts: "notify_toasts",
  avatar: "avatar",
  visual_settings: "visual_settings",
};
const ADMIN_EDITABLE: Record<string, string> = { admin_role: "admin_role", banned: "banned", warnings: "warnings", webuy: "webuy", items_owned: "items_owned" };

/** Build a safe column patch from an API-shaped update. Unknown keys are dropped silently. */
export function filterUserUpdates(updates: Record<string, unknown>, isAdmin: boolean): Row {
  const out: Row = {};
  const allowed = isAdmin ? { ...SELF_EDITABLE, ...ADMIN_EDITABLE } : SELF_EDITABLE;
  for (const [key, column] of Object.entries(allowed)) {
    if (!(key in updates)) continue;
    const v = updates[key];
    switch (key) {
      case "description":
        out[column] = cleanText(v, 200);
        break;
      case "language":
        out[column] = sanitizeString(v, 10) || "en";
        break;
      case "avatar":
      case "visual_settings":
        if (smallJson(v)) out[column] = JSON.stringify(v);
        break;
      case "banned":
        if (v && typeof v === "object") out[column] = JSON.stringify({ is_banned: (v as BanInfo).is_banned === true, reason: sanitizeString((v as BanInfo).reason, 200), until: typeof (v as BanInfo).until === "string" ? (v as BanInfo).until : undefined });
        break;
      case "items_owned":
        if (Array.isArray(v)) out[column] = (v as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 500);
        break;
      case "webuy":
      case "warnings":
        if (typeof v === "number" && Number.isFinite(v)) out[column] = Math.max(0, Math.floor(v));
        break;
      case "admin_role":
        if (v === "none" || v === "admin" || v === "top_admin") out[column] = v;
        break;
      default:
        if (typeof v === "boolean") out[column] = v;
    }
  }
  return out;
}

export function guestProfile(username: string): ApiUser {
  const now = new Date().toISOString();
  return {
    username,
    password: "",
    salt: "",
    hash_version: 1,
    avatar: { ...GUEST_AVATAR },
    webuy: 0,
    items_owned: ["FACE-1", "SHIRT-9", "PANTS-2"],
    friends: [],
    friend_requests: [],
    sent_requests: [],
    blocked_users: [],
    description: "",
    admin_role: "none",
    is_guest: true,
    banned: { is_banned: false, reason: "" },
    warnings: 0,
    created: now,
    last_login: now,
    notifications: [],
    profile_visible: true,
    notify_friends: true,
    notify_purchases: true,
    notify_games: true,
    notify_toasts: true,
    visual_settings: { ...DEFAULT_VISUAL_SETTINGS },
    language: "en",
    email: "",
    unread_messages: 0,
    user_id: 0,
    user_key: null,
    messages: {},
    inventory: [],
  };
}

export class UsersRepo {
  constructor(private readonly db: Db, private readonly cache: TaggedCache) {}

  private tag(username: string): string {
    return `users:${username}`;
  }

  /** Full profile (with password hash) or null. Guests get an in-memory profile. */
  async get(username: string): Promise<ApiUser | null> {
    if (!username || username.includes("..") || username.includes("/") || username.includes("\\")) return null;
    if (isGuestName(username)) return guestProfile(username);
    return this.cache.wrap(this.tag(username), [this.tag(username)], async () => {
      const r = await this.db.query("SELECT * FROM users WHERE username = $1", [username]);
      return r.rows[0] ? rowToUser(r.rows[0]) : null;
    });
  }

  async getByKey(key: string): Promise<ApiUser | null> {
    if (!key || !key.startsWith("USER-")) return null;
    const userKey = key.slice(5);
    if (userKey.length < 2 || userKey.length > 50) return null;
    const r = await this.db.query("SELECT * FROM users WHERE user_key = $1", [userKey]);
    return r.rows[0] ? rowToUser(r.rows[0]) : null;
  }

  /** Case-insensitive "does this name exist" (so nobody can pose as Alex by registering alex). */
  async existsCaseInsensitive(username: string): Promise<boolean> {
    const r = await this.db.query("SELECT 1 FROM users WHERE lower(username) = lower($1)", [username]);
    return r.rows.length > 0;
  }

  /** Create an account. Returns the stored user. Throws a conflict error when the name is taken. */
  async create(username: string, passwordHash: string, salt: string): Promise<ApiUser> {
    const userKey = await this.uniqueKey();
    const r = await this.db.query(
      `INSERT INTO users (username, password, salt, hash_version, user_key, avatar, items_owned, webuy, description, created, last_login, visual_settings)
       VALUES ($1, $2, $3, 1, $4, $5::jsonb, $6, $7, '', now(), now(), $8::jsonb)
       ON CONFLICT (username) DO NOTHING
       RETURNING *`,
      [username, passwordHash, salt, userKey, JSON.stringify(DEFAULT_AVATAR), STARTER_ITEMS, 20, JSON.stringify(DEFAULT_VISUAL_SETTINGS)]
    );
    if (!r.rows[0]) throw errors.conflict("Username already exists", "username_taken");
    const user = rowToUser(r.rows[0]);
    this.cache.set(this.tag(username), [this.tag(username)], user);
    return user;
  }

  private async uniqueKey(): Promise<string> {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for (let attempt = 0; attempt < 10; attempt++) {
      const bytes: Buffer = require("crypto").randomBytes(8);
      let key = "";
      for (let i = 0; i < 8; i++) key += chars[bytes[i] % chars.length];
      const r = await this.db.query("SELECT 1 FROM users WHERE user_key = $1", [key]);
      if (r.rows.length === 0) return key;
    }
    return `${Date.now().toString(36)}`;
  }

  /** Apply a column patch and return the fresh profile. JSON columns are cast explicitly. */
  async update(username: string, patch: Row): Promise<ApiUser | null> {
    const keys = Object.keys(patch);
    if (keys.length === 0) return this.get(username);
    const jsonCols = new Set(["avatar", "banned", "visual_settings"]);
    const assignments = keys.map((k, i) => (jsonCols.has(k) ? `"${k}" = $${i + 1}::jsonb` : `"${k}" = $${i + 1}`)).join(", ");
    const sql = `UPDATE users SET ${assignments} WHERE username = $${keys.length + 1} RETURNING *`;
    const r = await this.db.query(sql, [...keys.map((k) => patch[k]), username]);
    this.cache.invalidate(this.tag(username));
    return r.rows[0] ? rowToUser(r.rows[0]) : null;
  }

  /** Replace the whole row (used for login housekeeping: hash upgrades, starter items). */
  async save(user: ApiUser): Promise<void> {
    await this.db.query(
      `UPDATE users SET password = $2, salt = $3, hash_version = $4, avatar = $5::jsonb, webuy = $6, items_owned = $7, description = $8,
         last_login = $9, visual_settings = $10::jsonb WHERE username = $1`,
      [
        user.username, user.password, user.salt, user.hash_version, JSON.stringify(user.avatar), user.webuy, user.items_owned,
        user.description, new Date(user.last_login), JSON.stringify(user.visual_settings),
      ]
    );
    this.cache.invalidate(this.tag(user.username));
  }

  async search(query: string, limit = 20): Promise<ApiUser[]> {
    const r = await this.db.query("SELECT * FROM users WHERE username ILIKE $1 ORDER BY username LIMIT $2", [`%${query.replace(/[%_\\]/g, "\\$&")}%`, limit]);
    return r.rows.map(rowToUser);
  }

  async list(opts: { search?: string; limit?: number } = {}): Promise<ApiUser[]> {
    const limit = Math.min(Math.max(opts.limit || 100, 1), 500);
    if (opts.search) return this.search(opts.search, limit);
    const r = await this.db.query("SELECT * FROM users ORDER BY created DESC LIMIT $1", [limit]);
    return r.rows.map(rowToUser);
  }

  async count(): Promise<number> {
    const r = await this.db.query("SELECT count(*)::int AS n FROM users");
    return Number(r.rows[0]?.n ?? 0);
  }

  async delete(username: string): Promise<boolean> {
    const r = await this.db.query("DELETE FROM users WHERE username = $1", [username]);
    this.cache.invalidate(this.tag(username));
    return (r.rowCount ?? 0) > 0;
  }

  /** Guest rows from before guests became rowless; removed once they are older than a day. */
  async purgeStaleGuests(maxAgeHours = 24): Promise<number> {
    const r = await this.db.tx([
      { sql: "DELETE FROM sessions WHERE username IN (SELECT username FROM users WHERE is_guest = true AND last_login < now() - ($1 || ' hours')::interval)", params: [String(maxAgeHours)] },
      { sql: "DELETE FROM notifications WHERE username IN (SELECT username FROM users WHERE is_guest = true AND last_login < now() - ($1 || ' hours')::interval)", params: [String(maxAgeHours)] },
      { sql: "DELETE FROM users WHERE is_guest = true AND last_login < now() - ($1 || ' hours')::interval RETURNING username", params: [String(maxAgeHours)] },
    ]);
    return r[2].rows.length;
  }
}
