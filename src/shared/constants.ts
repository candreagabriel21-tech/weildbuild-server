// ═══════════════════════════════════════════════════════════
// WeildBuild Shared, platform constants
// ═══════════════════════════════════════════════════════════

/** Max devices logged into the same account at once (oldest evicted). */
export const MAX_SESSIONS_PER_USER = 5;

/** JWT lifetime: 10 years (sessions "never expire", matching the old system). */
export const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 365 * 10;

/** Guest tickets are short-lived: there is no account behind them. */
export const GUEST_SESSION_SECONDS = 60 * 60 * 24;

/** Largest room a game may ask for. */
export const MAX_PLAYERS_LIMIT = 30;

/** Rate limit presets, ported from the original security.ts.
 *  v1.3.1: register raised 5 -> 10 per hour. 5 was too tight while
 *  testing (EVERY register press counts, including attempts that
 *  fail validation, e.g. username already taken), the developer
 *  got locked out during their own testing. 10/h is still plenty
 *  of anti-spam protection for account creation. */
export const RATE_LIMITS: Record<string, { maxAttempts: number; windowMs: number }> = {
  register: { maxAttempts: 10, windowMs: 60 * 60 * 1000 }, // 10 registrations per hour per IP
  login: { maxAttempts: 10, windowMs: 15 * 60 * 1000 }, // per IP + account
  login_account: { maxAttempts: 50, windowMs: 15 * 60 * 1000 }, // per account, all IPs
  guest: { maxAttempts: 60, windowMs: 60 * 60 * 1000 }, // schools share one IP
  buy_item: { maxAttempts: 100, windowMs: 60 * 1000 },
  send_message: { maxAttempts: 60, windowMs: 60 * 1000 },
  create_game: { maxAttempts: 30, windowMs: 60 * 1000 },
  update_user: { maxAttempts: 300, windowMs: 60 * 1000 },
  general_api: { maxAttempts: 600, windowMs: 60 * 1000 },
  join_instance: { maxAttempts: 60, windowMs: 60 * 1000 },
  create_report: { maxAttempts: 10, windowMs: 60 * 60 * 1000 }, // 10 reports per hour
};

/** Default max players per game instance (user spec: 10). */
export const DEFAULT_MAX_PLAYERS_PER_INSTANCE = 10;

/** A host is considered dead if no heartbeat for this long. */
export const HOST_STALE_MS = 60 * 1000;

/** Prefixes allowed through the public /storage/download proxy. */
export const STORAGE_PUBLIC_PREFIXES = ["items/", "assets/"];

/** Fields users may update on their own profile. */
export const ALLOWED_USER_UPDATES = [
  "avatar", "description", "profile_visible", "notify_friends",
  "notify_purchases", "notify_games", "notify_toasts", "visual_settings", "language",
];

/**
 * Fields only admins may modify.
 *
 * v1.2.1 security fix: `admin_role` and `banned` are NO LONGER editable
 * through PUT /users (even by admins). A plain admin could previously
 * promote themselves to top_admin or ban fellow admins, bypassing every
 * rail that /admin/moderate enforces. Role and ban changes now go through
 * /admin/moderate exclusively. Only economy fields remain here.
 */
export const ADMIN_ONLY_FIELDS = ["webuy", "items_owned"];
