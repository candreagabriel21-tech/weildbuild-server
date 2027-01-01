// WeildBuild Bridge - laptop worker (the ONE file)  -  v1.3.0
// What it does, in one sentence: it polls the Render main server
// over outbound HTTPS, runs each job against a LOCAL embedded
// Postgres + a local file-storage folder, and POSTs the result
// back. Render never talks to the laptop first; the laptop only
// ever calls out. No tunnel, no port-forward, no public IP.
//
// ONE process does everything:
//   1. boots an embedded Postgres (binaries ship in node_modules,
//      the data lives in ./pgdata next to this file)
//   2. syncs the database schema (`prisma db push`, only when
//      prisma/schema.prisma actually changed - this used to cost
//      5-60 s on every start)
//   3. runs the relay poll loop against Render
//   4. serves the status page at http://localhost:7878
//   5. keeps itself up to date from GitHub (bridge-updater.mjs)
//
// THE LOCK IS THE PORT. Binding 127.0.0.1:7878 is the single-
// instance guard; the OS releases it the instant the process dies.
//
// v1.3.0 job types (all optional for Render: an older Render only
// sends `db`, `storage.put` and `storage.get`):
//   db            one Prisma call
//   db.tx         several Prisma calls inside ONE Postgres
//                 transaction, then every written row is read back
//                 and returned (binary columns as sha256) so Render
//                 can verify the copy before it forgets its own
//   storage.put   atomic write (temp file + fsync + rename); when
//                 the job carries a sha256 the bytes are checked
//                 before and re-checked after the write
//   storage.get   file contents (+ sha256)
// The transport is gzipped both ways when Render accepts it.
//
// Run it:   node laptop-bridge.mjs     (or start.bat)
// Stop it:  stop.bat  (writes stop-now.flag; the bridge shuts
//           Postgres down cleanly and exits within a second)
//
// Config (.env next to this file; install.bat writes it):
//   RENDER_URL, INTERNAL_TOKEN, STORAGE_DIR, USE_EMBEDDED_PG,
//   PG_DATA_DIR, PG_PORT, PG_PASSWORD, PG_USER, PG_DB_NAME,
//   WB_STATUS_PORT (7878)
//   BRIDGE_UPDATE_CHECK     1 (default) check GitHub for updates,
//                           0 disables the updater entirely
//   BRIDGE_UPDATE_REPO      candreagabriel21-tech/weildbuild-server
//   BRIDGE_UPDATE_REF       main
//   BRIDGE_UPDATE_INTERVAL_HOURS   6
//   BRIDGE_UPDATE_APPLY     1 (default) install updates, 0 = report only

import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn, execSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const BRIDGE_VERSION = "1.2.4";
// "ack": this bridge confirms every delivered job (see pollOnce) so the
// server can hand an unconfirmed job to the next poll instead of waiting
// for the job timeout.
const CAPS = ["tx", "gzip", "verify", "sha256", "ack"];

