// WeildBuild Laptop Bridge, transport encoding.
// Job results travel as JSON. Postgres gives us Date, Buffer (bytea) and BigInt values that
// JSON would mangle, so they are wrapped in unambiguous markers before serialising and
// restored afterwards. Plain JSON (strings, numbers, booleans, null, arrays, objects) is
// untouched, so a studioState blob costs nothing extra.

const DATE = { $date: true };
const BYTES = { $bytes: true };

type Bag = Record<string, unknown>;

export function encodeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return { ...DATE, v: Number.isNaN(value.getTime()) ? null : value.toISOString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { ...BYTES, v: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") return { $bigint: true, v: value.toString() };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === "object") {
    const out: Bag = {};
    for (const [k, v] of Object.entries(value as Bag)) out[k] = encodeValue(v);
    return out;
  }
  return value;
}

export function decodeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(decodeValue);
  if (typeof value === "object") {
    const bag = value as Bag;
    if (bag.$date === true) {
      if (typeof bag.v !== "string") return null;
      const d = new Date(bag.v);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    if (bag.$bytes === true) return Buffer.from(String(bag.v ?? ""), "base64");
    if (bag.$bigint === true) return BigInt(String(bag.v ?? "0"));
    const out: Bag = {};
    for (const [k, v] of Object.entries(bag)) out[k] = decodeValue(v);
    return out;
  }
  return value;
}

/** JSON string of an encoded payload. */
export function encodeJson(value: unknown): string {
  return JSON.stringify(encodeValue(value));
}

/** Decode a JSON string (already parsed objects are accepted too). */
export function decodeJson(value: string | unknown): unknown {
  return decodeValue(typeof value === "string" ? JSON.parse(value) : value);
}
