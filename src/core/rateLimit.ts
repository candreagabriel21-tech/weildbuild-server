// WeildBuild server, rate limiter.
// In-memory fixed-window counters (one process = one truth). Each "kind" has its own limit;
// the key is `kind:identifier` (IP, username or both) so one stranger's wrong guesses can
// never lock somebody else out. Memory is bounded: stale windows are swept periodically.

import { errors } from "./errors";

export interface RateRule {
  /** Maximum hits inside `windowMs`. */
  max: number;
  windowMs: number;
  /** Message shown when the limit is hit. */
  message: string;
}

export const RATE_RULES: Record<string, RateRule> = {
  register: { max: 5, windowMs: 15 * 60_000, message: "Too many accounts created from this network. Try again in 15 minutes." },
  login: { max: 12, windowMs: 15 * 60_000, message: "Too many login attempts. Try again in 15 minutes." },
  guest: { max: 10, windowMs: 60 * 60_000, message: "Too many guest sessions from this network. Try again later." },
  general_api: { max: 600, windowMs: 60_000, message: "Too many requests. Please slow down." },
  create_game: { max: 10, windowMs: 10 * 60_000, message: "Too many games created. Try again in a few minutes." },
  join_instance: { max: 30, windowMs: 60_000, message: "Too many joins. Please slow down." },
  chat: { max: 8, windowMs: 10_000, message: "You are sending messages too fast." },
  socket_messages: { max: 120, windowMs: 10_000, message: "Too much network activity." },
  search: { max: 30, windowMs: 60_000, message: "Too many searches. Please slow down." },
  announce: { max: 5, windowMs: 60 * 60_000, message: "Too many announcements. Please slow down." },
  report: { max: 10, windowMs: 60 * 60_000, message: "Too many reports. Please slow down." },
};

interface Bucket {
  count: number;
  windowStart: number;
}

const buckets = new Map<string, Bucket>();
const SWEEP_INTERVAL_MS = 5 * 60_000;
let sweeper: NodeJS.Timeout | null = null;

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, b] of buckets) {
      const kind = key.slice(0, key.indexOf(":"));
      const rule = RATE_RULES[kind];
      if (!rule || now - b.windowStart > rule.windowMs * 2) buckets.delete(key);
    }
    // Hard cap on memory even under a flood of distinct keys.
    if (buckets.size > 50_000) buckets.clear();
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();
}

/**
 * Consume one hit. Returns null when allowed, or an AppError (429) when the limit is reached.
 * The counter is NOT incremented while the caller is already blocked, so a block always ends.
 */
export function rateLimit(kind: string, identifier: string): void {
  const rule = RATE_RULES[kind];
  if (!rule) throw new Error(`Unknown rate limit kind: ${kind}`);
  ensureSweeper();
  const key = `${kind}:${identifier}`;
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now - b.windowStart >= rule.windowMs) {
    buckets.set(key, { count: 1, windowStart: now });
    return;
  }
  if (b.count >= rule.max) {
    const retryAfter = Math.ceil((b.windowStart + rule.windowMs - now) / 1000);
    throw errors.rateLimited(rule.message, retryAfter);
  }
  b.count += 1;
}

/** Forget the counter (used after a successful login so a few wrong guesses don't linger). */
export function rateLimitReset(kind: string, identifier: string): void {
  buckets.delete(`${kind}:${identifier}`);
}

/** Tests only. */
export function rateLimitClearAll(): void {
  buckets.clear();
}