// .env loader (no dotenv dependency)
function loadDotEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    const hash = v.indexOf(" #");
    if (hash >= 0) v = v.slice(0, hash);
    v = v.trim().replace(/^["']|["']$/g, "");
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
}
loadDotEnv();

const RENDER_URL = (process.env.RENDER_URL || "").replace(/\/$/, "");
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";
const STORAGE_DIR = process.env.STORAGE_DIR || path.join(__dirname, "wb-storage");
// Must exceed the server's long-poll hold (25 s, render-bridge.ts) by a wide
// margin. It used to equal it (30 s), so every IDLE poll ended in the laptop
// giving up first ("poll error ... The operation was aborted due to timeout").
const POLL_TIMEOUT_MS = 40_000;
// How long the receipt confirmation (see pollOnce) may take. The server
// gives up waiting for it after 5 s too (BRIDGE_ACK_TIMEOUT_MS there).
const ACK_TIMEOUT_MS = 5_000;
const STATUS_PORT = parseInt(process.env.WB_STATUS_PORT || "7878", 10);
const POLL_IDLE_GAP_MS = parseInt(process.env.BRIDGE_POLL_IDLE_GAP_MS || "200", 10);
const POLL_BATCH_MAX = parseInt(process.env.BRIDGE_POLL_BATCH_MAX || "8", 10);
const POLL_CONCURRENCY = parseInt(process.env.BRIDGE_POLL_CONCURRENCY || "4", 10);

const USE_EMBEDDED_PG = (process.env.USE_EMBEDDED_PG ?? "1") !== "0";
const PG_DATA_DIR = process.env.PG_DATA_DIR || path.join(__dirname, "pgdata");
const PG_PORT = parseInt(process.env.PG_PORT || "5433", 10);
const PG_USER = process.env.PG_USER || "postgres";
const PG_PASSWORD = process.env.PG_PASSWORD || "";
const DB_NAME = process.env.PG_DB_NAME || "weildbuild";
const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgresql://${PG_USER}:${encodeURIComponent(PG_PASSWORD)}@127.0.0.1:${PG_PORT}/${DB_NAME}`;
process.env.DATABASE_URL = process.env.DATABASE_URL || DATABASE_URL;

const UPDATE_CHECK = (process.env.BRIDGE_UPDATE_CHECK ?? "1") !== "0";

// Logging: console + a small rotating file
const LOG_FILE = path.join(__dirname, "bridge-log.txt");
const LOG_OLD_FILE = path.join(__dirname, "bridge-log.old.txt");
const LOG_MAX_BYTES = 2 * 1024 * 1024;
function fileLog(line) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      try { fs.unlinkSync(LOG_OLD_FILE); } catch {}
      fs.renameSync(LOG_FILE, LOG_OLD_FILE);
    }
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}
const log = (...a) => {
  const line = `[wb-bridge ${new Date().toISOString().slice(11, 19)}] ${a.map((x) => (typeof x === "string" ? x : String(x))).join(" ")}`;
  console.log(line);
  fileLog(line);
};
const warn = (...a) => {
  const line = `[wb-bridge ${new Date().toISOString().slice(11, 19)}] ! ${a.map(String).join(" ")}`;
  console.error(line);
  fileLog(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!RENDER_URL || !INTERNAL_TOKEN) {
  console.error("✗ Set RENDER_URL and INTERNAL_TOKEN in .env first (run install.bat to do this for you).");
  process.exit(1);
}

// SINGLE-INSTANCE LOCK = the status port.
let statusServer = null;
function acquireLock() {
  return new Promise((resolve, reject) => {
    statusServer = http.createServer();
    statusServer.once("error", (e) => {
      if (e.code === "EADDRINUSE") {
        console.error(`✗ Another WeildBuild bridge is already running (status port ${STATUS_PORT} is taken).\n` +
          `  Stop it with stop.bat (or close its window) and try again.`);
        process.exit(3);
      }
      reject(e);
    });
    statusServer.once("listening", () => resolve());
    statusServer.listen(STATUS_PORT, "127.0.0.1");
  });
}

// JSON transport (mirror of src/bridge/transport.ts on Render)
function reviveTransport(value) {
  if (Array.isArray(value)) return value.map(reviveTransport);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (typeof value.__wbBytes === "string" && keys.length === 1) return Buffer.from(value.__wbBytes, "base64");
    if (typeof value.__wbDate === "string" && keys.length === 1) return new Date(value.__wbDate);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = reviveTransport(v);
    return out;
  }
  return value;
}
function jsonReplacer(_k, v) {
  const raw = this[_k];
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return { __wbBytes: Buffer.from(raw).toString("base64") };
  if (raw instanceof Date) return { __wbDate: raw.toISOString() };
  if (typeof raw === "bigint") return Number(raw);
  return v;
}
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const gzipMinBytes = 1024;

// Storage (atomic writes, verified when the job carries a hash)
const ALLOWED_BUCKETS = new Set([
  "weildbuild", "weildbuild-gamefiles", "weildbuild-reports", "weildbuild-backups",
]);
const MAX_PUT_BYTES = 50 * 1024 * 1024;

function safeStoragePath(bucket, key) {
  if (!ALLOWED_BUCKETS.has(bucket)) throw new Error(`bad bucket ${bucket}`);
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) throw new Error("bad key");
  if (key.includes("\0") || key.includes("\\") || key.includes("//")) throw new Error("bad key");
  const root = path.resolve(STORAGE_DIR, bucket);
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("bad storage key");
  return full;
}

/** Write a file so that a crash can never leave a half-written target behind. */
function atomicWrite(full, buf) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = full + ".tmp-" + process.pid + "-" + Date.now();
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, full);
  try { fs.opendirSync(path.dirname(full)).closeSync(); } catch {}
}

function guessContentType(key) {
  const ext = key.split(".").pop()?.toLowerCase();
  const map = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", mp3: "audio/mpeg", wav: "audio/wav",
    ogg: "audio/ogg", json: "application/json" };
  return map[ext] || "application/octet-stream";
}

// Boot local Postgres + sync the schema
let pg = null;
let prisma = null;
const SCHEMA_FILE = path.join(__dirname, "prisma", "schema.prisma");
// Lives INSIDE the data directory on purpose: wiping the database
// (db.bat -> RESET) must also forget that the schema was synced.
let SCHEMA_HASH_FILE = null;

/** Is the process with this pid a Postgres server? (A stale postmaster.pid
 *  whose pid Windows has since given to another program must not get us to
 *  stop that program.) Unknown when the check itself cannot run. */
function isPostgresProcess(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] });
      if (/postgres\.exe/i.test(out)) return true;
      if (/INFO: No tasks/i.test(out)) return false;
    } else {
      const out = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (out) return /^postgres/i.test(out);
    }
  } catch { /* fall through */ }
  return null;
}

/** The platform package embedded-postgres loads its binaries from. */
function embeddedPackage() {
  const arch = process.arch;
  if (process.platform === "win32") return "@embedded-postgres/windows-x64";
  if (process.platform === "darwin") return arch === "arm64" ? "@embedded-postgres/darwin-arm64" : "@embedded-postgres/darwin-x64";
  const linux = { arm64: "linux-arm64", arm: "linux-arm", ia32: "linux-ia32", ppc64: "linux-ppc64", x64: "linux-x64" }[arch];
  if (!linux) throw new Error(`Unsupported arch "${arch}" for platform linux`);
  return `@embedded-postgres/${linux}`;
}

