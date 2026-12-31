// WeildBuild server, games tables (+ the compressed world codec).
// A game = one light row (list views) + one side row holding the world. The world is the
// creator's studioState: an opaque JSON object to the server, stored gzip-compressed with a
// sha256 that is verified on every read, in the exact "WBGZ1" layout the previous version
// wrote, so existing worlds are read as they are.

import crypto from "crypto";
import zlib from "zlib";
import type { Db, Row } from "../client";
import type { TaggedCache } from "../cache";
import { errors } from "../../core/errors";
import { cleanText } from "../../shared/safety";
import { GAME_NAME_MAX, DESCRIPTION_MAX, WORLD_MAX_JSON_CHARS, MAX_PLAYERS_LIMIT } from "../../shared/constants";

export const WBGZ_MAGIC = "WBGZ1";
const HEADER_LEN = Buffer.byteLength(WBGZ_MAGIC) + 32;

export function isPackedWorld(buf: unknown): boolean {
  const b = toBuffer(buf);
  return !!b && b.length >= HEADER_LEN && b.subarray(0, 5).toString("ascii") === WBGZ_MAGIC;
}

function toBuffer(v: unknown): Buffer | null {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return null;
}

/** gzip a studioState into "WBGZ1" + sha256(json) + gzip(json). Returns null when it cannot be serialised or is too large. */
export function packWorld(studioState: unknown): Buffer | null {
  let json: string;
  try {
    json = JSON.stringify(studioState);
  } catch {
    return null;
  }
  if (typeof json !== "string" || json.length === 0) return null;
  if (json.length > WORLD_MAX_JSON_CHARS) return null;
  const raw = Buffer.from(json, "utf8");
  const hash = crypto.createHash("sha256").update(raw).digest();
  return Buffer.concat([Buffer.from(WBGZ_MAGIC, "ascii"), hash, zlib.gzipSync(raw, { level: 6 })]);
}

/** Undo packWorld and verify the checksum. Null when damaged or not a packed world. */
export function unpackWorld(buf: unknown): { studioState: unknown; sha256: string } | null {
  const b = toBuffer(buf);
  if (!b || !isPackedWorld(b)) return null;
  try {
    const expected = b.subarray(5, HEADER_LEN);
    const raw = zlib.gunzipSync(b.subarray(HEADER_LEN));
    if (!crypto.createHash("sha256").update(raw).digest().equals(expected)) return null;
    const studioState = JSON.parse(raw.toString("utf8"));
    if (!studioState || typeof studioState !== "object" || Array.isArray(studioState)) return null;
    return { studioState, sha256: expected.toString("hex") };
  } catch {
    return null;
  }
}

/** Structural sanity check for an incoming world: a plain object that serialises under the cap. Returns the JSON length or throws. */
export function assertValidWorld(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw errors.badRequest("The world must be a JSON object.", "invalid_world");
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw errors.badRequest("The world could not be serialised.", "invalid_world");
  }
  if (json.length > WORLD_MAX_JSON_CHARS) {
    throw errors.tooLarge("This world is too big to save. Try removing some parts.");
  }
}

/** Legacy encrypted .wbworld blobs (WBWD1 header) are still accepted from old clients: decode, but never store encrypted. */
export function decodeLegacyWorldB64(b64: string): unknown | null {
  try {
    const { decryptWbworldBuffer } = require("./wbworld-compat") as typeof import("./wbworld-compat");
    const payload = decryptWbworldBuffer(Buffer.from(b64, "base64"));
    return payload?.studioState ?? null;
  } catch {
    return null;
  }
}

export interface GameMeta {
  max_players?: number;
  multiplayer?: boolean;
  spawn_point?: number[];
  public?: boolean;
  thumbnail?: string;
  game_mode?: string;
  [k: string]: unknown;
}

export interface GameRecord {
  id: string;
  name: string;
  description: string;
  creator: string;
  plays: number;
  created: string;
  last_update: string;
  extra: GameMeta;
  /** Only present on single-game reads. */
  studioState?: unknown;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

function toRecord(row: Row, studioState?: unknown): GameRecord {
  const extra = { ...((row.extra_data as GameMeta) || {}) };
  delete (extra as Record<string, unknown>).studioState;
  delete (extra as Record<string, unknown>).primitives;
  const rec: GameRecord = {
    id: String(row.id),
    name: String(row.name || ""),
    description: String(row.description || ""),
    creator: String(row.creator || ""),
    plays: Number(row.plays ?? 0),
    created: iso(row.created),
    last_update: iso(row.last_update),
    extra,
  };
  if (studioState !== undefined) rec.studioState = studioState;
  return rec;
}

/** Flatten to the API shape the client uses (extra fields at the top level). */
export function toApiGame(rec: GameRecord): Row & { id: string; name: string; creator: string; plays: number } {
  return { ...rec.extra, id: rec.id, name: rec.name, description: rec.description, creator: rec.creator, plays: rec.plays, created: rec.created, last_update: rec.last_update, ...(rec.studioState !== undefined ? { studioState: rec.studioState } : {}) };
}

/** Server-side rules for metadata a publisher may set. */
export function sanitizeGameMeta(input: Record<string, unknown>): GameMeta {
  const out: GameMeta = {};
  if (input.max_players !== undefined) {
    const n = Math.floor(Number(input.max_players));
    out.max_players = Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_PLAYERS_LIMIT) : 10;
  }
  out.multiplayer = (out.max_players ?? 10) > 1;
  if (Array.isArray(input.spawn_point) && input.spawn_point.length === 3 && input.spawn_point.every((n) => typeof n === "number" && Number.isFinite(n))) {
    out.spawn_point = (input.spawn_point as number[]).map((n) => Math.max(-100_000, Math.min(100_000, n)));
  }
  const thumb = input.thumbnail;
  if (typeof thumb === "string" && /^data:image\/(jpeg|png);base64,/.test(thumb) && thumb.length <= 300_000) out.thumbnail = thumb;
  if (typeof input.game_mode === "string" && input.game_mode.length <= 40) out.game_mode = cleanText(input.game_mode, 40);
  out.public = true;
  return out;
}

