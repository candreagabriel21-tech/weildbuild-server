// WeildBuild Bridge, FAST STORE (Render side)  -  v1.3.0
// WHY THIS EXISTS
// Every prisma call used to be a round trip Render -> laptop ->
// Render (~150-500 ms each on a home connection) and the auth
// flows made 8-10 of them IN SEQUENCE (two rate-limit reads, two
// rate-limit writes, the user row, the session list, the session
// insert...). Logins took seconds, registrations longer.
//
// WHAT IT DOES (the disk-first design)
// For a small set of "document" tables (users, sessions, rate
// limits, games + worlds, notifications, items, server settings):
//
//   WRITE  1. the row is updated in memory (the "view")
//          2. the write is appended to an on-disk journal and
//              fsync'ed (a process crash on the same instance
//              replays it)
//          3. the caller gets its result IMMEDIATELY
//          4. in the background the journal is flushed to the
//              laptop, one Postgres transaction per batch
//          5. the laptop reads every written row BACK and Render
//              compares it field by field (sha256 for binary)
//          6. only after that verification the entry leaves the
//              journal
//
//   READ   served from the view. A key that is not in the view is
//          fetched from the laptop once and cached.
//
// SAFETY RULES
//   - A query the view cannot answer EXACTLY (a filter it does not
//     reproduce, raw SQL, anything exotic) first flushes the whole
//     journal, then runs on the laptop. The laptop therefore never
//     answers from stale data, and its answer becomes the new
//     truth for the rows it returned.
//   - While the laptop is offline, writes are NOT acknowledged
//     (exactly as before this change). Nothing is ever "saved"
//     only on Render's ephemeral disk while the laptop is away.
//   - If the disk is full, read-only or busy, the fast store
//     switches itself off and every call takes the old, direct
//     path. It re-enables itself when the disk works again.
//   - Set WB_FASTSTORE=0 to disable the whole mechanism.
//
// The journal lives in WB_FASTSTORE_DIR (default: OS temp dir +
// /wb-faststore). Render's disk is ephemeral: a deploy or an
// instance restart wipes it. That is harmless for everything that
// was flushed; it is why the flush starts the instant a write is
// acknowledged and why /health reports a pending journal.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { toTransportSafe, transportStringify, transportParse } from "./transport";

// Configuration
const ENABLED = (process.env.WB_FASTSTORE ?? "1") !== "0";
const JOURNAL_DIR = process.env.WB_FASTSTORE_DIR || path.join(os.tmpdir(), "wb-faststore");
// A single op bigger than this goes the direct way (never journaled).
const MAX_OP_BYTES = parseInt(process.env.WB_FASTSTORE_MAX_OP_BYTES || String(12 * 1024 * 1024), 10);
// One flush batch holds at most this many entries / bytes of ops.
const FLUSH_BATCH_ENTRIES = 64;
const FLUSH_BATCH_BYTES = 512 * 1024;
// Stop journaling NEW writes after this many failed flush batches in
// a row (the laptop is unhealthy); keep retrying the old ones.
const MAX_CONSECUTIVE_FLUSH_FAILURES = 20;
const FLUSH_RETRY_MS = 2_000;
// Rewrite the journal file (pending entries only) past these sizes.
const COMPACT_BYTES = 32 * 1024 * 1024;
const COMPACT_DONE_ENTRIES = 2_000;
// Keep this much disk free, else use the direct path.
const MIN_FREE_BYTES = 64 * 1024 * 1024;
const DISK_RECHECK_MS = 30_000;
// Approximate memory budget of the view, in bytes.
const VIEW_BYTE_BUDGET = parseInt(process.env.WB_FASTSTORE_VIEW_MB || "96", 10) * 1024 * 1024;
// How long a barrier waits for the journal to drain before failing the request.
const BARRIER_TIMEOUT_MS = 30_000;
const WARM_UP_INTERVAL_MS = 10_000;

// Table descriptions (hand-written from prisma/schema.prisma -
// keep in sync when the schema changes). Only operations the view
// can reproduce EXACTLY are served without the laptop.
type FieldKind = "string" | "int" | "float" | "bool" | "datetime" | "json" | "bytes" | "string[]";
interface ModelSpec {
  model: string;          // prisma model name, as in prisma.<model>
  pk: string;             // primary key field
  uniques: string[];      // other unique fields
  indexes: string[];      // plain fields used for equality list queries
  fields: Record<string, FieldKind>;
  defaults: () => Record<string, unknown>;
  maxRows: number;        // view entry cap (LRU eviction above it)
}
const now = () => new Date();
const VISUAL_DEFAULT = { dark_mode: true, ui_scale: 1, animations: true, reduce_motion: false };

const SPECS: ModelSpec[] = [
  {
    model: "user", pk: "username", uniques: ["userKey"], indexes: [],
    fields: {
      username: "string", password: "string", salt: "string", hashVersion: "int", userKey: "string",
      avatar: "json", description: "string", language: "string", profileVisible: "bool",
      webuy: "int", itemsOwned: "string[]", friends: "string[]", friendRequests: "string[]",
      sentRequests: "string[]", blockedUsers: "string[]", adminRole: "string", banned: "json",
      warnings: "int", isGuest: "bool", notifyFriends: "bool", notifyPurchases: "bool",
      notifyGames: "bool", notifyToasts: "bool", notifications: "string[]", visualSettings: "json",
      created: "datetime", lastLogin: "datetime", email: "string", unreadMessages: "int",
      userId: "int", messages: "json", inventory: "json",
    },
    defaults: () => ({
      hashVersion: 1, userKey: null, avatar: {}, description: "", language: "en", profileVisible: true,
      webuy: 0, itemsOwned: [], friends: [], friendRequests: [], sentRequests: [], blockedUsers: [],
      adminRole: "none", banned: { is_banned: false, reason: "" }, warnings: 0, isGuest: false,
      notifyFriends: true, notifyPurchases: true, notifyGames: true, notifyToasts: true,
      notifications: [], visualSettings: VISUAL_DEFAULT, created: now(), lastLogin: now(),
      email: "", unreadMessages: 0, userId: 0, messages: {}, inventory: [],
    }),
    maxRows: 20_000,
  },
  {
    model: "session", pk: "token", uniques: [], indexes: ["username"],
    fields: { token: "string", username: "string", createdAt: "datetime" },
    defaults: () => ({ createdAt: now() }),
    maxRows: 100_000,
  },
  {
    model: "rateLimit", pk: "identifier", uniques: [], indexes: [],
    fields: { identifier: "string", attempts: "int", windowStart: "datetime" },
    defaults: () => ({ attempts: 0, windowStart: now() }),
    maxRows: 50_000,
  },
  {
    model: "serverSetting", pk: "id", uniques: [], indexes: [],
    fields: {
      id: "string", clientLatestVersion: "string", clientMinVersion: "string", downloadWindows: "string",
      downloadMacos: "string", downloadLinux: "string", downloadAndroid: "string", downloadWeb: "string",
      maintenanceMode: "bool", updatedAt: "datetime", updatedBy: "string",
    },
    defaults: () => ({
      clientLatestVersion: "", clientMinVersion: "", downloadWindows: "", downloadMacos: "", downloadLinux: "",
      downloadAndroid: "", downloadWeb: "", maintenanceMode: false, updatedAt: now(), updatedBy: "",
    }),
    maxRows: 4,
  },
  {
    model: "game", pk: "id", uniques: [], indexes: ["creator"],
    fields: {
      id: "string", name: "string", description: "string", creator: "string", plays: "int",
      created: "datetime", lastUpdate: "datetime", extraData: "json",
    },
    defaults: () => ({ name: "", description: "", creator: "", plays: 0, created: now(), lastUpdate: now(), extraData: {} }),
    maxRows: 3_000,
  },
  {
    model: "gameWorld", pk: "gameId", uniques: [], indexes: [],
    fields: { gameId: "string", world: "bytes", bytesLen: "int", updatedAt: "datetime" },
    defaults: () => ({ bytesLen: 0, updatedAt: now() }),
    maxRows: 3_000,
  },
  {
    model: "notification", pk: "id", uniques: [], indexes: ["username"],
    fields: {
      id: "string", username: "string", type: "string", title: "string", category: "string",
      gameId: "string", instanceId: "string", message: "string", fromUser: "string", read: "bool",
      timestamp: "datetime",
    },
    defaults: () => ({
      type: "", title: "", category: "", gameId: "", instanceId: "", message: "", fromUser: "",
      read: false, timestamp: now(),
    }),
    maxRows: 100_000,
  },
  {
    model: "item", pk: "id", uniques: [], indexes: ["itemType"],
    fields: {
      id: "string", displayName: "string", itemType: "string", price: "int", description: "string",
      creator: "string", color: "string", dateCreated: "datetime", data: "string",
    },
    defaults: () => ({
      displayName: "", itemType: "", price: 0, description: "", creator: "WeildBuild", color: "#888",
      dateCreated: now(), data: null,
    }),
    maxRows: 500,
  },
];
const SPEC_BY_MODEL = new Map(SPECS.map((s) => [s.model, s]));
const WARM_ORDER = ["serverSetting", "item", "game", "gameWorld", "user", "session", "notification", "rateLimit"];