/** Stop a Postgres server an earlier bridge run left on our data directory.
 *  embedded-postgres's own stop() only acts on a server IT started, so the
 *  orphan is stopped with pg_ctl, which reads the data directory's own
 *  postmaster.pid. Returns a description of what happened (for the log). */
async function stopOrphanPostgres() {
  const pidFile = path.join(PG_DATA_DIR, "postmaster.pid");
  if (!fs.existsSync(pidFile)) return "no earlier server";
  const first = (() => { try { return fs.readFileSync(pidFile, "utf8").split(/\r?\n/)[0].trim(); } catch { return ""; } })();
  const pid = Number(first);
  let alive = false;
  try { if (Number.isInteger(pid) && pid > 0) { process.kill(pid, 0); alive = true; } } catch { alive = false; }
  if (!alive) {
    // A stale lock file (the machine was restarted): Postgres would still
    // refuse to start on it until it has looked at it itself.
    return "stale lock file only";
  }
  const isOurs = isPostgresProcess(pid);
  if (isOurs === false) {
    // The pid belongs to another program now: the lock file is stale.
    try { fs.unlinkSync(pidFile); return "stale lock file removed (pid " + pid + " is not Postgres)"; } catch { return "stale lock file could not be removed"; }
  }
  let pgCtl;
  try {
    ({ pg_ctl: pgCtl } = await import(embeddedPackage()));
  } catch (e) {
    return `pg_ctl not available (${String(e?.message || e).split("\n")[0]})`;
  }
  warn(`a Postgres server from an earlier bridge run is still running (pid ${pid}) - stopping it first…`);
  try {
    execFileSync(pgCtl, ["stop", "-D", PG_DATA_DIR, "-m", "fast", "-w", "-t", "60"], { encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] });
    return "stopped the earlier Postgres server";
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).split("\n").filter(Boolean).join(" ").slice(0, 200);
    return `could not stop the earlier Postgres server (pid ${pid}): ${detail}`;
  }
}

async function bootDatabase() {
  if (!USE_EMBEDDED_PG) {
    log("USE_EMBEDDED_PG=0 - using external DATABASE_URL, skipping embedded Postgres boot");
    return;
  }
  const needsInit = !fs.existsSync(path.join(PG_DATA_DIR, "PG_VERSION"));
  if (needsInit && !PG_PASSWORD) {
    console.error("✗ PG_PASSWORD missing in .env but the local database is not initialised yet.\n" +
      "  Run install.bat (it writes PG_PASSWORD), or delete .env and run it again.");
    process.exit(1);
  }
  let EmbeddedPostgres;
  try {
    ({ default: EmbeddedPostgres } = await import("embedded-postgres"));
  } catch {
    console.error("✗ embedded-postgres is not installed. Run:  npm install  (inside the server folder)");
    process.exit(1);
  }
  pg = new EmbeddedPostgres({
    databaseDir: PG_DATA_DIR,
    user: PG_USER,
    password: PG_PASSWORD,
    port: PG_PORT,
    persistent: true,
  });
  if (needsInit) {
    log(`initialising local Postgres cluster at ${PG_DATA_DIR} (first run only)…`);
    await pg.initialise();
  }
  // A bridge that was killed without stopping its Postgres (the updater
  // restarting it, taskkill /f, a crash, a closed window) leaves that server
  // running as an orphan. Windows then refuses a second server on the same
  // data directory ("pre-existing shared memory block is still in use") and
  // retrying never helps - only rebooting the machine did. Stop the orphan
  // first: a server on OUR data directory is ours.
  const stopped = await stopOrphanPostgres();
  log(`earlier Postgres: ${stopped}`);
  log(`starting local Postgres on 127.0.0.1:${PG_PORT} (data: ${PG_DATA_DIR})`);
  // After an unclean stop (power loss, taskkill /f) Windows can keep the
  // old shared-memory block for a few seconds and Postgres refuses to
  // start ("pre-existing shared memory block is still in use"). The old
  // bridge gave up at once and the restart loop that followed never
  // recovered. Wait and retry instead.
  let started = false;
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      await pg.start();
      started = true;
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      if (!/shared memory|address already in use|pre-existing/i.test(msg) || attempt === 10) {
        if (/shared memory|pre-existing/i.test(msg)) {
          throw new Error(`${msg.split("\n")[0]}\n  A Postgres server is still running on this data directory and could not be stopped (${stopped}).\n  End every postgres.exe in Task Manager (or restart the machine), then start the bridge again.`);
        }
        throw e;
      }
      warn(`Postgres not ready yet (${msg.split("\n")[0]}), retry ${attempt}/10 in 3 s…`);
      await sleep(3000);
    }
  }
  if (!started) throw new Error("Postgres did not start");
  try {
    await pg.createDatabase(DB_NAME);
    log(`database "${DB_NAME}" created`);
  } catch {
    log(`database "${DB_NAME}" already exists`);
  }
}

