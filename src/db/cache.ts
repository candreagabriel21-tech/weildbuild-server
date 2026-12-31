// WeildBuild server, tagged read-through cache.
// Repositories wrap reads with `cache.wrap(key, tags, loader)` and invalidate the same tags
// AFTER a write was confirmed by the database, so a cached value can never be ahead of the
// truth. Entries also expire (TTL) as a safety net against edits made outside this process
// (for example through the laptop's SQL console, which also calls /__bridge/view/reset).

import { createLogger } from "../core/logger";

const log = createLogger("cache");

interface Entry {
  value: unknown;
  tags: string[];
  expiresAt: number;
}

const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 20_000;

export class TaggedCache {
  private entries = new Map<string, Entry>();
  private hits = 0;
  private misses = 0;

  /** Return the cached value for `key`, or run `loader`, store and return its result. */
  async wrap<T>(key: string, tags: string[], loader: () => Promise<T>, ttlMs = DEFAULT_TTL_MS): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      this.hits += 1;
      return hit.value as T;
    }
    this.misses += 1;
    const value = await loader();
    // Only cache successful reads; a thrown loader error propagates and caches nothing.
    this.set(key, tags, value, ttlMs);
    return value;
  }

  set(key: string, tags: string[], value: unknown, ttlMs = DEFAULT_TTL_MS): void {
    if (this.entries.size >= MAX_ENTRIES) {
      // Drop expired entries first; if still full, drop the oldest.
      const now = Date.now();
      for (const [k, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(k);
      if (this.entries.size >= MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.set(key, { value, tags: [...new Set(tags)], expiresAt: Date.now() + ttlMs });
  }

  /** Drop every entry carrying any of these tags. */
  invalidate(...tags: string[]): number {
    const drop = new Set(tags);
    let n = 0;
    for (const [k, e] of this.entries) {
      if (e.tags.some((t) => drop.has(t))) {
        this.entries.delete(k);
        n += 1;
      }
    }
    return n;
  }

  invalidateByPrefix(prefix: string): number {
    let n = 0;
    for (const k of Array.from(this.entries.keys())) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
        n += 1;
      }
    }
    return n;
  }

  clear(): void {
    this.entries.clear();
    log.info("cache cleared");
  }

  stats(): { entries: number; hits: number; misses: number } {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses };
  }
}