const READ_OPS = new Set(["findUnique", "findFirst", "findMany", "count"]);
const KNOWN_OPS = new Set([...READ_OPS, "create", "upsert", "update", "updateMany", "delete", "deleteMany"]);
// Prisma atomic operators the view can apply to scalar / list fields.
// Json fields never take these (an object on a Json field is a value).
const SCALAR_ATOMICS = new Set(["increment", "decrement", "multiply", "divide", "set", "push"]);

// Types
export interface FsOp { model: string; op: string; args: any }
interface Entry {
  id: number;
  seq: number;
  ops: FsOp[];
  bytes: number;
  createdAt: number;
  state: "pending" | "inflight" | "done" | "failed";
  attempts: number;
  error?: string;
}
type ViewCell =
  | { kind: "row"; row: Record<string, any>; ver: number; bytes: number }
  | { kind: "absent"; ver: number }
  | { kind: "unknown"; ver: number };
interface ModelState {
  spec: ModelSpec;
  cells: Map<string, ViewCell>;                 // by primary key
  uniq: Map<string, Map<unknown, string | null>>; // unique field -> value -> pk (null = known absent)
  pendingKeys: Set<string>;                     // keys with unflushed writes
  complete: boolean;                            // every laptop row is in `cells`
  bytes: number;
  lock: Promise<unknown>;                       // serialises writes + forwards on this model
  lru: string[];
}
export interface FastStoreStatus {
  enabled: boolean;
  diskOk: boolean;
  degraded: boolean;
  dir: string;
  pending: number;
  pendingBytes: number;
  oldestPendingMs: number;
  failed: number;
  flushed: number;
  flushFailures: number;
  verifyFailures: number;
  directFallbacks: number;
  journalCompactions: number;
  recoveredOnBoot: number;
  warmed: string[];
}
export interface FastStoreDeps {
  /** Queue one job for the laptop (fast-fails while it is offline). */
  enqueue: (job: { type: "db" | "db.tx"; model?: string; op?: string; args?: unknown; ops?: FsOp[]; verify?: Array<{ model: string; pk: string; key: string }> }) => Promise<unknown>;
  isConnected: () => boolean;
  /** Capabilities the laptop advertised on its last poll ("tx", "gzip", ...). */
  caps: () => Set<string>;
}

// State
let deps: FastStoreDeps | null = null;
const models = new Map<string, ModelState>();
for (const spec of SPECS) {
  models.set(spec.model, {
    spec, cells: new Map(), uniq: new Map(spec.uniques.map((u) => [u, new Map()])),
    pendingKeys: new Set(), complete: false, bytes: 0, lock: Promise.resolve(), lru: [],
  });
}
const stats = {
  flushed: 0, flushFailures: 0, verifyFailures: 0, directFallbacks: 0,
  journalCompactions: 0, recoveredOnBoot: 0, consecutiveFlushFailures: 0,
};
let diskOk = true;
let diskCheckedAt = 0;
let degraded = false;
let journalFd: number | null = null;
let journalBytes = 0;
let journalDoneEntries = 0;
let journalPath = "";
let nextId = 1;
let nextSeq = 1;
const entries: Entry[] = [];          // pending + inflight + failed, in seq order
let flushRunning = false;
let flushWanted = false;
const warmed = new Set<string>();
let warmUpRunning = false;
let writeLock: Promise<unknown> = Promise.resolve();   // global order of journaled writes
const txStorage = new AsyncLocalStorage<{ ops: FsOp[] }>();

const log = (...a: unknown[]) => console.log("[fast-store]", ...a);
const warn = (...a: unknown[]) => console.warn("[fast-store]", ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Journal file I/O. Everything is synchronous on purpose: the
// append + fsync completes before the caller is acknowledged, and
// sync calls can never interleave inside one event loop turn.
function diskSpaceOk(): boolean {
  try {
    const st = fs.statfsSync(JOURNAL_DIR);
    return st.bavail * st.bsize > MIN_FREE_BYTES;
  } catch {
    return false;
  }
}

function checkDisk(force = false): boolean {
  const t = Date.now();
  if (!force && diskOk && t - diskCheckedAt < DISK_RECHECK_MS) return true;
  diskCheckedAt = t;
  try {
    fs.mkdirSync(JOURNAL_DIR, { recursive: true });
    const probe = path.join(JOURNAL_DIR, ".probe");
    fs.writeFileSync(probe, String(t));
    fs.unlinkSync(probe);
    diskOk = diskSpaceOk();
  } catch (e: any) {
    diskOk = false;
    warn(`disk unavailable (${e?.code || e?.message || e}) - using the direct path until it works again`);
  }
  return diskOk;
}

function markDiskBroken(e: any): void {
  diskOk = false;
  diskCheckedAt = Date.now();
  warn(`journal write failed (${e?.code || e?.message || e}) - using the direct path until the disk works again`);
}

function opBytes(ops: FsOp[]): number {
  let n = 0;
  for (const op of ops) n += transportStringify(op).length + 1;
  return n;
}

function appendJournal(obj: unknown): number {
  if (journalFd === null) throw new Error("journal is closed");
  const line = transportStringify(obj) + "\n";
  fs.writeSync(journalFd, line);
  fs.fsyncSync(journalFd);
  journalBytes += line.length;
  return line.length;
}

function openJournal(): void {
  fs.mkdirSync(JOURNAL_DIR, { recursive: true });
  journalPath = path.join(JOURNAL_DIR, "journal.jsonl");
  if (fs.existsSync(journalPath)) {
    // Recovery: the last record per id wins.
    const text = fs.readFileSync(journalPath, "utf8");
    const byId = new Map<number, { ops?: FsOp[]; at?: number; ack?: boolean; fail?: string }>();
    let torn = 0;
    for (const line of text.split("\n")) {
      if (!line) continue;
      let rec: any;
      try { rec = JSON.parse(line); } catch { torn++; continue; }
      if (typeof rec.id !== "number") { torn++; continue; }
      if (rec.id >= nextId) nextId = rec.id + 1;
      if (rec.t === "op") {
        if (typeof rec.seq === "number" && rec.seq >= nextSeq) nextSeq = rec.seq + 1;
        byId.set(rec.id, { ops: transportParse(JSON.stringify(rec.ops)) as FsOp[], at: rec.at });
      } else if (rec.t === "ack") {
        const prev = byId.get(rec.id);
        if (prev) prev.ack = true;
      } else if (rec.t === "fail") {
        const prev = byId.get(rec.id);
        if (prev) prev.fail = String(rec.error || "failed");
      }
    }
    if (torn > 0) warn(`journal had ${torn} unreadable line(s) (torn write) - ignored`);
    for (const [id, rec] of byId) {
      if (!rec.ops || rec.ack) continue;
      const e: Entry = { id, seq: nextSeq++, ops: rec.ops, bytes: 0, createdAt: rec.at || Date.now(), state: "pending", attempts: 0, error: rec.fail };
      if (rec.fail) e.state = "failed";
      else if (e.ops.some((op) => !isIdempotentOp(op))) {
        // It may or may not have committed before the process died.
        e.state = "failed";
        e.error = "was in flight during a restart and is not idempotent";
      }
      e.bytes = opBytes(e.ops);
      entries.push(e);
    }
    stats.recoveredOnBoot = entries.length;
    if (entries.length > 0) log(`recovered ${entries.length} unflushed journal entry(ies) from disk`);
  }
  journalFd = fs.openSync(journalPath, "a");
  journalBytes = fs.statSync(journalPath).size;
  compactJournal();
}

/** Rewrite the journal with only the entries that are still needed. */
function compactJournal(): void {
  const tmp = journalPath + ".tmp";
  const fd = fs.openSync(tmp, "w");
  let bytes = 0;
  for (const e of entries) {
    bytes += writeLine(fd, { t: "op", id: e.id, seq: e.seq, at: e.createdAt, ops: e.ops });
    if (e.state === "failed") bytes += writeLine(fd, { t: "fail", id: e.id, error: e.error || "failed" });
  }
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  if (journalFd !== null) fs.closeSync(journalFd);
  fs.renameSync(tmp, journalPath);
  journalFd = fs.openSync(journalPath, "a");
  journalBytes = bytes;
  journalDoneEntries = 0;
  stats.journalCompactions++;
}
function writeLine(fd: number, obj: unknown): number {
  const line = transportStringify(obj) + "\n";
  fs.writeSync(fd, line);
  return line.length;
}
function maybeCompact(): void {
  if (journalBytes > COMPACT_BYTES || journalDoneEntries >= COMPACT_DONE_ENTRIES) compactJournal();
}

// Value normalisation (what Prisma would hand back)
function isValidValue(kind: FieldKind, v: unknown): boolean {
  switch (kind) {
    case "string": return typeof v === "string";
    case "int": return typeof v === "number" && Number.isInteger(v);
    case "float": return typeof v === "number" && Number.isFinite(v);
    case "bool": return typeof v === "boolean";
    case "datetime": return v instanceof Date || typeof v === "string" || typeof v === "number";
    case "bytes": return Buffer.isBuffer(v) || v instanceof Uint8Array || typeof v === "string";
    case "string[]": return Array.isArray(v) && v.every((x) => typeof x === "string");
    case "json": return v !== undefined;
    default: return false;
  }
}

function normalizeValue(kind: FieldKind, v: unknown): unknown {
  switch (kind) {
    case "datetime": {
      if (v instanceof Date) return v;
      const d = new Date(v as any);
      return isNaN(d.getTime()) ? v : d;
    }
    case "bytes":
      if (Buffer.isBuffer(v)) return Buffer.from(v);
      if (v instanceof Uint8Array) return Buffer.from(v);
      return Buffer.from(v as string, "base64");
    case "json": return JSON.parse(JSON.stringify(v));
    case "string[]": return (v as string[]).slice();
    default: return v;
  }
}

function normalizeRow(spec: ModelSpec, row: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [f, kind] of Object.entries(spec.fields)) {
    if (row[f] !== undefined && row[f] !== null) out[f] = normalizeValue(kind, row[f]);
    else if (row[f] === null) out[f] = null;
  }
  return out;
}