export class GamesRepo {
  constructor(private readonly db: Db, private readonly cache: TaggedCache) {}

  private listTag(): string {
    return "games:list";
  }

  async get(id: string, withWorld = true): Promise<GameRecord | null> {
    if (!id || id.length > 64 || id.includes("..") || id.includes("/") || id.includes("\\")) return null;
    const r = await this.db.query("SELECT * FROM games WHERE id = $1", [id]);
    if (!r.rows[0]) return null;
    if (!withWorld) return toRecord(r.rows[0]);
    const w = await this.db.query("SELECT world FROM game_worlds WHERE game_id = $1", [id]);
    let studioState: unknown;
    if (w.rows[0]) {
      const unpacked = unpackWorld(w.rows[0].world);
      if (!unpacked) {
        throw errors.internal("This world's stored copy failed its checksum check and was refused.");
      }
      studioState = unpacked.studioState;
    } else {
      studioState = (r.rows[0].extra_data as GameMeta)?.studioState ?? null;
    }
    return toRecord(r.rows[0], studioState);
  }

  async list(): Promise<GameRecord[]> {
    return this.cache.wrap(this.listTag(), [this.listTag()], async () => {
      const r = await this.db.query("SELECT id, name, description, creator, plays, created, last_update, extra_data FROM games ORDER BY created DESC LIMIT 2000");
      return r.rows.map((row) => toRecord(row));
    }, 15_000);
  }

  async listByCreator(creator: string): Promise<GameRecord[]> {
    const all = await this.list();
    return all.filter((g) => g.creator === creator);
  }

  async countByCreator(creator: string): Promise<number> {
    const r = await this.db.query("SELECT count(*)::int AS n FROM games WHERE creator = $1", [creator]);
    return Number(r.rows[0]?.n ?? 0);
  }

  /** Create a game with its world in ONE transaction. */
  async create(input: { name: string; description: string; creator: string; meta: GameMeta; studioState: unknown }): Promise<GameRecord> {
    const id = crypto.randomBytes(8).toString("hex");
    const packed = input.studioState ? packWorld(input.studioState) : null;
    await this.db.tx([
      { sql: "INSERT INTO games (id, name, description, creator, plays, extra_data) VALUES ($1, $2, $3, $4, 0, $5::jsonb)", params: [id, cleanText(input.name, GAME_NAME_MAX) || "Untitled Game", cleanText(input.description, DESCRIPTION_MAX), input.creator, JSON.stringify(input.meta)] },
      ...(packed ? [{ sql: "INSERT INTO game_worlds (game_id, world, bytes_len) VALUES ($1, $2, $3)", params: [id, packed, packed.length] }] : []),
    ]);
    this.cache.invalidate(this.listTag());
    return (await this.get(id))!;
  }

  /** Update metadata and/or world. */
  async update(id: string, patch: { name?: string; description?: string; meta?: GameMeta; studioState?: unknown }): Promise<GameRecord | null> {
    const existing = await this.get(id, false);
    if (!existing) return null;
    const statements: { sql: string; params?: unknown[] }[] = [];
    if (patch.name !== undefined || patch.description !== undefined) {
      statements.push({
        sql: "UPDATE games SET name = COALESCE($2, name), description = COALESCE($3, description), last_update = now() WHERE id = $1",
        params: [id, patch.name !== undefined ? cleanText(patch.name, GAME_NAME_MAX) || "Untitled Game" : null, patch.description !== undefined ? cleanText(patch.description, DESCRIPTION_MAX) : null],
      });
    }
    if (patch.meta) {
      statements.push({ sql: "UPDATE games SET extra_data = extra_data || $2::jsonb, last_update = now() WHERE id = $1", params: [id, JSON.stringify(patch.meta)] });
    }
    if (patch.studioState !== undefined) {
      assertValidWorld(patch.studioState);
      const packed = packWorld(patch.studioState);
      if (!packed) throw errors.tooLarge("This world is too big to save. Try removing some parts.");
      statements.push({
        sql: "INSERT INTO game_worlds (game_id, world, bytes_len, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (game_id) DO UPDATE SET world = EXCLUDED.world, bytes_len = EXCLUDED.bytes_len, updated_at = now()",
        params: [id, packed, packed.length],
      });
      statements.push({ sql: "UPDATE games SET extra_data = extra_data - 'studioState', last_update = now() WHERE id = $1", params: [id] });
    }
    if (statements.length > 0) await this.db.tx(statements);
    this.cache.invalidate(this.listTag());
    return this.get(id);
  }

  async incrementPlays(id: string): Promise<void> {
    await this.db.query("UPDATE games SET plays = plays + 1 WHERE id = $1", [id]);
    this.cache.invalidate(this.listTag());
  }

  async delete(id: string): Promise<boolean> {
    const r = await this.db.tx([
      { sql: "DELETE FROM game_worlds WHERE game_id = $1", params: [id] },
      { sql: "DELETE FROM games WHERE id = $1 RETURNING id", params: [id] },
    ]);
    this.cache.invalidate(this.listTag());
    return r[1].rows.length > 0;
  }
}
