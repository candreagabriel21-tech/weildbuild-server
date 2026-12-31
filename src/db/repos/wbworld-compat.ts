// WeildBuild server, legacy .wbworld reader.
// File > Export in the studio writes an encrypted ".wbworld" file (WBWD1). Older clients
// uploaded that file as the game's world; this decrypts it so those publishes keep working.
// The server never stores this format, it only reads it. Must match the browser's wbworld.ts.

import { createDecipheriv, createHash } from "crypto";
import { inflateRawSync } from "zlib";

const MAGIC = Buffer.from([0x57, 0x42, 0x57, 0x44, 0x31]); // "WBWD1"
const VERSION = 1;
const FLAG_COMPRESSED = 0b1;
const IV_LENGTH = 12;
const HEADER_LENGTH = 7;
const TAG_LENGTH = 16;
const KEY_MATERIAL = "wb" + "world" + "-v1:" + "9f3k" + "d71q" + "zwx4" + "nc8p" + "2m5v" + "t06y" + "b-key";
export const WBWORLD_MAX_BYTES = 4 * 1024 * 1024;

function key(): Buffer {
  return createHash("sha256").update(KEY_MATERIAL, "utf8").digest();
}

export function isWbworldBuffer(data: Buffer): boolean {
  return Buffer.isBuffer(data) && data.length >= HEADER_LENGTH + IV_LENGTH + TAG_LENGTH + 1 && MAGIC.equals(data.subarray(0, 5)) && data[5] === VERSION;
}

/** Strict base64 (Buffer.from silently drops garbage otherwise). Returns null for invalid input. */
export function base64ToBuffer(b64: unknown): Buffer | null {
  if (typeof b64 !== "string" || b64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  if (buf.length > WBWORLD_MAX_BYTES) return null;
  return buf;
}

/** Decrypt a .wbworld payload. Throws on tampering or a bad header. */
export function decryptWbworldBuffer(data: Buffer): { studioState?: unknown; [k: string]: unknown } {
  if (!isWbworldBuffer(data)) throw new Error("Not a .wbworld buffer (bad header).");
  const flags = data[6];
  const iv = data.subarray(HEADER_LENGTH, HEADER_LENGTH + IV_LENGTH);
  const body = data.subarray(HEADER_LENGTH + IV_LENGTH);
  const ct = body.subarray(0, body.length - TAG_LENGTH);
  const tag = body.subarray(body.length - TAG_LENGTH);
  const decipher = createDecipheriv("aes-256-gcm", key(), iv, { authTagLength: TAG_LENGTH } as never);
  decipher.setAAD(data.subarray(0, HEADER_LENGTH));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  const json = flags & FLAG_COMPRESSED ? inflateRawSync(plain) : plain;
  return JSON.parse(json.toString("utf8"));
}