function rowIsComplete(spec: ModelSpec, row: Record<string, any>): boolean {
  for (const f of Object.keys(spec.fields)) if (!(f in row)) return false;
  return true;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    if (a.length !== bb.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], bb[i])) return false;
    return true;
  }
  const ka = Object.keys(a as object).filter((k) => (a as any)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as any)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!kb.includes(k) || !jsonEqual((a as any)[k], (b as any)[k])) return false;
  return true;
}

// Keys and view cells
/** A `where` that names exactly one unique field with a scalar value. */
function keyOfWhere(spec: ModelSpec, where: any): { field: string; value: string | number } | null {
  if (!where || typeof where !== "object") return null;
  const keys = Object.keys(where);
  if (keys.length !== 1) return null;
  const f = keys[0];
  if (f !== spec.pk && !spec.uniques.includes(f)) return null;
  const v = where[f];
  if (typeof v !== "string" && typeof v !== "number") return null;
  return { field: f, value: v };
}

/** Every primary key a keyed write touches, or null when it is not a keyed write. */
function keysOfOp(spec: ModelSpec, m: ModelState, op: FsOp): string[] | null {
  const a = op.args || {};
  if (op.op === "create") {
    const v = a.data?.[spec.pk];
    return v == null ? null : [String(v)];
  }
  const w = a.where;
  if (op.op === "deleteMany" && w && Object.keys(w).length === 1 && w[spec.pk] && typeof w[spec.pk] === "object" && Array.isArray(w[spec.pk].in)) {
    return w[spec.pk].in.map((x: unknown) => String(x));
  }
  const kw = keyOfWhere(spec, w);
  if (!kw) return null;
  if (kw.field === spec.pk) return [String(kw.value)];
  const pk = resolveKey(m, kw.field, kw.value);
  return typeof pk === "string" ? [pk] : null;
}

/** string = pk, null = known absent, undefined = not known. */
function resolveKey(m: ModelState, field: string, value: unknown): string | null | undefined {
  if (field === m.spec.pk) return String(value);
  if (m.uniq.get(field)?.has(value)) return m.uniq.get(field)!.get(value)!;
  return m.complete ? null : undefined;
}

function setCell(m: ModelState, key: string, cell: ViewCell): void {
  const prev = m.cells.get(key);
  if (prev?.kind === "row") {
    m.bytes -= prev.bytes;
    for (const u of m.spec.uniques) if (prev.row[u] !== undefined && prev.row[u] !== null) m.uniq.get(u)?.delete(prev.row[u]);
  } else if (!prev) {
    m.lru.push(key);
  }
  cell.ver = (prev ? prev.ver : 0) + 1;
  // A view that does not know a key cannot claim to hold every row: a list
  // served from it would silently skip that row.
  if (cell.kind === "unknown") m.complete = false;
  if (cell.kind === "row") {
    cell.bytes = approxBytes(cell.row);
    m.bytes += cell.bytes;
    for (const u of m.spec.uniques) {
      if (cell.row[u] !== undefined && cell.row[u] !== null) m.uniq.get(u)?.set(cell.row[u], key);
    }
  }
  m.cells.set(key, cell);
}

/** Rough in-memory size of a row (Buffers by length, text by char count). */
function approxBytes(row: Record<string, any>): number {
  let n = 64;
  for (const v of Object.values(row)) {
    if (Buffer.isBuffer(v)) n += v.length;
    else if (typeof v === "string") n += v.length;
    else if (v && typeof v === "object") { try { n += JSON.stringify(v)?.length || 0; } catch { n += 64; } }
    else n += 8;
  }
  return n;
}

function dropCell(m: ModelState, key: string): void {
  const cell = m.cells.get(key);
  if (!cell) return;
  if (cell.kind === "row") {
    m.bytes -= cell.bytes;
    for (const u of m.spec.uniques) if (cell.row[u] !== undefined && cell.row[u] !== null) m.uniq.get(u)?.delete(cell.row[u]);
  }
  m.cells.delete(key);
  m.complete = false; // a complete view must hold every row
}

function evictIfNeeded(): void {
  for (const m of models.values()) {
    while (m.cells.size > m.spec.maxRows && m.lru.length > 0) {
      const key = m.lru.shift()!;
      if (m.pendingKeys.has(key)) { m.lru.push(key); if (m.lru.length && m.lru.every((k) => m.pendingKeys.has(k))) break; continue; }
      dropCell(m, key);
    }
  }
  let total = 0;
  for (const m of models.values()) total += m.bytes;
  if (total <= VIEW_BYTE_BUDGET) return;
  // Worlds and game rows are the heavy ones: evict those first.
  for (const name of ["gameWorld", "game", "notification", "session"]) {
    const m = models.get(name)!;
    while (total > VIEW_BYTE_BUDGET && m.lru.length > 0) {
      const key = m.lru.shift()!;
      if (m.pendingKeys.has(key)) continue;
      const before = m.bytes;
      dropCell(m, key);
      total -= before - m.bytes;
    }
  }
}

function viewRow(m: ModelState, key: string): Record<string, any> | null | undefined {
  const cell = m.cells.get(key);
  if (!cell || cell.kind === "unknown") return undefined;
  if (cell.kind === "absent") return null;
  return normalizeRow(m.spec, cell.row);
}

function allViewRows(m: ModelState): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const cell of m.cells.values()) if (cell.kind === "row") out.push(normalizeRow(m.spec, cell.row));
  return out;
}

// Applying a keyed write to the view
export function prismaError(code: string, message: string): Error & { code: string } {
  const e: any = new Error(message);
  e.code = code;
  return e;
}
const P2025 = () => prismaError("P2025", "An operation failed because it depends on one or more records that were required but not found.");

