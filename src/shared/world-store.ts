// WeildBuild shared, compact world storage (v1.3.0)
// A game's studioState is highly repetitive JSON: the sample city
// map is 2.26 MB as JSON and ~60 KB gzipped (about 35x smaller).
// Worlds are therefore stored COMPRESSED, not encrypted:
//
//   game_worlds.world = "WBGZ1" | sha256(json) | gzip(utf8 json)
//                        5 bytes   32 bytes     the rest
//
//   - "WBGZ1" identifies the format (the v1.x encrypted blobs start
//     with "WBWD1" and are still read through wbworld.ts).
//   - the sha256 of the uncompressed JSON is checked on every read,
//     so a damaged row is reported, never silently loaded.
//   - no key is involved: anyone with the database can read it, the
//     same as the plain-JSON storage it replaces (user decision
//     v2.0: encryption only on File > Export).
//
// The API shape is unchanged: routes hand studioState to clients as
// plain JSON. Compression is an implementation detail of storage
// and of the Render <-> laptop transport.

import { createHash } from "crypto";
import { gzipSync, gunzipSync } from "zlib";

export const WBGZ_MAGIC = "WBGZ1";
const HEADER = Buffer.byteLength(WBGZ_MAGIC) + 32; // magic + sha256

function bytesOf(buf: unknown): Buffer | null {
  if (Buffer.isBuffer(buf)) return buf;
  if (buf instanceof Uint8Array) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return null;
}

export function isPackedWorld(buf: unknown): boolean {
  const b = bytesOf(buf);
  return !!b && b.length >= HEADER && b.subarray(0, 5).toString("ascii") === WBGZ_MAGIC;
}

/** Pack a studioState. Returns null when it cannot be serialized. */
export function packWorld(studioState: unknown): Uint8Array<ArrayBuffer> | null {
  let json: string;
  try { json = JSON.stringify(studioState); } catch { return null; }
  if (typeof json !== "string" || json.length === 0) return null;
  const raw = Buffer.from(json, "utf8");
  const hash = createHash("sha256").update(raw).digest();
  const packed = Buffer.concat([Buffer.from(WBGZ_MAGIC, "ascii"), hash, gzipSync(raw, { level: 6 })]);
  // A plain copy over a fresh ArrayBuffer, so Prisma's Bytes type accepts it.
  const out = new Uint8Array(new ArrayBuffer(packed.length));
  out.set(packed);
  return out;
}

/** Unpack a stored world and verify its checksum. Null when damaged or not a packed world. */
export function unpackWorld(buf: unknown): { studioState: any; sha256: string } | null {
  const b = bytesOf(buf);
  if (!b || !isPackedWorld(b)) return null;
  try {
    const expected = b.subarray(5, HEADER);
    const raw = gunzipSync(b.subarray(HEADER));
    const actual = createHash("sha256").update(raw).digest();
    if (!actual.equals(expected)) return null;
    const studioState = JSON.parse(raw.toString("utf8"));
    if (!studioState || typeof studioState !== "object" || Array.isArray(studioState)) return null;
    return { studioState, sha256: expected.toString("hex") };
  } catch {
    return null;
  }
}

/** sha256 of the uncompressed JSON inside a packed world, without decompressing it fully. */
export function packedWorldHash(buf: unknown): string | null {
  const b = bytesOf(buf);
  if (!b || !isPackedWorld(b)) return null;
  return b.subarray(5, HEADER).toString("hex");
}