function runPrismaCmd(args, timeoutMs = 240_000) {
  log(`npx prisma ${args} …`);
  try {
    const out = execSync(`npx prisma ${args}`, {
      cwd: __dirname,
      timeout: timeoutMs,
      env: { ...process.env, DATABASE_URL },
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    }).toString();
    log(out.trim().split("\n").slice(-3).join("\n    "));
  } catch (e) {
    const tail = ((e.stdout || "") + (e.stderr || "")).toString().trim().split("\n").slice(-8).join("\n    ");
    console.error(`✗ prisma ${args} failed:\n    ${tail}`);
    throw e;
  }
}

function syncSchema() {
  // Only run `prisma db push` when schema.prisma changed since the
  // last successful sync. On this laptop that step took 5-60 s per
  // start; now a normal start skips it entirely.
  SCHEMA_HASH_FILE = path.join(PG_DATA_DIR, ".wb-schema-hash");
  let hash = "missing";
  try { hash = sha256(fs.readFileSync(SCHEMA_FILE)); } catch {}
  let last = null;
  try { last = fs.readFileSync(SCHEMA_HASH_FILE, "utf8").trim(); } catch {}
  if (last === hash) {
    log("schema unchanged since the last sync, skipping prisma db push");
    return;
  }
  runPrismaCmd("db push --skip-generate");
  fs.writeFileSync(SCHEMA_HASH_FILE, hash);
  log("schema synced, hash recorded");
}

function ensurePrismaClient() {
  const dotPrisma = path.join(__dirname, "node_modules", ".prisma", "client");
  const indexJs = path.join(dotPrisma, "index.js");
  const schemaCopy = path.join(dotPrisma, "schema.prisma");
  let looksReal = fs.existsSync(indexJs) && fs.existsSync(schemaCopy);
  if (looksReal) {
    try {
      if (fs.readFileSync(indexJs, "utf8").includes("did not initialize yet")) looksReal = false;
    } catch {}
  }
  // v1.2.4: a client generated from an OLDER schema also "looks real",
  // but it rejects the current fields - on 2026-12-30 every announcement
  // letter failed with "Unknown argument gameId" (the 1.2.2 invite
  // fields), the journal on Render jammed behind the failed hand-offs
  // and the whole site hung on a loading loop. The schema the client
  // was generated from is therefore compared with the current one and
  // the client is regenerated whenever they drifted apart. Whitespace
  // is ignored: prisma reformats the copy it stores.
  if (looksReal) {
    try {
      const squeeze = (s) => s.replace(/\s+/g, "");
      const current = squeeze(fs.readFileSync(SCHEMA_FILE, "utf8"));
      const generated = squeeze(fs.readFileSync(schemaCopy, "utf8"));
      if (current !== generated) {
        log("Prisma client was generated from an older schema - running prisma generate…");
        runPrismaCmd("generate", 180_000);
        log("Prisma client is current again");
      }
    } catch {
      // The schema file itself is unreadable: syncSchema() reports that.
    }
  }
  if (!looksReal) {
    log("Prisma client is missing or a placeholder - running prisma generate…");
    runPrismaCmd("generate", 180_000);
  }
}

async function loadPrismaClient() {
  const attempt = async () => {
    const constRequire = createRequire(import.meta.url);
    const { PrismaClient } = constRequire("@prisma/client");
    return new PrismaClient({ log: ["error"] });
  };
  try {
    return await attempt();
  } catch (e) {
    console.error(`! Prisma client did not load (${String(e.message || e).split("\n")[0]}).`);
    log("running prisma generate, then retrying…");
    runPrismaCmd("generate", 180_000);
    return await attempt();
  }
}

async function boot() {
  log(`storage root: ${STORAGE_DIR}`);
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  await bootDatabase();
  ensurePrismaClient();
  syncSchema();
  prisma = await loadPrismaClient();
  await prisma.$queryRaw`SELECT 1`;
  log("local database ready. Starting worker…");
}

// Jobs
async function runDbOp(job) {
  if (job.model === "$") {
    const fn = prisma["$" + job.op + "Unsafe"];
    if (typeof fn !== "function") throw new Error(`unknown $ method $${job.op}`);
    const params = (reviveTransport(job.args.params) || []);
    return await fn.apply(prisma, [job.args.sql, ...params]);
  }
  const model = prisma[job.model];
  if (!model) throw new Error(`unknown model ${job.model}`);
  const op = model[job.op];
  if (typeof op !== "function") throw new Error(`unknown op ${job.model}.${job.op}`);
  return await op.call(model, reviveTransport(job.args) ?? {});
}

/** Replace binary columns by their sha256 so the read-back stays small. */
function hashBytes(row) {
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) row[k] = { __wbBytesSha256: sha256(v) };
  }
  return row;
}