function atomicOp(kind: FieldKind, v: unknown): string | null {
  if (kind === "json" || kind === "bytes" || v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const keys = Object.keys(v as object);
  if (keys.length === 0 || !keys.every((k) => SCALAR_ATOMICS.has(k))) return null;
  return keys[0];
}

function isIdempotentOp(op: FsOp): boolean {
  const spec = SPEC_BY_MODEL.get(op.model);
  if (!spec) return true;
  const a = op.args || {};
  const check = (data: any): boolean => {
    if (!data || typeof data !== "object") return true;
    for (const [f, v] of Object.entries(data)) {
      const kind = spec.fields[f];
      if (!kind) continue;
      const atom = atomicOp(kind, v);
      if (atom && atom !== "set") return false;
    }
    return true;
  };
  if (op.op === "create") return check(a.data);
  if (op.op === "upsert") return check(a.create) && check(a.update);
  return check(a.data);
}

/** Apply `data` to `row`. Returns false when the view cannot represent it. */
function applyData(spec: ModelSpec, row: Record<string, any>, data: any): boolean {
  for (const [f, v] of Object.entries(data || {})) {
    if (v === undefined) continue;
    const kind = spec.fields[f];
    if (!kind) return false;
    const atom = atomicOp(kind, v);
    if (!atom) {
      if (!isValidValue(kind, v) && v !== null) return false;
      row[f] = v === null ? null : normalizeValue(kind, v);
      continue;
    }
    const arg = (v as any)[atom];
    if (atom === "set") {
      if (arg !== null && !isValidValue(kind, arg)) return false;
      row[f] = arg === null ? null : normalizeValue(kind, arg);
    } else if (atom === "push" && kind === "string[]") {
      const items: unknown[] = arg && typeof arg === "object" && Array.isArray((arg as any).each) ? (arg as any).each : [arg];
      if (!items.every((x) => typeof x === "string")) return false;
      row[f] = [...((row[f] as string[] | null) || []), ...(items as string[])];
    } else if (atom === "increment" || atom === "decrement" || atom === "multiply" || atom === "divide") {
      const cur = Number(row[f] ?? 0);
      const n = Number(arg);
      if (!Number.isFinite(cur) || !Number.isFinite(n)) return false;
      let out = atom === "increment" ? cur + n : atom === "decrement" ? cur - n : atom === "multiply" ? cur * n : cur / n;
      if (kind === "int") out = Math.trunc(out);
      row[f] = out;
    } else {
      return false;
    }
  }
  return true;
}

const CANNOT = Symbol("cannot");
/** A write that has nothing to do (an updateMany on a row that does not exist). Not journaled. */
const NOOP: unique symbol = Symbol("noop");
function applyWrite(m: ModelState, op: FsOp): unknown | typeof CANNOT | typeof NOOP {
  const spec = m.spec;
  const a = op.args || {};
  switch (op.op) {
    case "create": {
      const key = a.data?.[spec.pk];
      if (key == null) return CANNOT;
      const k = String(key);
      if (m.cells.get(k)?.kind === "row") throw prismaError("P2002", `Unique constraint failed on the fields: (\`${spec.pk}\`)`);
      const row: Record<string, any> = { ...spec.defaults(), ...normalizeRow(spec, a.data) };
      if (!applyData(spec, row, a.data)) return CANNOT;
      const final = normalizeRow(spec, row);
      setCell(m, k, { kind: "row", row: final, ver: 0, bytes: 0 });
      return normalizeRow(spec, final);
    }
    case "upsert": {
      const kw = keyOfWhere(spec, a.where);
      if (!kw) return CANNOT;
      // Only upserts keyed by the primary key are reproduced; on a
      // unique field we could not tell "create" from "update" apart.
      if (kw.field !== spec.pk) return CANNOT;
      const key = String(kw.value);
      const cell = m.cells.get(key);
      if (!cell || cell.kind === "unknown") { if (!m.complete || cell?.kind === "unknown") return CANNOT; }
      const exists = cell?.kind === "row";
      const row: Record<string, any> = exists ? { ...cell.row } : { ...spec.defaults(), [spec.pk]: key };
      if (kw.field !== spec.pk && !exists) row[kw.field] = normalizeValue(spec.fields[kw.field], kw.value);
      if (!applyData(spec, row, exists ? a.update : a.create)) return CANNOT;
      const final = normalizeRow(spec, row);
      setCell(m, key, { kind: "row", row: final, ver: 0, bytes: 0 });
      return normalizeRow(spec, final);
    }
    case "update":
    case "updateMany": {
      const kw = keyOfWhere(spec, a.where);
      if (!kw) return CANNOT;
      const k = resolveKey(m, kw.field, kw.value);
      if (typeof k !== "string") {
        if (k === null && op.op === "updateMany") return { count: 0 };
        if (k === null && op.op === "update") throw P2025();
        return CANNOT;
      }
      const cell = m.cells.get(k);
      if (!cell || cell.kind === "unknown") return CANNOT;
      if (cell.kind === "absent") { if (op.op === "update") throw P2025(); return NOOP; }
      const row = { ...cell.row };
      if (!applyData(spec, row, a.data)) return CANNOT;
      const final = normalizeRow(spec, row);
      setCell(m, k, { kind: "row", row: final, ver: 0, bytes: 0 });
      return op.op === "update" ? normalizeRow(spec, final) : { count: 1 };
    }
    case "delete": {
      const kw = keyOfWhere(spec, a.where);
      if (!kw) return CANNOT;
      const k = resolveKey(m, kw.field, kw.value);
      if (typeof k !== "string") { if (k === null && op.op === "delete") throw P2025(); return CANNOT; }
      const cell = m.cells.get(k);
      if (!cell || cell.kind === "unknown") return CANNOT;
      if (cell.kind === "absent") throw P2025();
      const removed = normalizeRow(spec, cell.row);
      setCell(m, k, { kind: "absent", ver: 0 });
      return removed;
    }
    case "deleteMany": {
      const keys = keysOfOp(spec, m, op);
      if (!keys) return CANNOT;
      let count = 0;
      const gone: string[] = [];
      for (const k of keys) {
        const cell = m.cells.get(k);
        if (!cell || cell.kind === "unknown") return CANNOT;
        if (cell.kind === "row") { gone.push(k); count++; }
      }
      for (const k of gone) setCell(m, k, { kind: "absent", ver: 0 });
      return { count };
    }
    default:
      return CANNOT;
  }
}

// Reads from the view
type Order = { field: string; dir: "asc" | "desc" }[];
function parseOrderBy(ob: unknown): Order | null {
  const one = (o: any): Order | null => {
    if (typeof o === "string") return [{ field: o, dir: "asc" }];
    if (!o || typeof o !== "object") return null;
    const out: Order = [];
    for (const [f, d] of Object.entries(o)) {
      if (d !== "asc" && d !== "desc") return null;
      out.push({ field: f, dir: d });
    }
    return out;
  };
  if (Array.isArray(ob)) {
    const out: Order = [];
    for (const o of ob) { const r = one(o); if (!r) return null; out.push(...r); }
    return out;
  }
  return one(ob);
}
function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return (a ? 1 : 0) - (b ? 1 : 0);
  const sa = String(a ?? ""), sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
function sortRows(rows: Record<string, any>[], order: Order | null): Record<string, any>[] {
  if (!order || order.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const { field, dir } of order) {
      const c = cmp(a[field], b[field]);
      if (c !== 0) return dir === "asc" ? c : -c;
    }
    return 0;
  });
}
function project(row: Record<string, any>, select: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [f, on] of Object.entries(select || {})) {
    if (on === true) out[f] = row[f];
  }
  return out;
}

/**
 * A small, exact subset of Prisma's `where`: equality, `in`,
 * `contains` / `startsWith` / `endsWith` with an optional
 * case-insensitive mode, and AND / OR / NOT. Returns undefined
 * for anything else so the caller falls back to the laptop.
 */
function matchesWhere(spec: ModelSpec, row: Record<string, any>, where: any): boolean | undefined {
  if (!where || typeof where !== "object") return true;
  for (const [f, cond] of Object.entries(where)) {
    if (f === "AND" || f === "OR" || f === "NOT") {
      const list = Array.isArray(cond) ? cond : [cond];
      if (f === "NOT") {
        for (const c of list) { const r = matchesWhere(spec, row, c); if (r === undefined) return undefined; if (r) return false; }
        continue;
      }
      let verdict = f === "AND";
      for (const c of list) {
        const r = matchesWhere(spec, row, c);
        if (r === undefined) return undefined;
        if (f === "AND") { if (!r) { verdict = false; break; } }
        else if (r) { verdict = true; break; }
      }
      if (!verdict) return false;
      continue;
    }
    const kind = spec.fields[f];
    if (!kind) return undefined;
    const val = row[f];
    if (cond === null) { if (val !== null) return false; continue; }
    if (cond instanceof Date || typeof cond !== "object") {
      if (kind === "datetime") { if (!(val instanceof Date) || val.getTime() !== new Date(cond as any).getTime()) return false; continue; }
      if (!jsonEqual(val, cond)) return false;
      continue;
    }
    const ops = Object.keys(cond as object).filter((o) => o !== "mode");
    const mode = (cond as any).mode;
    if (mode !== undefined && mode !== "default" && mode !== "insensitive") return undefined;
    if (ops.length === 0) return undefined;
    for (const o of ops) {
      const arg = (cond as any)[o];
      const fold = (s: unknown) => (mode === "insensitive" ? String(s).toLowerCase() : s);
      if (o === "equals" || o === "in") {
        const candidates = o === "in" ? arg : [arg];
        if (!Array.isArray(candidates)) return undefined;
        if (kind === "datetime") { if (!candidates.some((c: any) => val instanceof Date && val.getTime() === new Date(c).getTime())) return false; }
        else if (kind === "string") { if (!candidates.some((c: unknown) => fold(c) === fold(val))) return false; }
        else if (!candidates.some((c: unknown) => jsonEqual(val, c))) return false;
        continue;
      }
      if (o === "contains" || o === "startsWith" || o === "endsWith") {
        if (kind !== "string" || typeof arg !== "string" || typeof val !== "string") return undefined;
        const hay = String(fold(val)), needle = String(fold(arg));
        const ok = o === "contains" ? hay.includes(needle) : o === "startsWith" ? hay.startsWith(needle) : hay.endsWith(needle);
        if (!ok) return false;
        continue;
      }
      return undefined;
    }
  }
  return true;
}

