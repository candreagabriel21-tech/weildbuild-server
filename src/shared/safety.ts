// WeildBuild server, text and name safety.
// Every string that comes from a client passes through one of these before it is stored or
// shown to another user. Output is plain text: tags, event handlers and script URLs are removed.

import { errors } from "../core/errors";

export const RESERVED_USERNAMES = new Set(["admin", "administrator", "weildbuild", "server", "system", "moderator", "guest", "root", "staff", "weildbuild_team", "null", "undefined"]);

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const GUEST_RE = /^Guest-\d{4,10}$/;

export function validateUsername(username: string): void {
  if (typeof username !== "string" || !USERNAME_RE.test(username)) {
    throw errors.badRequest("Username must be 3-20 characters: letters, numbers or underscores.", "invalid_username");
  }
  if (isReservedName(username)) throw errors.badRequest("That username is reserved.", "reserved_username");
}

export function isReservedName(username: string): boolean {
  return RESERVED_USERNAMES.has(username.toLowerCase());
}

export function isGuestName(username: unknown): boolean {
  return typeof username === "string" && GUEST_RE.test(username);
}

/** Remove HTML tags, javascript: URLs and on* event attributes; cap the length. */
export function sanitizeString(input: unknown, maxLength = 200): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/<[^>]*>/g, "")
    .replace(/javascript:/gi, "")
    .replace(/\bon\w+\s*=/gi, "")
    .slice(0, maxLength);
}

/** Trim, collapse whitespace, strip control characters and sanitise. Empty result → "". */
export function cleanText(input: unknown, maxLength = 500): string {
  if (typeof input !== "string") return "";
  return sanitizeString(input.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), maxLength);
}

/** True when a value is small enough JSON to store in a profile field. */
export function smallJson(value: unknown, maxBytes = 16_000): boolean {
  try {
    return JSON.stringify(value).length <= maxBytes;
  } catch {
    return false;
  }
}

/** Hex colour (#rgb or #rrggbb) or undefined. */
export function safeColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value.toLowerCase() : undefined;
}

/** Flood limiter for socket traffic: allows `max` calls per `windowMs` per key. */
export function floodLimiter(max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return true;
  };
}

/** Validate a URL if present; returns undefined for empty input. Only http(s) is accepted. */
export function safeHttpUrl(value: unknown, maxLength = 300): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  return u.toString().slice(0, maxLength);
}