/**
 * Several Prisma calls in ONE transaction, then a read-back of every
 * key Render wants verified. A retried batch whose rows already exist
 * (unique violation on a create) is replayed call by call instead,
 * skipping only those duplicates, so a retry never gets stuck.
 */
async function runDbTx(job) {
  const ops = Array.isArray(job.ops) ? job.ops : [];
  const verify = Array.isArray(job.verify) ? job.verify : [];
  const calls = ops.map((o) => {
    const model = prisma[o.model];
    if (!model || typeof model[o.op] !== "function") throw new Error(`unknown op ${o.model}.${o.op}`);
    return model[o.op](reviveTransport(o.args) ?? {});
  });
  let replayed = false;
  let txResult;
  try {
    txResult = await prisma.$transaction(calls);
  } catch (e) {
    const dup = e?.code === "P2002";
    if (!dup) throw e;
    warn("db.tx retry met rows that already exist, replaying call by call");
    replayed = true;
    for (const o of ops) {
      try {
        await runDbOp(o);
      } catch (err) {
        if (!(err?.code === "P2002" && o.op === "create")) throw err;
      }
    }
  }
  const readback = [];
  if (process.env.BRIDGE_DEBUG_TX) log(`  tx: ${ops.map((o) => o.op).join(",")} -> ${JSON.stringify(txResult).slice(0, 300)}`);
  for (const v of verify) {
    const model = prisma[v.model];
    if (!model) { readback.push(null); continue; }
    const row = await model.findUnique({ where: { [v.pk]: v.key } });
    readback.push(row ? { model: v.model, key: v.key, row: hashBytes(row) } : null);
  }
  return { ops: ops.length, replayed, readback };
}

async function doJob(job) {
  if (job.type === "db") return runDbOp(job);
  if (job.type === "db.tx") return runDbTx(job);

  if (job.type === "storage.put") {
    const full = safeStoragePath(job.bucket, job.key);
    const buf = Buffer.from(job.bodyB64 || "", "base64");
    if (buf.length > MAX_PUT_BYTES) throw new Error(`file too large (${buf.length} bytes)`);
    if (job.sha256 && sha256(buf) !== job.sha256) throw new Error("upload failed its checksum before writing, nothing was stored");
    atomicWrite(full, buf);
    let stored = null;
    try { stored = sha256(fs.readFileSync(full)); } catch {}
    if (job.sha256 && stored !== job.sha256) throw new Error("stored file failed its checksum after writing");
    return { key: job.key, bytes: buf.length, sha256: stored };
  }
  if (job.type === "storage.get") {
    const full = safeStoragePath(job.bucket, job.key);
    if (!fs.existsSync(full)) return null;
    const buf = fs.readFileSync(full);
    return { bodyB64: buf.toString("base64"), contentLength: buf.length, contentType: guessContentType(job.key), sha256: sha256(buf) };
  }
  throw new Error(`unknown job type ${job.type}`);
}

// Talking to Render (gzip both ways when accepted)
const authHeaders = { "x-internal-token": INTERNAL_TOKEN };

function maybeParseGzip(res, buf) {
  return String(res.headers["content-encoding"] || "").includes("gzip") ? zlib.gunzipSync(buf) : buf;
}

async function bridgeFetch(pathname, init = {}) {
  const res = await fetch(`${RENDER_URL}${pathname}`, {
    ...init,
    headers: { ...authHeaders, ...(init.headers || {}) },
    signal: init.signal ?? AbortSignal.timeout(POLL_TIMEOUT_MS),
  });
  return res;
}

async function postResult(jobId, ok, payload) {
  let body = Buffer.from(JSON.stringify({ jobId, ok, ...payload }, jsonReplacer));
  const headers = { "Content-Type": "application/json" };
  if (body.length >= gzipMinBytes) {
    body = zlib.gzipSync(body);
    headers["Content-Encoding"] = "gzip";
  }
  const res = await bridgeFetch(`/__bridge/result`, { method: "POST", headers, body, signal: AbortSignal.timeout(60_000) });
  if (!res.ok && res.status !== 204) throw new Error(`result for ${jobId.slice(0, 8)} rejected: HTTP ${res.status}`);
}

let stats = { polls: 0, jobsOk: 0, jobsFail: 0, lastJobAt: 0, lastError: "", bytesIn: 0, bytesOut: 0, byType: {} };