function probeRow(spec: ModelSpec): Record<string, any> {
  const probe: Record<string, any> = {};
  for (const [f, kind] of Object.entries(spec.fields)) {
    probe[f] = kind === "datetime" ? new Date(0) : kind === "bool" ? false : kind === "int" || kind === "float" ? 0
      : kind === "string[]" ? [] : kind === "bytes" ? Buffer.alloc(0) : kind === "json" ? {} : "";
  }
  return probe;
}

/** Decide how a read is answered. "forward" = must run on the laptop; null = keyed miss. */
function planRead(m: ModelState, op: FsOp): { rows: () => Record<string, any>[] } | "forward" | null {
  const spec = m.spec;
  const a = op.args || {};
  const where = a.where;
  const hasWhere = !!where && typeof where === "object" && Object.keys(where).length > 0;
  if (a.include || a.distinct || a.cursor || a.relationLoadStrategy) return "forward";
  if (a.orderBy && parseOrderBy(a.orderBy) === null) return "forward";

  if (!hasWhere) {
    if (op.op === "findUnique") return "forward";
    return m.complete ? { rows: () => allViewRows(m) } : "forward";
  }
  const kw = keyOfWhere(spec, where);
  if (kw) {
    const k = resolveKey(m, kw.field, kw.value);
    if (k === undefined) return null;
    if (k === null) return { rows: () => [] };
    const cell = m.cells.get(k);
    if (!cell && m.complete) return { rows: () => [] };   // every row is loaded, so a miss means "not there"
    if (!cell || cell.kind === "unknown") return null;
    return { rows: () => { const r = viewRow(m, k); return r ? [r] : []; } };
  }
  if (!m.complete) return "forward";
  if (matchesWhere(spec, probeRow(spec), where) === undefined) return "forward";
  return { rows: () => allViewRows(m).filter((r) => matchesWhere(spec, r, where) === true) };
}

function finishRead(op: FsOp, rows: Record<string, any>[]): unknown {
  const a = op.args || {};
  let out = sortRows(rows, parseOrderBy(a.orderBy));
  if (typeof a.skip === "number" && a.skip > 0) out = out.slice(a.skip);
  if (typeof a.take === "number" && a.take !== 0) out = a.take > 0 ? out.slice(0, a.take) : out.slice(a.take);
  if (a.select) out = out.map((r) => project(r, a.select));
  if (op.op === "findUnique" || op.op === "findFirst") return out[0] ?? null;
  if (op.op === "count") return out.length;
  return out;
}

// Direct path (the pre-fast-store behaviour)
function direct(model: string, op: string, args: unknown): Promise<unknown> {
  return deps!.enqueue({ type: "db", model, op, args: toTransportSafe(args) });
}

function invalidateModel(m: ModelState): void {
  // The journal's rows (acknowledged writes the laptop has not received
  // yet) are the newest truth for their keys. They survive the
  // invalidation: reads no longer wait for the flush (readBarrier), so a
  // view rebuilt from the laptop while writes are pending must still carry
  // them - or a user who just signed up would vanish from every read until
  // the flush landed.
  for (const key of [...m.cells.keys()]) if (!m.pendingKeys.has(key)) dropCell(m, key);
  m.lru = m.lru.filter((k) => m.cells.has(k));
  m.complete = false;
  // Let the next warm-up cycle load the whole table again. Without this a
  // model invalidated once (for example by markNotificationsRead, a write
  // the view cannot reproduce) stayed incomplete for the life of the
  // process, and every later read of it waited for the laptop and for the
  // journal to drain first.
  warmed.delete(m.spec.model);
}

/** Cache complete rows returned by the laptop; rows a journaled write touched meanwhile keep the journaled value. */
function cacheRows(m: ModelState, rows: unknown[], since: Map<string, number>): void {
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const pk = (r as any)[m.spec.pk];
    if (pk === undefined || pk === null) continue;
    const key = String(pk);
    if (!rowIsComplete(m.spec, r as any)) continue;
    const cell = m.cells.get(key);
    if (cell && cell.ver > (since.get(key) ?? 0)) continue;
    if (m.pendingKeys.has(key)) continue;
    setCell(m, key, { kind: "row", row: r as any, ver: 0, bytes: 0 });
  }
}
function snapshotVers(m: ModelState): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, c] of m.cells) out.set(k, c.ver);
  return out;
}

function withModelLock<T>(m: ModelState, fn: () => Promise<T>): Promise<T> {
  const run = m.lock.then(fn, fn);
  m.lock = run.catch(() => undefined);
  return run;
}
function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeLock.then(fn, fn);
  writeLock = run.catch(() => undefined);
  return run;
}

// Barrier + forward
function hasPending(): boolean {
  return entries.some((e) => e.state === "pending" || e.state === "inflight");
}

/** Wait until every acknowledged write is on the laptop. Fails loudly rather than answering from stale data. */
export function flushAll(timeoutMs: number): Promise<void> {
  if (!hasPending()) return Promise.resolve();
  // v1.2.5: nothing can flush while the laptop is away. The barrier used to
  // sit out its whole 30 s timeout anyway, so after the laptop went down
  // every write on a table with unflushed entries held the page for 30 s
  // ("stuck on loading"). Fail at once with the reason instead; the entries
  // stay in the journal and flush when the laptop polls again.
  if (!deps!.isConnected()) {
    const waiting = entries.filter((e) => e.state !== "failed").length;
    return Promise.reject(new Error(`fast store: ${waiting} write(s) are still waiting for a laptop that is not connected`));
  }
  scheduleFlush();
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (!hasPending()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error(`fast store: ${entries.filter((e) => e.state !== "failed").length} write(s) still waiting for the laptop after ${timeoutMs} ms`));
      scheduleFlush();
      setTimeout(tick, 100);
    };
    tick();
  });
}
const barrier = () => flushAll(BARRIER_TIMEOUT_MS);

/** Do pending journal entries touch `keys` of `model` (any key when keys is null)? */
function pendingTouches(model: string, keys: string[] | null): boolean {
  return entries.some((e) => e.state !== "failed" && e.ops.some((o) => {
    if (o.model !== model) return false;
    if (keys === null) return true;
    const ks = keysOfOp(SPEC_BY_MODEL.get(o.model)!, models.get(o.model)!, o);
    return ks === null || ks.some((k) => keys.includes(k));
  }));
}

/** Wait for pending writes that could affect `keys` of `model` (all of them when keys is null). */
async function barrierFor(model: string, keys: string[] | null): Promise<void> {
  // While the laptop is away nothing can flush: skip the wait, the direct
  // path below answers "bridge offline" at once.
  if (!deps!.isConnected()) return;
  if (pendingTouches(model, keys)) await barrier();
}

/** How long a READ waits for pending writes before asking the laptop anyway. */
const READ_GRACE_MS = parseInt(process.env.BRIDGE_READ_GRACE_MS || "1500", 10);

/** A read never sits on the 30 s barrier. It gives an in-flight flush a short
 *  moment (a healthy laptop adds no latency: the wait ends as soon as the
 *  journal drains), then asks the laptop regardless; the journal's view is
 *  laid over the answer (overlayJournal), so the result is current even when
 *  the laptop has not received every acknowledged write yet. The old barrier
 *  made every list on a cold server wait 30 s and fail while the laptop was
 *  slow - the lobby showed no games at all. */
