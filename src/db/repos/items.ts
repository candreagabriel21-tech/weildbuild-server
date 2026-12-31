// WeildBuild server, items table (avatar wardrobe: faces, shirts, pants).
// The catalog is static content shipped in data/items/*.json and seeded on first boot.

import fs from "fs";
import path from "path";
import type { Db, Row } from "../client";
import type { TaggedCache } from "../cache";
import { errors } from "../../core/errors";
import { sanitizeString, safeColor } from "../../shared/safety";

export interface Item {
  id: string;
  display_name: string;
  item_type: "face" | "shirt" | "pants" | string;
  price: number;
  description: string;
  creator: string;
  color: string;
  date_created: string;
  /** Image path for faces, null for colour items. */
  data: string | null;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

function toRow(r: Row): Item {
  return {
    id: String(r.id),
    display_name: String(r.display_name || ""),
    item_type: String(r.item_type || ""),
    price: Number(r.price ?? 0),
    description: String(r.description || ""),
    creator: String(r.creator || "WeildBuild"),
    color: String(r.color || "#888888"),
    date_created: iso(r.date_created),
    data: typeof r.data === "string" ? r.data : null,
  };
}

/** Official item colours (the client keeps its own copy in sync for rendering). */
export const ITEM_COLORS: Record<string, string> = {
  "FACE-1": "#FFD700", "FACE-2": "#87CEEB", "FACE-3": "#FFD700", "FACE-4": "#87CEEB",
  "FACE-5": "#7B8794", "FACE-6": "#00BFFF", "FACE-7": "#8B4513", "FACE-8": "#9370DB",
  "FACE-9": "#FF4500", "FACE-11": "#32CD32", "FACE-12": "#FF6347", "FACE-13": "#4169E1",
  "FACE-14": "#FF1493", "FACE-15": "#00CED1", "FACE-16": "#FF8C00", "FACE-17": "#8A2BE2",
  "FACE-18": "#2E8B57", "FACE-19": "#DC143C", "FACE-20": "#4B0082", "FACE-21": "#8B4513",
  "SHIRT-1": "#CC0000", "SHIRT-2": "#FF9B0F", "SHIRT-3": "#228B22", "SHIRT-4": "#6A0DAD",
  "SHIRT-5": "#FFD700", "SHIRT-6": "#191970", "SHIRT-7": "#FFB6C1", "SHIRT-8": "#006994",
  "SHIRT-9": "#706e6e",
  "PANTS-1": "#2196F3", "PANTS-2": "#0D1B2A", "PANTS-3": "#556B2F", "PANTS-4": "#FF6347",
  "PANTS-5": "#F5F5F5", "PANTS-6": "#7B2D8E", "PANTS-7": "#ffc430",
};

/** Load the shipped catalog (data/items/*.json uses the client's field names). Returns [] when the folder is missing. */
export function loadItemSeeds(dir = path.join(process.cwd(), "data", "items")): Row[] {
  if (!fs.existsSync(dir)) return [];
  const out: Row[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Row;
      const id = raw.item_key ?? raw.id;
      if (typeof id !== "string") continue;
      out.push({
        id,
        display_name: String(raw.name ?? raw.display_name ?? id),
        item_type: String(raw.type ?? raw.item_type ?? ""),
        price: Number(raw.price ?? 0),
        description: String(raw.description ?? ""),
        creator: String(raw.creator ?? "WeildBuild"),
        color: ITEM_COLORS[id] || String(raw.color || "#888888"),
        data: typeof raw.data === "string" ? raw.data : null,
      });
    } catch {
      // a damaged seed file is skipped; the rest still load
    }
  }
  return out;
}

export class ItemsRepo {
  constructor(private readonly db: Db, private readonly cache: TaggedCache) {}

  private tag(): string {
    return "items:all";
  }

  private async all(): Promise<Item[]> {
    return this.cache.wrap(this.tag(), [this.tag()], async () => {
      const r = await this.db.query("SELECT * FROM items ORDER BY item_type, id");
      return r.rows.map(toRow);
    }, 10 * 60_000);
  }

  async list(type?: string): Promise<Item[]> {
    const all = await this.all();
    return type ? all.filter((i) => i.item_type === type) : all;
  }

  async get(id: string): Promise<Item | null> {
    const all = await this.all();
    return all.find((i) => i.id === id) || null;
  }

  /** Insert any missing catalog entries. Returns how many were added. */
  async seed(): Promise<number> {
    const seeds = loadItemSeeds();
    if (seeds.length === 0) return 0;
    const existing = new Set((await this.all()).map((i) => i.id));
    let added = 0;
    for (const s of seeds) {
      if (existing.has(String(s.id))) continue;
      await this.db.query(
        "INSERT INTO items (id, display_name, item_type, price, description, creator, color, data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING",
        [String(s.id), sanitizeString(s.display_name, 60), sanitizeString(s.item_type, 20), Math.max(0, Number(s.price) || 0), sanitizeString(s.description, 200), "WeildBuild", safeColor(s.color) || "#888888", typeof s.data === "string" ? s.data : null]
      );
      added += 1;
    }
    if (added) this.cache.invalidate(this.tag());
    return added;
  }

  /** Race-safe purchase: the balance is checked and changed in one statement. */
  async purchase(username: string, itemId: string): Promise<{ webuy: number; item: Item }> {
    const item = await this.get(itemId);
    if (!item) throw errors.notFound("Item not found.");
    const r = await this.db.query(
      `UPDATE users SET items_owned = array_append(items_owned, $2), webuy = webuy - $3
       WHERE username = $1 AND NOT ($2 = ANY(items_owned)) AND webuy >= $3 RETURNING webuy`,
      [username, itemId, item.price]
    );
    if (!r.rows[0]) {
      const u = await this.db.query("SELECT webuy, items_owned FROM users WHERE username = $1", [username]);
      if (!u.rows[0]) throw errors.notFound("User not found.");
      if ((u.rows[0].items_owned as string[]).includes(itemId)) throw errors.badRequest("You already own this item.", "already_owned");
      throw errors.paymentRequired(`You need ${item.price} WeBuy for this.`);
    }
    return { webuy: Number(r.rows[0].webuy), item };
  }
}