async function pollOnce() {
  const res = await bridgeFetch(`/__bridge/poll?batch=1`, {
    headers: { "x-wb-cap": CAPS.join(","), "Accept-Encoding": "gzip" },
  });
  if (res.status === 401) {
    console.error("✗ 401 - INTERNAL_TOKEN in .env does not match Render. Fix .env, then restart.");
    await sleep(5000);
    return;
  }
  if (!res.ok) throw new Error(`poll HTTP ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  stats.bytesIn += raw.length;
  const body = JSON.parse(maybeParseGzip(res, raw).toString("utf8"));

  let jobs = [];
  if (Array.isArray(body?.jobs)) jobs = body.jobs.slice(0, POLL_BATCH_MAX);
  else if (body?.jobId) jobs = [body];
  if (jobs.length === 0) return;

  // Confirm receipt BEFORE the work starts. The server keeps an unconfirmed
  // job for only a few seconds and then hands it to the next poll, so a poll
  // answer that went missing no longer stalls that job for a whole minute.
  // If the confirmation itself cannot be delivered the jobs are left alone:
  // the server will send them again, and nothing is ever run twice.
  try {
    const res = await bridgeFetch(`/__bridge/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobIds: jobs.map((j) => j.jobId) }),
      signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
    });
    if (!res.ok && res.status !== 204) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    log(`  receipt for ${jobs.length} job(s) not confirmed (${e.message}) - the server will send them again`);
    return;
  }

  const runners = [];
  let active = 0;
  for (const job of jobs) {
    while (active >= POLL_CONCURRENCY) await Promise.race(runners);
    const p = runOneJob(job).finally(() => {
      active--;
      const i = runners.indexOf(p);
      if (i >= 0) runners.splice(i, 1);
    });
    runners.push(p);
    active++;
  }
  await Promise.all(runners);
}

async function runOneJob(job) {
  if (!job || !job.jobId) return;
  const t0 = Date.now();
  const label = job.type === "db" ? `db.${job.model}.${job.op}` : job.type;
  try {
    const data = await doJob(job);
    await postResult(job.jobId, true, { data });
    stats.jobsOk++;
    stats.byType[job.type] = (stats.byType[job.type] || 0) + 1;
    stats.lastJobAt = Date.now();
    log(`  ✓ ${job.jobId.slice(0, 8)} ${label} ${Date.now() - t0}ms`);
  } catch (e) {
    const code = typeof e?.code === "string" ? e.code : undefined;
    try {
      await postResult(job.jobId, false, { error: String(e.message || e), ...(code ? { code } : {}) });
    } catch {}
    stats.jobsFail++;
    stats.lastError = String(e.message || e);
    console.error(`  ✗ ${job.jobId.slice(0, 8)} ${label} FAIL: ${e.message || e}`);
  }
}