async function readBarrier(model: string, keys: string[] | null): Promise<void> {
  const started = Date.now();
  while (pendingTouches(model, keys)) {
    scheduleFlush();
    if (Date.now() - started >= READ_GRACE_MS) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

/** A list answer from the laptop with the journal's view on top: a pending
 *  row replaces the laptop's stale copy, a journaled create the laptop has
 *  not received yet is added, a journaled delete is removed. The query's
 *  `where` applies to the journal's rows exactly as it applied on the laptop
 *  (a pending row that does not match is not added, and a pending change
 *  that makes a laptop row stop matching removes it); sorting and the
 *  skip/take window are re-applied to the merged list. */
function overlayJournal(m: ModelState, op: FsOp, rows: Record<string, any>[]): unknown[] {
  const spec = m.spec;
  const a = op.args || {};
  const where = a.where;
  // With relations included the laptop's answer is the only truth.
  if (a.include) return rows;
  // A selected read gets journal rows in the same (projected) shape.
  const shaped = (v: Record<string, any>): Record<string, any> => (a.select ? project(v, a.select) : v);
  const out: Record<string, any>[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const pk = r[spec.pk];
    if (pk === undefined || pk === null) { out.push(r); continue; }
    const key = String(pk);
    seen.add(key);
    if (m.pendingKeys.has(key)) {
      const v = viewRow(m, key);
      if (v === null) continue;                                  // deleted in the journal
      if (v) { if (matchesWhere(spec, v, where) !== false) out.push(shaped(v)); continue; }
    }
    out.push(r);
  }
  for (const key of m.pendingKeys) {
    if (seen.has(key)) continue;
    const v = viewRow(m, key);
    if (v && matchesWhere(spec, v, where) === true) out.push(shaped(v));
  }
  // The laptop sorted and limited its own answer; the merged list gets the
  // same treatment (only when this read is sorted or limited at all).
  const order = a.orderBy ? parseOrderBy(a.orderBy) : null;
  if (!order && !a.skip && !a.take) return out;
  return finishRead({ ...op, args: { ...a, select: undefined } }, out) as unknown[];
}

async function forward(m: ModelState, op: FsOp): Promise<unknown> {
  await readBarrier(m.spec.model, null);
  return withModelLock(m, async () => {
    // Another request may have made the view good enough while we waited.
    if (READ_OPS.has(op.op)) {
      const again = planRead(m, op);
      if (again && again !== "forward") return finishRead(op, again.rows());
    }
    const since = snapshotVers(m);
    const result = await direct(op.model, op.op, op.args);
    const a = op.args || {};
    if (!READ_OPS.has(op.op)) {
      // A write we could not reproduce: forget this model's view, keep
      // pending journal keys marked (their rows will be re-read later).
      invalidateModel(m);
      return result;
    }
    const partial = !!a.select || !!a.include;
    if (op.op === "findMany") {
      const hasWhere = !!a.where && Object.keys(a.where).length > 0;
      if (!hasWhere && !partial) {
        invalidateModel(m);
        cacheRows(m, result as unknown[], since);
        m.complete = true;
      } else if (!partial) {
        cacheRows(m, result as unknown[], since);
      }
    }
    // The caller gets the laptop's answer with the journal on top (pending
    // writes are the newest truth, whether or not the laptop has them yet).
    let answered = result;
    if (op.op === "findMany" && Array.isArray(result)) answered = overlayJournal(m, op, result as Record<string, any>[]);
    if ((op.op === "findUnique" || op.op === "findFirst") && !partial) {
      const r = result as any;
      if (r && typeof r === "object") {
        cacheRows(m, [r], since);
        // A journaled write on this row is the newer truth.
        const key = String(r[m.spec.pk]);
        if (m.pendingKeys.has(key)) answered = viewRow(m, key) ?? null;
      } else if (r === null) rememberAbsent(m, a.where, since);
    }
    return answered;
  });
}

function rememberAbsent(m: ModelState, where: any, since: Map<string, number>): void {
  const kw = keyOfWhere(m.spec, where);
  if (!kw) return;
  if (kw.field === m.spec.pk) {
    const key = String(kw.value);
    const cell = m.cells.get(key);
    if ((!cell || cell.ver <= (since.get(key) ?? 0)) && !m.pendingKeys.has(key)) setCell(m, key, { kind: "absent", ver: 0 });
  } else if (m.complete) {
    m.uniq.get(kw.field)?.set(kw.value, null);
  }
}

/** A keyed read whose key is not in the view: wait for pending writes, ask the laptop once, cache it. */
async function fetchKeyed(m: ModelState, op: FsOp): Promise<unknown> {
  const kw0 = keyOfWhere(m.spec, (op.args || {}).where);
  await readBarrier(m.spec.model, kw0 && kw0.field === m.spec.pk ? [String(kw0.value)] : null);
  const since = snapshotVers(m);
  const result = await direct(op.model, op.op, op.args);
  const a = op.args || {};
  const partial = !!a.select || !!a.include;
  const r = result as any;
  if (!partial && (op.op === "findUnique" || op.op === "findFirst" || op.op === "findMany")) {
    if (r && typeof r === "object" && !Array.isArray(r)) cacheRows(m, [r], since);
    else if (Array.isArray(r)) cacheRows(m, r, since);
    else rememberAbsent(m, a.where, since);
  }
  // If a journaled write landed on this key while the laptop answered,
  // the journaled value is the newer truth.
  const kw = keyOfWhere(m.spec, a.where);
  if (kw && kw.field === m.spec.pk) {
    const cell = m.cells.get(String(kw.value));
    if (cell && cell.ver > (since.get(String(kw.value)) ?? 0)) {
      const v = viewRow(m, String(kw.value));
      if (v) return op.op === "findMany" ? [v] : v;
    }
  }
  return result;
}

// Journaling
function journalOps(ops: FsOp[]): Entry {
  const entry: Entry = { id: nextId++, seq: nextSeq++, ops, bytes: 0, createdAt: Date.now(), state: "pending", attempts: 0 };
  entry.bytes = opBytes(ops);
  entries.push(entry);
  for (const op of ops) {
    const keys = keysOfOp(SPEC_BY_MODEL.get(op.model)!, models.get(op.model)!, op);
    if (keys) for (const k of keys) models.get(op.model)!.pendingKeys.add(k);
  }
  try {
    appendJournal({ t: "op", id: entry.id, seq: entry.seq, at: entry.createdAt, ops });
  } catch (e) {
    entries.splice(entries.indexOf(entry), 1);
    for (const op of ops) {
      const keys = keysOfOp(SPEC_BY_MODEL.get(op.model)!, models.get(op.model)!, op);
      if (keys) for (const k of keys) { models.get(op.model)!.pendingKeys.delete(k); setCell(models.get(op.model)!, k, { kind: "unknown", ver: 0 }); }
    }
    throw e;
  }
  maybeCompact();
  scheduleFlush();
  return entry;
}

function canJournal(): boolean {
  if (!ENABLED || !deps || journalFd === null) return false;
  if (degraded) return false;
  if (!deps.isConnected()) return false;
  if (!checkDisk()) return false;
  return true;
}

// Flush + verify
function scheduleFlush(): void {
  flushWanted = true;
  if (flushRunning) return;
  flushRunning = true;
  void flushLoop();
}

async function flushLoop(): Promise<void> {
  try {
    while (flushWanted) {
      flushWanted = false;
      const batch = takeBatch();
      if (batch.length === 0) return;
      try {
        await flushBatch(batch);
        stats.flushed += batch.length;
        stats.consecutiveFlushFailures = 0;
        if (degraded) { degraded = false; log("laptop healthy again - fast writes re-enabled"); }
      } catch (e: any) {
        stats.flushFailures += batch.length;
        stats.consecutiveFlushFailures++;
        const msg = String(e?.message || e).slice(0, 300);
        for (const en of batch) if (en.state === "inflight") { en.state = "pending"; en.attempts++; en.error = msg; }
        if (!degraded && stats.consecutiveFlushFailures >= MAX_CONSECUTIVE_FLUSH_FAILURES) {
          degraded = true;
          warn(`${MAX_CONSECUTIVE_FLUSH_FAILURES} flush batches failed in a row - new writes take the direct path until the laptop recovers (${msg})`);
        }
        if (stats.consecutiveFlushFailures <= 3 || stats.consecutiveFlushFailures % 20 === 0) warn(`flush batch failed (${msg}), retrying`);
        await sleep(FLUSH_RETRY_MS);
      }
    }
  } finally {
    flushRunning = false;
    if (hasPending() || flushWanted) scheduleFlush();
  }
}

function takeBatch(): Entry[] {
  const batch: Entry[] = [];
  let bytes = 0;
  for (const e of entries) {
    if (e.state !== "pending") continue;
    e.state = "inflight";
    batch.push(e);
    bytes += e.bytes;
    if (batch.length >= FLUSH_BATCH_ENTRIES || bytes >= FLUSH_BATCH_BYTES) break;
  }
  return batch;
}

type Readback = { model: string; key: string; row: any } | null;

async function flushBatch(batch: Entry[]): Promise<void> {
  const ops: FsOp[] = [];
  for (const e of batch) ops.push(...e.ops);
  const useTx = deps!.caps().has("tx");
  // Every key a write in this batch touches, in order; the laptop reads them back.
  const verify: Array<{ model: string; pk: string; key: string }> = [];
  for (const op of ops) {
    const mm = models.get(op.model)!;
    for (const key of keysOfOp(mm.spec, mm, op) || []) verify.push({ model: op.model, pk: mm.spec.pk, key });
  }
  let readback: Readback[] = [];
  if (useTx) {
    const r = (await deps!.enqueue({ type: "db.tx", ops, verify })) as any;
    if (!r || typeof r !== "object" || !Array.isArray(r.readback)) throw new Error("laptop returned no read-back for db.tx");
    readback = r.readback;
    if (readback.length !== verify.length) throw new Error(`read-back has ${readback.length} row(s), expected ${verify.length}`);
  } else {
    // Older laptop: one job per op, in order. create/update/upsert return
    // the stored row; deletes get an explicit read-back.
    for (const op of ops) {
      const spec = SPEC_BY_MODEL.get(op.model)!;
      const keys = keysOfOp(spec, models.get(op.model)!, op) || [];
      let res: unknown;
      try {
        res = await deps!.enqueue({ type: "db", model: op.model, op: op.op, args: toTransportSafe(op.args) });
      } catch (e: any) {
        // A retried batch may meet a row its previous attempt already
        // created. That is success; the read-back below proves it.
        if (e?.code === "P2002" && op.op === "create") res = null;
        else throw e;
      }
      for (const key of keys) {
        let row: any = res && typeof res === "object" && !Array.isArray(res) ? res : null;
        if (op.op === "updateMany" || op.op === "deleteMany" || op.op === "delete") {
          const rb = await deps!.enqueue({ type: "db", model: op.model, op: "findUnique", args: { where: { [spec.pk]: key } } }) as any;
          row = rb && typeof rb === "object" ? rb : null;
        }
        readback.push({ model: op.model, key, row });
      }
    }
  }
  // Verify every written key against the read-back, then acknowledge.
  // Several entries in one batch may touch the SAME row (a counter
  // bumped twice, two profile saves). The laptop read back the final
  // state, so the expectation for a row is every write to it merged in
  // order, verified once; all entries of that row share the verdict.
  type Expect = { kind: "absent" } | { kind: "row"; fields: Record<string, unknown> };
  const groups = new Map<string, { m: ModelState; key: string; rb: Readback; entries: Entry[]; expect: Expect }>();
  let vi = 0;
  for (const e of batch) {
    for (const op of e.ops) {
      const m = models.get(op.model)!;
      const spec = SPEC_BY_MODEL.get(op.model)!;
      for (const key of keysOfOp(spec, m, op) || []) {
        const rb = readback[vi++] ?? null;
        const id = `${op.model}\u0000${key}`;
        let g = groups.get(id);
        if (!g) { g = { m, key, rb, entries: [], expect: { kind: "row", fields: {} } }; groups.set(id, g); }
        if (!g.entries.includes(e)) g.entries.push(e);
        const written = reviveArgs(writtenFields(op)) as Record<string, unknown>;
        const expected: Record<string, unknown> = {};
        for (const [f, v] of Object.entries(written)) expected[f] = expectedField(m, key, f, v);
        if (op.op === "delete" || op.op === "deleteMany") g.expect = { kind: "absent" };
        else g.expect = { kind: "row", fields: { ...(g.expect.kind === "row" ? g.expect.fields : {}), ...expected } };
      }
    }
  }
  const failed: Entry[] = [];
  for (const g of groups.values()) {
    let problem: string | null = null;
    try { problem = verifyExpectation(g.m.spec, g.key, g.expect, g.rb); }
    catch (e: any) { problem = `verification could not run: ${String(e?.message || e).split("\n")[0]}`; }
    if (problem) {
      stats.verifyFailures++;
      for (const e of g.entries) {
        e.state = "failed";
        e.error = `verification failed: ${problem}`;
        appendJournal({ t: "fail", id: e.id, error: e.error });
        if (!failed.includes(e)) failed.push(e);
      }
      // The laptop is the durable truth, and it read the row back in the
      // same transaction it applied the writes in: whatever it has IS the
      // row. Adopt it, release the key and let reads see the row again. (The
      // old code left an "unknown" cell in a view still marked complete and
      // never released the key: the row was missing from every list and the
      // fresh laptop row was never cached again - until a restart.)
      const cell = g.m.cells.get(g.key);
      const local = cell?.kind === "row" ? cell.row : undefined;
      if (g.rb?.row && typeof g.rb.row === "object" && local) {
        setCell(g.m, g.key, { kind: "row", row: adoptReadback(g.m.spec, g.rb.row, local), ver: 0, bytes: 0 });
      } else {
        setCell(g.m, g.key, { kind: "unknown", ver: 0 });
      }
      const stillPending = entries.some((other) => other.state !== "done" && other.state !== "failed" && !g.entries.includes(other) &&
        other.ops.some((o) => o.model === g.m.spec.model && (keysOfOp(g.m.spec, g.m, o) || []).includes(g.key)));
      if (!stillPending) g.m.pendingKeys.delete(g.key);
      warn(`entry ${g.entries.map((e) => e.id).join(",")} (${g.m.spec.model} ${g.key}) kept in the journal: ${problem}` + (process.env.WB_FASTSTORE_DEBUG ? ` | expected ${JSON.stringify(g.expect)} | laptop has ${JSON.stringify(g.rb?.row ?? null).slice(0, 300)}` : ""));
      continue;
    }
    for (const e of g.entries) {
      if (e.state !== "inflight") continue;
      e.state = "done";
      appendJournal({ t: "ack", id: e.id });
      journalDoneEntries++;
      const at = entries.indexOf(e);
      if (at >= 0) entries.splice(at, 1);
    }
    const stillPending = entries.some((other) => other.state !== "done" &&
      other.ops.some((o) => o.model === g.m.spec.model && (keysOfOp(g.m.spec, g.m, o) || []).includes(g.key)));
    if (!stillPending) g.m.pendingKeys.delete(g.key);
    const cell = g.m.cells.get(g.key);
    if (useTx && g.expect.kind === "row" && g.rb?.row && typeof g.rb.row === "object" && cell?.kind === "row" && !stillPending) {
      setCell(g.m, g.key, { kind: "row", row: adoptReadback(g.m.spec, g.rb.row, cell.row), ver: 0, bytes: 0 });
    }
  }
  if (failed.length > 0) {
    // The rest of the batch WAS applied on the laptop (same transaction) but
    // is verified above, so only the failed entries stay behind.
    throw new Error(`${failed.length} entr${failed.length === 1 ? "y" : "ies"} failed verification`);
  }
  evictIfNeeded();
}

/** Merge the laptop's read-back into the view row (binary fields keep the local Buffer; the laptop only sent their hash). */
function adoptReadback(spec: ModelSpec, rb: any, local: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...local };
  for (const [f, kind] of Object.entries(spec.fields)) {
    if (kind === "bytes" || rb[f] === undefined) continue;
    out[f] = normalizeValue(kind, rb[f]);
  }
  return normalizeRow(spec, out);
}

function writtenFields(op: FsOp): Record<string, unknown> {
  const a = op.args || {};
  if (op.op === "create") return a.data || {};
  if (op.op === "upsert") return { ...(a.create || {}), ...(a.update || {}) };
  return a.data || {};
}

const PRISMA_ATOMIC_OPS = new Set(["increment", "decrement", "multiply", "divide", "set"]);

/** The value a written field must have on the laptop. A literal stays as it
 *  is; a Prisma atomic update ({ increment: 1 }, { set: x }, ...) is not a
 *  value at all - the view already applied that write, so the expected value
 *  is the view row's. (The old check compared { increment: 1 } with the
 *  stored number: every counter write "failed verification" and its row
 *  vanished from the server's reads - a game that was merely JOINED
 *  disappeared from the lobby.) Returns undefined when nothing can be checked. */
function expectedField(m: ModelState, key: string, f: string, v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v)) {
    const ops = Object.keys(v as object);
    if (ops.length > 0 && ops.every((o) => PRISMA_ATOMIC_OPS.has(o))) {
      if (ops.includes("set")) return (v as any).set;
      const row = viewRow(m, key);
      return row ? row[f] : undefined;
    }
  }
  return v;
}

