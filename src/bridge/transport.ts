// WeildBuild Bridge, JSON transport helpers (shared)
// Values that cannot travel as plain JSON (Buffers, Dates,
// BigInts) are wrapped in marker objects on the way out and
// rehydrated on the way in. Both directions (Render -> laptop jobs
// and laptop -> Render results) and the on-disk fast-store journal
// use the same encoding, so there is exactly one implementation.
//
// Marker shapes (single-key objects):
//   { __wbBytes: "<base64>" }  a Buffer / Uint8Array
//   { __wbDate:  "<iso>" }     a Date
// BigInts become plain Numbers (Postgres BIGINT counts).

export function toTransportSafe(value: unknown): unknown {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { __wbBytes: Buffer.from(value).toString("base64") };
  }
  if (value instanceof Date) return { __wbDate: value.toISOString() };
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(toTransportSafe);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = toTransportSafe(v);
    }
    return out;
  }
  return value;
}

export function reviveTransport(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveTransport);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.__wbBytes === "string" && Object.keys(rec).length === 1) {
      return Buffer.from(rec.__wbBytes, "base64");
    }
    if (typeof rec.__wbDate === "string" && Object.keys(rec).length === 1) {
      return new Date(rec.__wbDate);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = reviveTransport(v);
    return out;
  }
  return value;
}

/** JSON.stringify with the transport encoding applied. */
export function transportStringify(value: unknown): string {
  return JSON.stringify(value, function (this: any, _k: string, v: unknown) {
    const raw = this[_k];
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
      return { __wbBytes: Buffer.from(raw).toString("base64") };
    }
    if (raw instanceof Date) return { __wbDate: raw.toISOString() };
    if (typeof raw === "bigint") return Number(raw);
    return v;
  });
}

/** JSON.parse with the transport decoding applied. */
export function transportParse(text: string): unknown {
  return reviveTransport(JSON.parse(text));
}
