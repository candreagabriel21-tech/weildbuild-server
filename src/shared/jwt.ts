// WeildBuild server, session tickets (JWT, HMAC-SHA-256).
// A ticket proves the username; the sessions table (checked separately) proves it was not
// revoked. Guests have no row, so their ticket is short-lived and self-contained.

import { SignJWT, jwtVerify } from "jose";
import { loadConfig } from "../core/config";
import { errors } from "../core/errors";
import { isGuestName } from "./safety";

export const SESSION_TEN_YEARS_S = 10 * 365 * 24 * 3600;
export const GUEST_SESSION_S = 24 * 3600;

function key(): Uint8Array {
  return new TextEncoder().encode(loadConfig().authSecret);
}

export interface TicketPayload {
  username: string;
  /** Guests carry a random number so the name cannot be minted by anyone else. */
  guest: boolean;
  issuedAt: number;
  expiresAt: number;
  jti: string;
}

export async function signSessionToken(username: string): Promise<string> {
  const guest = isGuestName(username);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + (guest ? GUEST_SESSION_S : SESSION_TEN_YEARS_S);
  return new SignJWT({ guest, jti: cryptoRandom() })
    .setSubject(username)
    .setIssuedAt(now)
    .setExpirationTime(expiresAt)
    .setProtectedHeader({ alg: "HS256" })
    .sign(key());
}

export async function verifyTicket(token: string): Promise<TicketPayload | null> {
  if (typeof token !== "string" || token.length < 20 || token.length > 2000) return null;
  try {
    const { payload } = await jwtVerify(token, key(), { algorithms: ["HS256"] });
    const username = payload.sub;
    if (!username) return null;
    return {
      username,
      guest: payload.guest === true,
      issuedAt: typeof payload.iat === "number" ? payload.iat : 0,
      expiresAt: typeof payload.exp === "number" ? payload.exp : 0,
      jti: typeof payload.jti === "string" ? payload.jti : "",
    };
  } catch {
    return null;
  }
}

function cryptoRandom(): string {
  return require("crypto").randomBytes(12).toString("hex");
}

/** Reject a username that could not have come from a verified ticket (defence in depth). */
export function assertTicketUsername(username: string): void {
  if (!username || username.includes("..") || username.includes("/") || username.includes("\\") || username.includes("\0")) {
    throw errors.unauthorized("Invalid session ticket.");
  }
}