/** Compare the merged expectation for one row with the laptop's read-back. Null = they agree. */
export function verifyExpectation(spec: ModelSpec, key: string, expect: { kind: "absent" } | { kind: "row"; fields: Record<string, unknown> }, rb: Readback): string | null {
  if (expect.kind === "absent") return !rb || rb.row == null ? null : "row still exists after delete";
  if (!rb || !rb.row || typeof rb.row !== "object") return "row is missing on the laptop";
  if (String(rb.row[spec.pk]) !== key) return "read-back is a different row";
  for (const [f, v] of Object.entries(expect.fields)) {
    if (v === undefined) continue;
    const kind = spec.fields[f];
    if (!kind) continue;
    const stored = rb.row[f];
    if (kind === "bytes") {
      const buf = Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v) : typeof v === "string" ? Buffer.from(v, "base64") : null;
      const hash = stored && typeof stored === "object" ? stored.__wbBytesSha256 : null;
      if (buf && hash && sha256Hex(buf) !== hash) return `field ${f}: sha256 mismatch`;
      continue;
    }
    if (kind === "datetime") {
      const a = v instanceof Date ? v.getTime() : new Date(v as any).getTime();
      const b = stored instanceof Date ? stored.getTime() : new Date(stored as any).getTime();
      if (a !== b) return `field ${f}: ${new Date(a).toISOString()} != ${isNaN(b) ? String(stored) : new Date(b).toISOString()}`;
      continue;
    }
    if (v === null) { if (stored !== null) return `field ${f}: expected null`; continue; }
    if (!jsonEqual(normalizeValue(kind, v), normalizeValue(kind, stored))) return `field ${f}: value differs`;
  }
  return null;
}

