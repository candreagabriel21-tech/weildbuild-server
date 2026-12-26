// Child-safety helpers shared by the Main, Realtime and Game Host servers.

export const GUEST_NAME = /^Guest-\d{4,10}$/;
export function isGuestName(name: unknown): boolean {
  return typeof name === "string" && GUEST_NAME.test(name);
}

const EMAIL = /[\w.+-]+\s*@\s*[\w-]+(\.[\w-]+)+/g;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|gg|io|me|app|xyz|ru|uk|co|tv|ly)\b(?:\/\S*)?/gi;
const PHONE = /\+?\d(?:[\s().-]?\d){8,}/g;

/** Hide links, e-mail addresses and phone numbers in text other players read.
 *  This is NOT a swear-word filter. */
export function cleanText(text: string): string {
  return text.replace(EMAIL, "[hidden]").replace(LINK, "[hidden]").replace(PHONE, "[hidden]");
}

const RESERVED = /^(weildbuild.*|admin|administrator|moderator|mod|system|staff|owner|support|guest.*)$/i;
export function isReservedName(name: string): boolean {
  return RESERVED.test(name);
}

/** Simple per-key flood limiter for socket events. */
export function floodLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear();
    return true;
  };
}

/** Is a client-supplied JSON value small enough to store or relay? */
export function smallJson(value: unknown, maxChars = 4000): boolean {
  try {
    return (JSON.stringify(value) || "").length <= maxChars;
  } catch {
    return false;
  }
}

/** What one player may see about ANOTHER player. Private lists stay empty
 *  (not missing) so existing clients keep working. */
export function publicProfile(user: any, viewer?: string | null): any {
  const hidden = user.profile_visible === false;
  const incoming = viewer && (user.friend_requests || []).includes(viewer) ? [viewer] : [];
  return {
    username: user.username,
    user_key: user.user_key,
    user_id: user.user_id,
    avatar: user.avatar,
    admin_role: user.admin_role,
    is_guest: user.is_guest,
    profile_visible: !hidden,
    description: hidden ? "" : user.description,
    created: hidden ? "" : user.created,
    last_login: hidden ? "" : user.last_login,
    items_owned: hidden ? [] : user.items_owned,
    friends: hidden ? [] : user.friends,
    friend_requests: incoming,
    sent_requests: [],
    blocked_users: [],
    notifications: [],
    inventory: [],
    messages: {},
  };
}