// Status page - http://localhost:7878
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function statusPageHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WeildBuild bridge</title><style>
  body{font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:24px}
  .card{max-width:760px;margin:0 auto;background:#1a1d24;border:1px solid #2a2f3a;border-radius:12px;padding:24px}
  h1{font-size:20px;margin:0 0 4px}.sub{color:#8b93a7;margin:0 0 20px}
  .row{display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1px solid #2a2f3a}
  .dot{width:14px;height:14px;border-radius:50%;flex:0 0 auto}
  .ok{background:#3ec47e;box-shadow:0 0 8px #3ec47e80}.bad{background:#ff5c5c;box-shadow:0 0 8px #ff5c5c80}
  .wait{background:#f5a623;box-shadow:0 0 8px #f5a62380}
  .label{flex:1}.small{color:#8b93a7;font-size:12px}
  code{background:#0f1115;padding:2px 6px;border-radius:4px}
  .stats{margin-top:16px;display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
  .stat{background:#0f1115;padding:10px;border-radius:6px}
  .stat b{display:block;font-size:18px}.stat span{color:#8b93a7;font-size:12px}
</style></head><body><div class="card">
<h1>WeildBuild bridge <span class="small">v${BRIDGE_VERSION}</span></h1>
<p class="sub">The laptop worker. Polls <code>${esc(RENDER_URL)}</code> over outbound HTTPS.</p>
<div id="r"></div>
<div class="stats">
  <div class="stat"><b id="ok">0</b><span>jobs completed</span></div>
  <div class="stat"><b id="fail">0</b><span>jobs failed</span></div>
  <div class="stat"><b id="polls">0</b><span>poll cycles</span></div>
  <div class="stat"><b id="last">never</b><span>last successful job</span></div>
  <div class="stat"><b id="in">0</b><span>received (compressed)</span></div>
  <div class="stat"><b id="out">0</b><span>sent</span></div>
</div>
<p class="small" style="margin-top:18px">Stop: <code>stop.bat</code> &nbsp; SQL console: <code>db.bat</code> &nbsp; Update now: <code>update-bridge.bat</code></p>
</div><script>
const kb = n => n > 1048576 ? (n/1048576).toFixed(1)+' MB' : Math.round(n/1024)+' KB';
async function go(){
  const r = document.getElementById('r');
  try {
    const j = await fetch('/api/status').then(r=>r.json());
    const dot = (b,wait)=>'<span class="dot '+(b?'ok':(wait?'wait':'bad'))+'"></span>';
    const ago = s => s < 0 ? 'never' : (s < 60 ? s+'s ago' : Math.floor(s/60)+'m ago');
    const fs = j.fastStore || {};
    r.innerHTML =
      '<div class="row">'+dot(j.pollAlive, j.pollBackoff)+'<div class="label">Poll loop is '+(j.pollAlive?'alive':'backing off')+'</div><div class="small">'+(j.pollBackoff?('retry in '+j.pollBackoff+'ms'):'')+'</div></div>'
      + '<div class="row">'+dot(j.dbUp)+'<div class="label">Local database (embedded Postgres on :'+j.pgPort+')</div><div class="small">'+(j.dbUp?'running':'down')+'</div></div>'
      + '<div class="row">'+dot(j.renderSeesLaptop)+'<div class="label">Render sees this laptop</div><div class="small">'+(j.renderSeesLaptop?'connected':'not yet. Wait for the next poll, or check INTERNAL_TOKEN.')+'</div></div>'
      + '<div class="row">'+dot(fs.pending === 0, fs.pending > 0 && fs.pending < 50)+'<div class="label">Writes waiting on Render to reach this laptop</div><div class="small">'+(fs.pending||0)+' pending'+(fs.degraded?' (Render is in direct mode: this laptop was not answering)':'')+'</div></div>'
      + '<div class="row">'+dot(j.updaterOk, !j.updaterOk && j.updaterChecked)+'<div class="label">Auto-update</div><div class="small">'+esc(j.updaterText||'')+'</div></div>'
      + '<div class="row"><span class="dot '+(j.lastError?'bad':'ok')+'"></span><div class="label">Last error</div><div class="small">'+esc(j.lastError||'none')+'</div></div>';
    document.getElementById('ok').textContent = j.ok;
    document.getElementById('fail').textContent = j.fail;
    document.getElementById('polls').textContent = j.polls;
    document.getElementById('last').textContent = j.lastJobAt ? ago(Math.floor((Date.now()-j.lastJobAt)/1000)) : 'never';
    document.getElementById('in').textContent = kb(j.bytesIn);
    document.getElementById('out').textContent = kb(j.bytesOut);
  } catch(e){ r.innerHTML = '<div class="row"><span class="dot bad"></span><div class="label">'+e+'</div></div>'; }
}
go(); setInterval(go, 3000);
</script></body></html>`;
}

let pollAlive = false;
let pollBackoff = 0;
let renderStatus = null;
let updaterInfo = { ok: true, checked: false, text: "not checked yet" };
const startedAt = Date.now();

async function refreshRenderStatus() {
  try {
    const r = await fetch(`${RENDER_URL}/__bridge/status`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) { renderStatus = null; return; }
    renderStatus = await r.json();
  } catch { renderStatus = null; }
}
setInterval(() => { void refreshRenderStatus(); }, 5000).unref();

function startStatusServer() {
  statusServer.on("request", async (req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(statusPageHtml());
      return;
    }
    if (req.url === "/api/status") {
      let dbUp = false;
      try { if (prisma) { await prisma.$queryRaw`SELECT 1`; dbUp = true; } } catch {}
      if (!renderStatus) await refreshRenderStatus();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        version: BRIDGE_VERSION,
        pollAlive, pollBackoff,
        dbUp, pgPort: PG_PORT,
        renderSeesLaptop: !!(renderStatus && renderStatus.connected),
        fastStore: renderStatus?.fastStore || null,
        caps: CAPS,
        updaterOk: updaterInfo.ok, updaterChecked: updaterInfo.checked, updaterText: updaterInfo.text,
        ok: stats.jobsOk, fail: stats.jobsFail, polls: stats.polls, byType: stats.byType,
        lastJobAt: stats.lastJobAt, lastError: stats.lastError,
        bytesIn: stats.bytesIn, bytesOut: stats.bytesOut,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      }));
      return;
    }
    res.writeHead(404).end();
  });
}

// Graceful stop + restart
const STOP_FLAG = path.join(__dirname, "stop-now.flag");
const RESTART_MARKERS = path.join(__dirname, ".bridge-restarts");
let exiting = false;
let restartAfterExit = false;
let npmInstallAfterExit = false;

async function shutdown(reason, { restart = false, npmInstall = false } = {}) {
  if (exiting) return;
  exiting = true;
  restartAfterExit = restart;
  npmInstallAfterExit = npmInstall;
  log(`shutting down (${reason})…`);
  try { if (prisma) await prisma.$disconnect(); } catch {}
  try { if (pg) await pg.stop(); } catch {}
  try { if (statusServer) { statusServer.close(); await new Promise((r) => setTimeout(r, 200)); } } catch {}
  try { fs.unlinkSync(STOP_FLAG); } catch {}
  if (restartAfterExit) {
    // The port is free now, so the new process can take the lock.
    const visible = !!process.stdout.isTTY;
    log("restart: launching a new bridge process");
    try {
      if (npmInstallAfterExit) {
        log("restart: package-lock.json changed, running npm install…");
        try {
          execSync("npm install --no-audit --no-fund", { cwd: __dirname, stdio: "ignore", shell: process.platform === "win32" });
        } catch (e) { warn("npm install failed, starting anyway: " + String(e?.message || e).split("\n")[0]); }
      }
      if (visible && process.platform === "win32") {
        spawn("cmd.exe", ["/c", "start", "WeildBuild Bridge", "node", path.join(__dirname, "laptop-bridge.mjs")], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: false });
      } else {
        spawn(process.execPath, [path.join(__dirname, "laptop-bridge.mjs")], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: true });
      }
    } catch (e) {
      warn("could not relaunch the bridge: " + String(e?.message || e));
    }
  }
  process.exit(0);
}

/** Count recent starts; a bridge that keeps dying right after an update rolls the update back. */
function noteStart() {
  const nowMs = Date.now();
  let starts = [];
  try { starts = JSON.parse(fs.readFileSync(RESTART_MARKERS, "utf8")).filter((t) => nowMs - t < 10 * 60_000); } catch {}
  starts.push(nowMs);
  try { fs.writeFileSync(RESTART_MARKERS, JSON.stringify(starts)); } catch {}
  return starts.length;
}

function watchStopFlag() {
  const timer = setInterval(() => {
    if (exiting) return;
    if (fs.existsSync(STOP_FLAG)) void shutdown("stop-now.flag");
  }, 1000);
  timer.unref();
}

process.on("SIGINT", () => { void shutdown("Ctrl+C"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("unhandledRejection", (e) => {
  console.error("✗ unexpected error:", e instanceof Error ? (e.stack || e.message) : e);
});
process.on("uncaughtException", (e) => {
  console.error("✗ unexpected error:", e instanceof Error ? (e.stack || e.message) : e);
});

// Main
async function main() {
  await acquireLock();
  startStatusServer();
  log(`status page: http://localhost:${STATUS_PORT}  (open this in a browser - ONE place to look)`);
  log(`bridge v${BRIDGE_VERSION}, capabilities: ${CAPS.join(",")}`);
  const starts = noteStart();
  try {
    await boot();
  } catch (e) {
    console.error("✗ boot failed - fix the error above and start the bridge again (start.bat).");
    // A crash loop right after an update: put the previous files back
    // once and start again from them.
    if (starts >= 4 && UPDATE_CHECK) {
      try {
        const { restoreLastBackup } = await import("./bridge-updater.mjs");
        if (restoreLastBackup(__dirname, log)) {
          log("previous bridge files restored after repeated failed starts, starting again");
          try { if (statusServer) statusServer.close(); } catch {}
          spawn(process.execPath, [path.join(__dirname, "laptop-bridge.mjs")], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: true });
          process.exit(0);
        }
      } catch {}
    }
    try { if (statusServer) statusServer.close(); } catch {}
    process.exit(1);
  }
  watchStopFlag();

  if (UPDATE_CHECK) {
    // The updater runs in-process, after the worker is already serving
    // jobs, so an update never delays or blocks the database.
    setTimeout(() => { void runUpdater("start-up"); }, 15_000);
    const hours = parseFloat(process.env.BRIDGE_UPDATE_INTERVAL_HOURS || "6");
    if (hours > 0) setInterval(() => { void runUpdater("schedule"); }, hours * 3600_000).unref();
  } else {
    updaterInfo = { ok: true, checked: true, text: "disabled (BRIDGE_UPDATE_CHECK=0)" };
    log("auto-update disabled by BRIDGE_UPDATE_CHECK=0");
  }

  let backoff = 0;
  let unreachableFor = 0; // seconds since the server last answered (0 = it answers)
  while (!exiting) {
    pollAlive = true;
    try {
      await pollOnce();
      backoff = 0; pollBackoff = 0;
      stats.polls++;
      if (unreachableFor > 0) {
        log(`✓ the WeildBuild server answers again (after ${unreachableFor} s)`);
        unreachableFor = 0;
        stats.lastError = "";
      }
    } catch (e) {
      const message = String(e.message || e);
      backoff = Math.min((backoff || 1) * 2, 15_000);
      pollBackoff = backoff;
      stats.lastError = message;
      // Say what is happening in plain words, once per minute while it lasts.
      if (unreachableFor === 0 || unreachableFor % 60 === 0) {
        warn(`waiting for the WeildBuild server to answer (${message.split("\n")[0]}) - retrying every ${Math.round(backoff / 1000)} s, it catches up on its own`);
      }
      await sleep(backoff);
      unreachableFor += Math.max(1, Math.round(backoff / 1000));
    }
  }
}

async function runUpdater(trigger) {
  try {
    const { checkAndApply } = await import("./bridge-updater.mjs");
    const result = await checkAndApply({ dir: __dirname, log, env: process.env });
    updaterInfo = { ok: !result.error, checked: true, text: result.summary };
    if (result.error) warn(`update check (${trigger}): ${result.error}`);
    else log(`update check (${trigger}): ${result.summary}`);
    if (result.restartNeeded) await shutdown("bridge update applied", { restart: true, npmInstall: result.npmInstall });
  } catch (e) {
    updaterInfo = { ok: false, checked: true, text: String(e?.message || e) };
    warn(`update check (${trigger}) crashed: ${e?.message || e}`);
  }
}

// Tests (scripts/test-bridge-upgrade.mjs) import this module with
// WB_BRIDGE_NO_START=1: importing then has no side effects beyond the
// unref'd status refresh timer, and the test can call the boot helpers
// directly. Normal starts (start.bat) run main() as before.
if (!process.env.WB_BRIDGE_NO_START) main();

export { ensurePrismaClient, syncSchema };