// The handler the bridge proxy calls
function handleOp(m: ModelState, op: FsOp): Promise<unknown> {
  if (!READ_OPS.has(op.op)) {
    // WRITES, in strict global order, then the model's own lock. A
    // transaction group already holds the write lock.
    const inTx = !!txStorage.getStore();
    const body = async (): Promise<unknown> => {
      if (canJournal()) {
        if (transportStringify(op).length <= MAX_OP_BYTES) {
          const view = applyWrite(m, op);
          if (view === NOOP) return { count: 0 };
          if (view !== CANNOT) {
            const stored: FsOp = { model: op.model, op: op.op, args: toTransportSafe(op.args) };
            const group = txStorage.getStore();
            if (group) {
              // Journaled when the group ends; mark the keys meanwhile.
              group.ops.push(stored);
              const keys = keysOfOp(m.spec, m, op);
              if (keys) for (const k of keys) m.pendingKeys.add(k);
            } else {
              try { journalOps([stored]); } catch (e) { return compensate(m, op, e); }
            }
            return view;
          }
        }
      }
      stats.directFallbacks++;
      await barrierFor(op.model, keysOfOp(m.spec, m, op));
      const since = snapshotVers(m);
      const result = await direct(op.model, op.op, op.args);
      cacheAfterDirect(m, op, result, since);
      return result;
    };
    return inTx ? withModelLock(m, body) : withWriteLock(() => withModelLock(m, body));
  }

  // READS
  const plan = planRead(m, op);
  if (plan === "forward") return forward(m, op);
  if (plan) return Promise.resolve(finishRead(op, plan.rows()));
  return fetchKeyed(m, op);
}

/** The journal could not take a write that is already in the view: send it straight to the laptop instead. */
async function compensate(m: ModelState, op: FsOp, journalError: any): Promise<unknown> {
  markDiskBroken(journalError);
  stats.directFallbacks++;
  try {
    await barrierFor(op.model, keysOfOp(m.spec, m, op));
    const since = snapshotVers(m);
    const result = await direct(op.model, op.op, op.args);
    cacheAfterDirect(m, op, result, since);
    return result;
  } catch (e) {
    // Neither disk nor laptop took it: the view must not pretend it did.
    const keys = keysOfOp(m.spec, m, op);
    if (keys) for (const k of keys) { m.pendingKeys.delete(k); setCell(m, k, { kind: "unknown", ver: 0 }); }
    throw e;
  }
}

function cacheAfterDirect(m: ModelState, op: FsOp, result: unknown, since: Map<string, number>): void {
  const r: any = result;
  const keys = keysOfOp(m.spec, m, op);
  if (op.op === "delete" || op.op === "deleteMany") {
    for (const k of keys || []) if (!m.pendingKeys.has(k)) setCell(m, k, { kind: "absent", ver: 0 });
    return;
  }
  if ((op.op === "create" || op.op === "update" || op.op === "upsert") && r && typeof r === "object" && rowIsComplete(m.spec, r)) {
    const key = String(r[m.spec.pk]);
    const cell = m.cells.get(key);
    const cached = (!cell || cell.ver <= (since.get(key) ?? 0)) && !m.pendingKeys.has(key);
    if (cached) setCell(m, key, { kind: "row", row: r, ver: 0, bytes: 0 });
    if (op.op === "create" && !cached && !cell) m.complete = false;
    return;
  }
  invalidateModel(m);
}

// Public API
export function initFastStore(d: FastStoreDeps): void {
  deps = d;
  if (!ENABLED) { log("disabled by WB_FASTSTORE=0"); return; }
  try {
    if (!checkDisk(true)) { warn("disk check failed at boot - direct path until the disk works"); }
    else { openJournal(); log(`journal at ${journalPath}`); }
  } catch (e: any) {
    warn(`journal could not be opened (${e?.code || e?.message || e}) - direct path`);
  }
  setInterval(() => { void warmUp(); }, WARM_UP_INTERVAL_MS).unref();
}

/** Serve `prisma.<model>.<op>(args)` from the fast store, or return null for the direct path. */
export function fastStoreHandle(model: string, op: string, args: unknown): Promise<unknown> | null {
  const m = models.get(model);
  if (!m || !deps || !ENABLED) return null;
  if (!KNOWN_OPS.has(op)) return null;
  try {
    return handleOp(m, { model, op, args: args ?? {} });
  } catch (e) {
    return Promise.reject(e);
  }
}

/** Group every journaled write inside `fn` into ONE journal entry = one laptop transaction. */
export async function fastStoreTx<T>(fn: () => Promise<T>): Promise<T> {
  if (!ENABLED || !deps || txStorage.getStore()) return fn();
  const group = { ops: [] as FsOp[] };
  const run = async (): Promise<T> => {
    let out: T;
    try { out = await txStorage.run(group, fn); }
    finally {
      if (group.ops.length > 0) {
        // Writes that already changed the view must reach the laptop even
        // when the callback threw afterwards. If the disk cannot take them,
        // replay them directly; if that fails too, the keys become unknown.
        try { journalOps(group.ops); }
        catch (e) {
          markDiskBroken(e);
          stats.directFallbacks += group.ops.length;
          for (const stored of group.ops) {
            const mm = models.get(stored.model)!;
            try {
              await barrier();
              const since = snapshotVers(mm);
              const res = await direct(stored.model, stored.op, reviveArgs(stored.args));
              cacheAfterDirect(mm, stored, res, since);
            } catch (err) {
              const keys = keysOfOp(mm.spec, mm, stored);
              if (keys) for (const k of keys) { mm.pendingKeys.delete(k); setCell(mm, k, { kind: "unknown", ver: 0 }); }
              throw err;
            }
          }
        }
      }
    }
    return out;
  };
  return withWriteLock(run);
}

/** Stored ops are transport-encoded (Buffers as base64); the direct path encodes again, so decode first. */
function reviveArgs(args: unknown): unknown {
  return transportParse(JSON.stringify(args));
}

/**
 * Read a row straight from the laptop after every pending write has
 * been flushed and verified - the view is bypassed. Used by the world
 * migration to confirm the stored copy before an old one is removed.
 */
export async function readThrough(model: string, op: string, args: unknown): Promise<unknown> {
  if (!deps) throw new Error("fast store not initialised");
  await barrier();
  return direct(model, op, args);
}

/** Forget everything cached (after a direct database edit on the laptop). */
export function resetView(): void {
  for (const m of models.values()) invalidateModel(m);
  warmed.clear();
  log("view reset - every row will be re-read from the laptop");
}

/** Load the small tables once per process so reads never wait on the laptop. */
export async function warmUp(): Promise<void> {
  if (!ENABLED || !deps || warmUpRunning || !deps.isConnected() || degraded) return;
  if (warmed.size >= WARM_ORDER.length) return;
  warmUpRunning = true;
  try {
    for (const name of WARM_ORDER) {
      if (warmed.has(name)) continue;
      const m = models.get(name)!;
      const t0 = Date.now();
      await handleOp(m, { model: name, op: "findMany", args: {} });
      warmed.add(name);
      log(`warm: ${name} ${m.cells.size} rows, ${(m.bytes / 1024).toFixed(0)} KB, ${Date.now() - t0} ms`);
    }
  } catch (e: any) {
    warn(`warm-up paused (${String(e?.message || e).split("\n")[0]})`);
  } finally {
    warmUpRunning = false;
  }
}

export async function shutdownFastStore(timeoutMs: number): Promise<void> {
  if (!deps) return;
  try { await flushAll(timeoutMs); } catch (e: any) { warn(`shutdown: ${e?.message || e}`); }
  try { if (journalFd !== null) fs.closeSync(journalFd); } catch {}
  journalFd = null;
}

export function fastStoreStatus(): FastStoreStatus {
  let pendingBytes = 0, oldest = 0, failed = 0;
  for (const e of entries) {
    if (e.state === "failed") { failed++; continue; }
    pendingBytes += e.bytes;
    if (!oldest || e.createdAt < oldest) oldest = e.createdAt;
  }
  return {
    enabled: ENABLED && journalFd !== null,
    diskOk, degraded,
    dir: JOURNAL_DIR,
    pending: entries.length - failed,
    pendingBytes,
    oldestPendingMs: oldest ? Date.now() - oldest : 0,
    failed,
    flushed: stats.flushed,
    flushFailures: stats.flushFailures,
    verifyFailures: stats.verifyFailures,
    directFallbacks: stats.directFallbacks,
    journalCompactions: stats.journalCompactions,
    recoveredOnBoot: stats.recoveredOnBoot,
    warmed: [...warmed],
  };
}
