// WeildBuild Bridge 2.0 - the laptop worker (ONE file, no demands)
//
// WHAT IT IS
// A dumb, sturdy data dump. It polls the WeildBuild server over outbound
// HTTPS, runs whatever arrives against the LOCAL embedded Postgres and the
// local file-storage folder, and posts the result back. It never calls in,
// never opens a port to the outside, never asks anything of anybody.
//
// THE FOUR RULES (user decision, 2027-01-02)
//   1. A NEW BRIDGE ALWAYS WINS. If an older bridge is still running -
//      hung, zombie, hidden, whatever - the new one asks it to stop, waits
//      a moment, then ends it and takes over. It never says "another
//      process is running" and quits.
//   2. IT DOES NOT CARE WHAT IS IN A JOB. Any bucket, any key, any size,
//      any bytes. Odd content is logged in plain words and stored anyway.
//      Only the job protocol itself can fail a job (unknown type, unknown
//      model), and the server is told the reason every time.
//   3. A MINOR ERROR NEVER STOPS IT. Every problem is SHOUTED (console,
//      bridge-log.txt and the status page) and the loop keeps going.
//      The bridge never exits on a recoverable error; it retries with a
//      calm back-off and heals itself (Postgres is restarted if it dies,
//      the schema is re-synced when it can, .env edits are picked up).
//   4. NOTHING STARTS AT LOGON. The installer removes the old logon
//      task; the bridge runs only when you start it (start.bat).
//
// HOW IT IS BUILT (read this once, it is short)
//   - status server FIRST: the page at http://localhost:7878 answers from
//     the first second, even while everything else is still starting
//   - takeover: bridge.lock (pid + start time) and the status port say who
//     is running; a stale older bridge is stopped, then the lock is ours
//   - database: embedded Postgres (binaries from node_modules, data in
//     ./pgdata) with a WATCHDOG - if it dies, it is restarted by itself
//   - schema: prisma db push ONLY when prisma/schema.prisma changed, run
//     in the background with a timeout; a failure is shouted, not fatal
//   - jobs: run as they come, 4 at a time; every failure is posted back
//   - shutdown: stop-now.flag / Ctrl+C - always exits within ~10 s, even if
//     Postgres ignores a clean stop (the old bridge could hang here forever
//     while holding its lock: that was the "another process is running")
//   - updater: kept (bridge-updater.mjs), runs in-process after the worker
//     is serving, and restarts through the bounded shutdown above
//
// Config (.env next to this file; install.bat writes it):
//   RENDER_URL, INTERNAL_TOKEN (both are re-read when .env changes),
//   STORAGE_DIR, USE_EMBEDDED_PG, PG_DATA_DIR, PG_PORT, PG_PASSWORD,
//   PG_USER, PG_DB_NAME, WB_STATUS_PORT (7878), BRIDGE_UPDATE_* (updater)

import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn, execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const BRIDGE_VERSION = "2.0.0";
const STARTED_AT = Date.now();
// "ack": this bridge confirms every delivered job, so the server hands an
// unconfirmed job to the next poll instead of waiting for the job timeout.
const CAPS = ["tx", "gzip", "verify", "sha256", "ack"];
const IS_WIN = process.platform === "win32";

// ---------------------------------------------------------------------------
// Logging: console + rotating file + a ring buffer the status page shows.
// ---------------------------------------------------------------------------
const LOG_FILE = path.join(__dirname, "bridge-log.txt");
const LOG_OLD_FILE = path.join(__dirname, "bridge-log.old.txt");
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const PROBLEMS_MAX = 30;
const problems = []; // newest last: { at, text }
const counters = { jobsOk: 0, jobsFail: 0, polls: 0, pollErrors: 0, warnings: 0, dbRestarts: 0, crashes: 0 };
let lastProblem = "";

function fileLog(line) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      try { fs.unlinkSync(LOG_OLD_FILE); } catch {}
      fs.renameSync(LOG_FILE, LOG_OLD_FILE);
    }
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}
const stamp = () => new Date().toISOString().slice(11, 19);
const text = (x) => (typeof x === "string" ? x : x instanceof Error ? (x.stack || x.message) : String(x));
const oneLine = (s, max = 300) => String(s).replace(/\s+/g, " ").trim().slice(0, max);

function log(...a) {
  const line = `[wb-bridge ${stamp()}] ${a.map(text).join(" ")}`;
  console.log(line);
  fileLog(line);
}
/** SHOUT: a problem the user should see. Never stops anything. */
function warn(...a) {
  const msg = a.map((x) => oneLine(text(x))).join(" ");
  counters.warnings++;
  lastProblem = msg;
  problems.push({ at: Date.now(), text: msg });
  if (problems.length > PROBLEMS_MAX) problems.splice(0, problems.length - PROBLEMS_MAX);
  const line = `[wb-bridge ${stamp()}] !! ${msg}`;
  console.error(line);
  fileLog(line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Config: .env next to this file. Re-read when the file changes.
// ---------------------------------------------------------------------------
const ENV_FILE = path.join(__dirname, ".env");
const DOTENV_KEYS = new Set(["RENDER_URL", "INTERNAL_TOKEN", "STORAGE_DIR", "WB_STATUS_PORT", "BRIDGE_UPDATE_CHECK",
  "BRIDGE_UPDATE_REPO", "BRIDGE_UPDATE_REF", "BRIDGE_UPDATE_INTERVAL_HOURS", "BRIDGE_UPDATE_APPLY"]);

function parseDotEnv(textBody) {
  const out = {};
  // PowerShell 5.1 "Set-Content -Encoding UTF8" starts the file with a BOM.
  for (const line of String(textBody).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    const hash = v.indexOf(" #");
    if (hash >= 0) v = v.slice(0, hash);
    v = v.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
function readEnvFile() {
  try { return parseDotEnv(fs.readFileSync(ENV_FILE, "utf8")); } catch { return {}; }
}
const dotenv = readEnvFile();
/** Value of KEY: environment first (start.bat / tests), then .env. */
const env = (key, fallback = "") => process.env[key] ?? dotenv[key] ?? fallback;

const cfg = {
  renderUrl: (env("RENDER_URL") || "").replace(/\/+$/, ""),
  token: env("INTERNAL_TOKEN"),
  storageDir: env("STORAGE_DIR") || path.join(__dirname, "wb-storage"),
  statusPort: parseInt(env("WB_STATUS_PORT") || "7878", 10) || 7878,
  useEmbeddedPg: env("USE_EMBEDDED_PG", "1") !== "0",
  pgDataDir: env("PG_DATA_DIR") || path.join(__dirname, "pgdata"),
  pgPort: parseInt(env("PG_PORT") || "5433", 10) || 5433,
  pgUser: env("PG_USER") || "postgres",
  pgPassword: env("PG_PASSWORD"),
  dbName: env("PG_DB_NAME") || "weildbuild",
  databaseUrl: env("DATABASE_URL"),
  updateCheck: env("BRIDGE_UPDATE_CHECK", "1") !== "0",
};
if (!cfg.databaseUrl) {
  cfg.databaseUrl = `postgresql://${cfg.pgUser}:${encodeURIComponent(cfg.pgPassword)}@127.0.0.1:${cfg.pgPort}/${cfg.dbName}`;
}
// Prisma reads process.env.DATABASE_URL when the client is created.
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = cfg.databaseUrl;
let envProblems = [];
function checkEnv() {
  envProblems = [];
  if (!cfg.renderUrl) envProblems.push("RENDER_URL is missing in .env - paste the server address (see install.bat)");
  if (!/^https?:\/\//i.test(cfg.renderUrl)) envProblems.push(`RENDER_URL must start with http:// or https:// (now: "${cfg.renderUrl}")`);
  if (!cfg.token) envProblems.push("INTERNAL_TOKEN is missing in .env - it must match the server's token");
  if (cfg.useEmbeddedPg && !cfg.databaseUrl && !cfg.pgPassword && !fs.existsSync(path.join(cfg.pgDataDir, "PG_VERSION")))
    envProblems.push("PG_PASSWORD is missing in .env and the local database does not exist yet - run install.bat");
  return envProblems.length === 0;
}
checkEnv();

let envMtimeMs = 0;
try { envMtimeMs = fs.statSync(ENV_FILE).mtimeMs; } catch {}
/** Picks up .env edits without a restart: the two settings people fix while it runs. */
function reloadEnvIfChanged() {
  let mtime;
  try { mtime = fs.statSync(ENV_FILE).mtimeMs; } catch { return; }
  if (mtime === envMtimeMs) return;
  envMtimeMs = mtime;
  const fresh = readEnvFile();
  for (const k of Object.keys(dotenv)) delete dotenv[k];
  Object.assign(dotenv, fresh);
  const newUrl = (env("RENDER_URL") || "").replace(/\/+$/, "");
  const newToken = env("INTERNAL_TOKEN");
  if (newUrl !== cfg.renderUrl || newToken !== cfg.token) {
    cfg.renderUrl = newUrl;
    cfg.token = newToken;
    checkEnv();
    log(`.env changed: server ${cfg.renderUrl || "(missing)"}, token ${cfg.token ? "set" : "(missing)"}`);
  }
  log("note: only RENDER_URL and INTERNAL_TOKEN apply without a restart; everything else needs stop.bat + start.bat");
}

// ---------------------------------------------------------------------------
// Transport helpers (mirror of src/bridge/transport.ts on the server)
// ---------------------------------------------------------------------------
function reviveTransport(value) {
  if (Array.isArray(value)) return value.map(reviveTransport);
  if (value && typeof value === "object") {
    if (typeof value.__wbBytes === "string") return Buffer.from(value.__wbBytes, "base64");
    if (typeof value.__wbDate === "string") return new Date(value.__wbDate);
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

// ---------------------------------------------------------------------------
// OS layer: "is this pid alive", "what is its command line", "end it".
// Every call is bounded and never throws.
// ---------------------------------------------------------------------------
function run(cmd, args, { timeout = 15000, input } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, input }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? String(err.message || err).split("\n")[0] : "" });
      });
    } catch (e) { resolve({ ok: false, code: 1, stdout: "", stderr: "", error: String(e?.message || e) }); }
  });
}
function runSync(cmd, args, timeout = 15000) {
  try {
    return { ok: true, stdout: execFileSync(cmd, args, { timeout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }) };
  } catch (e) { return { ok: false, stdout: String(e?.stdout || ""), error: String(e?.message || e).split("\n")[0] }; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!IS_WIN) { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } }
  const r = runSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], 15000);
  if (!r.ok) return true; // cannot tell: assume alive
  return !/INFO: No tasks/i.test(r.stdout) && /"/.test(r.stdout);
}

/** The command line of a pid as an argument list, or null when unknown. */
function argvOf(pid) {
  if (!IS_WIN) {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { return null; }
  }
  const r = runSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], 20000);
  if (!r.ok) return null;
  return tokenize(r.stdout.trim());
}
/** Windows command line -> arguments. Only double quotes group on Windows (a
 *  single quote is an ordinary character: C:\Users\O'Brien must stay one path). */
function tokenize(line) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2]);
  return out;
}
const baseName = (p) => String(p).replace(/^.*[\\/]/, "");
const cmdLineOf = (pid) => { const a = argvOf(pid); return a ? a.join(" ") : ""; };

/** True when an argument list IS the bridge: `<node> <...>/laptop-bridge.mjs` - never a process that merely mentions the file. */
function isBridgeArgv(argv) {
  if (!Array.isArray(argv)) return false;
  for (let i = 0; i < argv.length - 1; i++) {
    if (/^node(\.exe)?$/i.test(baseName(argv[i]))) return /(^|[\\/])laptop-bridge\.mjs$/i.test(argv[i + 1]);
  }
  return false;
}
/** True when an argument list is a Postgres server on OUR data folder. */
function isOurPostgresArgv(argv) {
  return Array.isArray(argv) && /^postgres(\.exe)?$/i.test(baseName(argv[0] || "")) && argv.some((a) => a.includes(cfg.pgDataDir));
}
/** Every pid (including ours) whose argument list satisfies `pred`. Windows: a CIM prefilter, then the exact check. */
async function pidsWhere(pred, needles) {
  const out = [];
  if (!IS_WIN) {
    let dirs = [];
    try { dirs = fs.readdirSync("/proc"); } catch { return out; }
    for (const d of dirs) {
      if (!/^\d+$/.test(d)) continue;
      const argv = argvOf(Number(d));
      if (argv && pred(argv)) out.push(Number(d));
    }
    return out;
  }
  const filter = needles.map((n) => `$_.CommandLine -and $_.CommandLine.Contains('${String(n).replace(/'/g, "''")}')`).join(" -or ");
  const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process | Where-Object { ${filter} } | ForEach-Object { "$($_.ProcessId)" + [char]9 + "$($_.Name)" + [char]9 + "$($_.CommandLine)" }`], { timeout: 45000 });
  if (!r.ok) return out;
  for (const line of r.stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const pid = Number(line.slice(0, tab));
    if (pid > 0 && pred(tokenize(line.slice(tab + 1).replace(/^[^\t]*\t?/, "")))) out.push(pid);
  }
  return out;
}
/** Every pid running a WeildBuild bridge (any folder). Ours is included. */
const pidsOfBridges = () => pidsWhere(isBridgeArgv, ["laptop-bridge.mjs"]);
/** Pids of postgres servers on OUR data directory (left behind by a killed bridge). */
const pidsOfOurPostgres = () => pidsWhere(isOurPostgresArgv, [cfg.pgDataDir]);

/** Ask a process to end, then make it. Returns true when it is gone. */
async function endProcess(pid, { gracefulMs = 0 } = {}) {
  if (!pidAlive(pid)) return true;
  if (!IS_WIN && gracefulMs > 0) { try { process.kill(pid, "SIGTERM"); } catch {} }
  let deadline = Date.now() + gracefulMs;
  while (Date.now() < deadline) { if (!pidAlive(pid)) return true; await sleep(200); }
  if (!pidAlive(pid)) return true;
  if (IS_WIN) await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 20000 });
  else { try { process.kill(pid, "SIGKILL"); } catch {} }
  deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (!pidAlive(pid)) return true; await sleep(200); }
  return !pidAlive(pid);
}

/** Pid listening on a TCP port, or null when unknown (0 = nobody). Linux: via /proc. Windows: netstat. */
async function portOwner(port) {
  if (IS_WIN) {
    const r = await run("netstat", ["-ano", "-p", "tcp"], { timeout: 20000 });
    if (!r.ok) return null;
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+(\S+)\s+(\S+)\s+LISTENING\s+(\d+)\s*$/i);
      if (!m) continue;
      const local = m[2];
      if (local.endsWith(`:${port}`)) return Number(m[3]);
    }
    return 0;
  }
  let inodes = new Set();
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let txt;
    try { txt = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const line of txt.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const [, localPort] = cols[1].split(":");
      if (cols[3] !== "0A") continue; // LISTEN
      if (parseInt(localPort, 16) === port) inodes.add(cols[9]);
    }
  }
  if (inodes.size === 0) return 0;
  let dirs = [];
  try { dirs = fs.readdirSync("/proc"); } catch { return null; }
  for (const d of dirs) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${d}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = "";
      try { link = fs.readlinkSync(`/proc/${d}/fd/${fd}`); } catch { continue; }
      const m = link.match(/^socket:\[(\d+)\]$/);
      if (m && inodes.has(m[1])) return Number(d);
    }
  }
  return 0;
}

/** True when the command line is a WeildBuild bridge. */
const isBridgeCmd = (line) => isBridgeArgv(tokenize(line));

// ---------------------------------------------------------------------------
// Status server (first thing that runs) + takeover of an older bridge
// ---------------------------------------------------------------------------
const LOCK_FILE = path.join(__dirname, "bridge.lock");
const STOP_FLAG = path.join(__dirname, "stop-now.flag");
let statusServer = null;
let actualStatusPort = cfg.statusPort;
const takeover = { at: 0, fromPids: [], text: "first bridge in this folder" };

function writeLock() {
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), port: actualStatusPort, version: BRIDGE_VERSION, dir: __dirname }, null, 2));
  } catch {}
}
function readLock() {
  try { const j = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8")); return { pid: Number(j.pid) || 0, startedAt: j.startedAt || "?", version: j.version || "?", port: j.port }; } catch { return { pid: 0 }; }
}
function listen(port) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.once("error", (e) => resolve({ ok: false, code: e?.code, server: srv }));
    srv.once("listening", () => resolve({ ok: true, server: srv }));
    srv.listen(port, "127.0.0.1");
  });
}

/**
 * Make THIS process the one bridge. An older bridge (this folder or any
 * other) is asked to stop and then ended; a port taken by some other
 * program is not fought over - the next free port is used instead.
 * Returns { port, takenOver: string[] }.
 */
async function claimSingleton() {
  const takenOver = [];
  const port = cfg.statusPort;
  // 1. Any other bridge (this folder or any other) must go: two bridges
  //    would split the server's jobs between two databases.
  const lock = readLock();
  const others = new Set((await pidsOfBridges()).filter((p) => p !== process.pid && pidAlive(p)));
  for (const pid of others) {
    const argv = argvOf(pid);
    if (!isBridgeArgv(argv)) continue; // pid reused by something else: not ours to touch
    takeover.at = Date.now();
    takeover.fromPids.push(pid);
    takenOver.push(pid);
    warn(`an older bridge is still running (pid ${pid}, started ${pid === lock.pid ? lock.startedAt : "?"}, version ${pid === lock.pid ? lock.version : "?"}) - taking over from it`);
    // Ask politely first: every bridge since 1.2.4 stops cleanly on this flag.
    try { fs.writeFileSync(STOP_FLAG, "takeover"); } catch {}
    const gone = await endProcess(pid, { gracefulMs: 6000 });
    log(gone ? `older bridge ${pid} stopped` : `older bridge ${pid} would not stop - ended it the hard way`);
  }
  // 2. A Postgres left on our data folder by a bridge that is gone.
  for (const pid of (await pidsOfOurPostgres()).filter((p) => p !== process.pid && pidAlive(p))) {
    await stopPostgresClean(pid); await endProcess(pid, { gracefulMs: 0 });
  }
  // 3. The status port. A port held by some other PROGRAM is not fought over.
  let server = null;
  let first = await listen(port);
  if (first.ok) server = first.server;
  else if (first.code === "EADDRINUSE") {
    const deadline = Date.now() + 10_000;
    while (!server && Date.now() < deadline) {
      const holder = await portOwner(port);
      if (holder && holder !== process.pid && pidAlive(holder)) {
        const argv = argvOf(holder);
        if (isBridgeArgv(argv) || isOurPostgresArgv(argv)) await endProcess(holder, { gracefulMs: 0 });
      }
      const r = await listen(port);
      if (r.ok) server = r.server; else await sleep(250);
    }
    if (!server) {
      for (let p = port + 1; p <= port + 20 && !server; p++) { const r = await listen(p); if (r.ok) server = r.server; }
      if (!server) { const r = await listen(0); server = r.server; }
      warn(`status port ${port} is used by another program - the status page lives on http://localhost:${server.address().port} instead`);
    }
  } else {
    const r = await listen(0); server = r.server;
    warn(`status port ${port} cannot be used (${first.code || "error"}) - the status page lives on http://localhost:${server.address().port} instead`);
  }
  statusServer = server;
  actualStatusPort = server.address().port;
  try { fs.unlinkSync(STOP_FLAG); } catch {} // ours: nobody must see a stale stop request below
  writeLock();
  return { port: actualStatusPort, takenOver };
}

// ---------------------------------------------------------------------------
// Storage: a dump. Any bucket, any key, any bytes. Nothing is refused.
// ---------------------------------------------------------------------------
const DEVICE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
/** One path segment that every filesystem accepts. Anything is allowed, only path-hostile characters go. */
function safeSegment(s) {
  let out = String(s ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (DEVICE_NAME.test(out)) out = "_" + out;
  return out.slice(0, 200);
}
function safeName(s) {
  const out = safeSegment(s).slice(0, 120);
  return out || "unnamed";
}
/** Where a file lives. Keys are flattened to stay INSIDE the storage root; odd keys are logged, not refused. */
function storagePath(bucket, key) {
  const root = path.resolve(cfg.storageDir, safeName(bucket));
  let k = String(key ?? "");
  if (Buffer.byteLength(k, "utf8") > 4000) { warn(`storage key is ${Buffer.byteLength(k, "utf8")} bytes long - trimmed to 4000`); k = Buffer.from(k, "utf8").subarray(0, 4000).toString("utf8"); }
  k = k.replace(/\0/g, "").replace(/\\/g, "/");
  if (k !== String(key ?? "")) warn(`storage key cleaned up: ${oneLine(key, 120)}`);
  const parts = [];
  for (const seg of k.split("/")) {
    if (!seg || seg === "." || seg === "..") continue; // ".." cannot leave the root: dropped, not refused
    parts.push(safeSegment(seg));
  }
  if (parts.length === 0) parts.push("_root_");
  const full = path.resolve(root, ...parts);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return path.join(root, sha256(k)); // cannot happen; belt and braces
  return full;
}
function atomicWrite(full, buf) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = full + ".tmp-" + process.pid + "-" + Date.now();
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, full);
}
function guessContentType(key) {
  const ext = String(key).split(".").pop()?.toLowerCase();
  return ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", json: "application/json" })[ext] || "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Database: embedded Postgres with a watchdog, Prisma client, schema sync
// ---------------------------------------------------------------------------
const SCHEMA_FILE = path.join(__dirname, "prisma", "schema.prisma");
const SCHEMA_HASH_FILE = path.join(cfg.pgDataDir, ".wb-schema-hash");
const PRISMA_BIN = path.join(__dirname, "node_modules", "prisma", "build", "index.js");
let pg = null;           // embedded-postgres instance
let prisma = null;       // PrismaClient
const db = { state: "starting", reason: "", upSince: 0, schema: "unknown", client: "unknown" };
let dbBringing = null;   // the in-flight ensureDatabase()
let pgChild = null;

const which = (v) => (v === null || v === undefined ? "" : String(v));
function prismaCmd(args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(process.execPath, [PRISMA_BIN, ...args], {
        cwd: __dirname, timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, DATABASE_URL: cfg.databaseUrl, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
      }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || "") + String(stderr || ""), error: err ? String(err.message || err).split("\n")[0] : "" }));
    } catch (e) { resolve({ ok: false, out: "", error: String(e?.message || e) }); }
  });
}
const tail = (s, n = 4) => oneLine(s.trim().split(/\r?\n/).slice(-n).join(" | "), 400);
/** The database an operation talks to, password hidden. */
function dbLabel() { try { const u = new URL(cfg.databaseUrl); return `${u.hostname}:${u.port || 5432}/${u.pathname.slice(1)}`; } catch { return "(unparseable DATABASE_URL)"; } }

/** Stop a Postgres left on OUR data directory by a bridge that is gone. Bounded. */
async function stopOrphanPostgres() {
  const pidFile = path.join(cfg.pgDataDir, "postmaster.pid");
  let pid = 0;
  try { pid = Number(fs.readFileSync(pidFile, "utf8").split(/\r?\n/)[0]); } catch { return "no earlier server"; }
  if (!pidAlive(pid)) return "stale lock file (the machine was restarted) - Postgres looks at it itself";
  if (!isOurPostgresArgv(argvOf(pid))) return "stale lock file (pid " + pid + " is not Postgres)";
  warn(`a Postgres from an earlier bridge is still running on the data folder (pid ${pid}) - stopping it`);
  const clean = await stopPostgresClean(pid);
  if (clean || !pidAlive(pid)) return "stopped the earlier Postgres";
  return (await endProcess(pid, { gracefulMs: 0 })) ? "ended the earlier Postgres the hard way" : "could not stop the earlier Postgres (pid " + pid + ")";
}

async function startPostgres() {
  if (!cfg.useEmbeddedPg) { db.state = "up"; db.reason = "external DATABASE_URL"; db.upSince = Date.now(); return; }
  let EmbeddedPostgres;
  try {
    ({ default: EmbeddedPostgres } = await import("embedded-postgres"));
    // The library registers its OWN Ctrl+C / SIGTERM handling that stops
    // Postgres its way - unbounded on Windows (that is the hang that used
    // to leave a zombie holding the port). This bridge owns its signals:
    // shutdown() stops Postgres with a deadline. The library's exit hook
    // stays (it finds nothing left to do: pg.process is cleared).
    try {
      const hook = (await import("async-exit-hook")).default;
      for (const ev of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) { try { hook.unhookEvent(ev); } catch {} }
      hook.forceExitTimeout(2000);
    } catch {}
  }
  catch (e) { db.state = "down"; db.reason = "embedded-postgres is not installed (run install.bat / npm install): " + oneLine(e?.message || e, 120); throw new Error(db.reason); }
  const needsInit = !fs.existsSync(path.join(cfg.pgDataDir, "PG_VERSION"));
  pg = new EmbeddedPostgres({ databaseDir: cfg.pgDataDir, user: cfg.pgUser, password: cfg.pgPassword, port: cfg.pgPort, persistent: true, onLog: () => {}, onError: () => {} });
  if (needsInit) {
    if (!cfg.pgPassword) throw new Error("PG_PASSWORD missing in .env and the local database does not exist yet - run install.bat");
    log(`creating the local database folder ${cfg.pgDataDir} (first run only)...`);
    await pg.initialise();
  }
  log(`earlier Postgres: ${await stopOrphanPostgres()}`);
  log(`starting local Postgres on 127.0.0.1:${cfg.pgPort} (data: ${cfg.pgDataDir})`);
  // After a hard kill Windows can keep the old shared-memory block for a few
  // seconds ("pre-existing shared memory block is still in use"). Retry.
  let lastErr = "";
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      await pg.start();
      pgChild = pg.process ?? null;
      if (pgChild) pgChild.once("exit", () => { if (exiting) return; warn("local Postgres exited unexpectedly - restarting it"); db.state = "down"; db.reason = "Postgres exited"; scheduleDbRecover(); });
      try { await pg.createDatabase(cfg.dbName); log(`database "${cfg.dbName}" created`); } catch { /* exists */ }
      db.state = "postgres up, loading the Prisma client"; db.reason = "";
      return;
    } catch (e) {
      lastErr = oneLine(e?.message || e, 200);
      const holder = await portOwner(cfg.pgPort);
      if (holder && holder !== process.pid && pidAlive(holder)) {
        const argv = argvOf(holder);
        if (isOurPostgresArgv(argv)) await endProcess(holder, { gracefulMs: 0 });
        else if (!/shared memory|address already in use|pre-existing/i.test(lastErr)) {
          db.reason = `port ${cfg.pgPort} is used by another program (pid ${holder}: ${oneLine(argv ? baseName(argv[0]) : "unknown", 60)}) - close it or set PG_PORT in .env, the bridge keeps retrying`;
          throw new Error(db.reason);
        }
      }
      if (pg?.process) { try { await endProcess(pg.process.pid, { gracefulMs: 0 }); pg.process = undefined; } catch {} }
      if (!/shared memory|address already in use|pre-existing|lock file|could not|timed out|EADDRINUSE|ECONNREFUSED/i.test(lastErr) && attempt >= 2) throw e;
      warn(`Postgres not up yet (${lastErr}), retry ${attempt}/8 in 3 s`);
      await sleep(3000);
    }
  }
  throw new Error(`Postgres did not start: ${lastErr}`);
}

/** "The server (Render) wants this table" - true when the laptop's Prisma client knows the schema's models. */
function schemaSqueezed(file) { try { return fs.readFileSync(file, "utf8").replace(/\s+/g, ""); } catch { return null; } }
async function ensurePrismaClient() {
  const dotPrisma = path.join(__dirname, "node_modules", ".prisma", "client");
  const indexJs = path.join(dotPrisma, "index.js");
  const copy = path.join(dotPrisma, "schema.prisma");
  let looksReal = false;
  try { looksReal = fs.existsSync(indexJs) && fs.existsSync(copy) && !fs.readFileSync(indexJs, "utf8").includes("did not initialize yet"); } catch {}
  if (looksReal) {
    const current = schemaSqueezed(SCHEMA_FILE), generated = schemaSqueezed(copy);
    if (current && generated && current !== generated) {
      log("Prisma client was generated from an older schema - regenerating...");
      const r = await prismaCmd(["generate"], 180_000);
      if (!r.ok) { db.client = "stale"; warn(`prisma generate failed, the client keeps the older schema for now: ${tail(r.out, 2)}`); }
      else { db.client = "current"; log("Prisma client is current again"); }
    } else db.client = "current";
  } else {
    log("Prisma client is missing or a placeholder - generating...");
    const r = await prismaCmd(["generate"], 180_000);
    if (!r.ok) { db.client = "missing"; warn(`prisma generate failed: ${tail(r.out, 2)}`); throw new Error("Prisma client could not be generated: " + tail(r.out, 2)); }
    db.client = "current";
  }
}
async function loadPrismaClient() {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const req = createRequire(import.meta.url);
      const { PrismaClient } = req("@prisma/client");
      const client = new PrismaClient({ log: [] }); // the bridge reports every failure itself
      await client.$queryRaw`SELECT 1`;
      return client;
    } catch (e) {
      if (attempt === 2) throw new Error("Prisma client did not load: " + oneLine(e?.message || e, 200));
      warn(`Prisma client did not load (${oneLine(e?.message || e, 120)}) - regenerating, then retrying`);
      const r = await prismaCmd(["generate"], 180_000);
      if (!r.ok) warn(`prisma generate failed: ${tail(r.out, 2)}`);
    }
  }
}
/** Sync the schema when it changed. A failure is shouted and retried later; the bridge keeps serving. */
async function syncSchema() {
  let hash = "missing";
  try { hash = sha256(fs.readFileSync(SCHEMA_FILE)); } catch { db.schema = "schema file unreadable"; warn("prisma/schema.prisma cannot be read"); return; }
  let last = null;
  try { last = fs.readFileSync(SCHEMA_HASH_FILE, "utf8").trim(); } catch {}
  if (last === hash) { db.schema = "current"; return; }
  log(`schema.prisma changed since the last sync - running prisma db push against ${dbLabel()}...`);
  const r = await prismaCmd(["db", "push", "--skip-generate"], 240_000);
  if (!r.ok) {
    db.schema = `sync failed: ${tail(r.out, 3)}`;
    warn(`schema sync FAILED (the database keeps its current tables; jobs that need the new columns will say so): ${tail(r.out, 4)}`);
    return;
  }
  try { fs.writeFileSync(SCHEMA_HASH_FILE, hash); } catch {}
  log(`schema synced: ${tail(r.out, 3)}`);
  db.schema = "current";
}

/** Bring the database up. Never exits; the caller retries. */
async function ensureDatabaseOnce() {
  db.state = "starting"; db.reason = "";
  await startPostgres();
  await ensurePrismaClient();
  if (prisma) { try { await prisma.$disconnect(); } catch {} }
  prisma = await loadPrismaClient();
  // The schema sync is awaited on purpose: on a first run (or after an update
  // that changed the schema) the tables must exist before jobs touch them.
  // It is a no-op (one hash compare) when nothing changed. A failure here is
  // shouted and the database still counts as ready - jobs that need the
  // missing columns say so individually.
  db.reason = "syncing the database schema (first run or schema.prisma changed)";
  await syncSchema().catch((e) => { db.schema = "sync crashed"; warn(`schema sync crashed: ${oneLine(e?.message || e)}`); });
  db.state = "up"; db.reason = ""; db.upSince = Date.now();
}
/** Serialized, retrying wrapper around ensureDatabaseOnce(). Resolves once the database answers. */
async function ensureDatabase() {
  if (db.state === "up" && prisma) return true;
  if (dbBringing) return dbBringing;
  dbBringing = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        if (pg) { try { if (pg.process) await endProcess(pg.process.pid, { gracefulMs: 0 }); pg.process = undefined; } catch {} pg = null; pgChild = null; }
        await ensureDatabaseOnce();
        if (attempt > 1) log("local database is back");
        log(`local database ready (state: schema ${db.schema}, client ${db.client})`);
        return true;
      } catch (e) {
        db.state = "down";
        db.reason = oneLine(e?.message || e, 200);
        if (pg?.process) { try { await endProcess(pg.process.pid, { gracefulMs: 0 }); pg.process = undefined; } catch {} }
        const wait = Math.min(15000, 3000 * Math.min(attempt, 5));
        // Shout on the first attempt, then every 10th (the status page always shows the reason).
        if (attempt === 1 || attempt % 10 === 0)
          warn(`DATABASE NOT READY: ${db.reason} - retrying in ${Math.round(wait / 1000)} s (the bridge keeps polling and reports the problem on every job)`);
        await sleep(wait);
      }
    }
  })();
  try { return await dbBringing; } finally { dbBringing = null; }
}
let recoverTimer = null;
/** Postgres died: bring it back shortly (not while a recovery is already running). */
function scheduleDbRecover() {
  if (recoverTimer || dbBringing || exiting) return;
  recoverTimer = setTimeout(() => { recoverTimer = null; if (db.state !== "up") { counters.dbRestarts++; void ensureDatabase(); } }, 1500);
}
/** Every 5 s: is the database really answering? Three misses in a row = it is down. */
let dbMisses = 0;
function watchDatabase() {
  const timer = setInterval(async () => {
    if (exiting || dbBringing) return;
    if (!prisma || db.state !== "up") { scheduleDbRecover(); return; }
    try { await prisma.$queryRaw`SELECT 1`; dbMisses = 0; }
    catch (e) {
      dbMisses++;
      if (dbMisses >= 3) {
        db.state = "down"; db.reason = "database does not answer: " + oneLine(e?.message || e, 120);
        warn(`${db.reason} - restarting the local database`); counters.dbRestarts++; scheduleDbRecover();
      }
    }
  }, 5000);
  timer.unref();
}

// ---------------------------------------------------------------------------
// Jobs: run whatever arrives. Nothing here refuses content.
// ---------------------------------------------------------------------------
async function runDbOp(job) {
  if (job.model === "$") {
    const fn = prisma["$" + which(job.op) + "Unsafe"];
    if (typeof fn !== "function") throw new Error(`unknown $ method $${which(job.op)}`);
    const params = (reviveTransport(job.args?.params) || []);
    return await fn.apply(prisma, [which(job.args?.sql), ...(Array.isArray(params) ? params : [params])]);
  }
  const model = prisma[which(job.model)];
  if (!model) throw new Error(`unknown model ${which(job.model)}`);
  const op = model[which(job.op)];
  if (typeof op !== "function") throw new Error(`unknown op ${which(job.model)}.${which(job.op)}`);
  const args = job.args == null ? {} : reviveTransport(job.args);
  return await op.call(model, typeof args === "object" && args !== null && !Array.isArray(args) ? args : { data: args });
}
function hashBytes(row) {
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) row[k] = { __wbBytesSha256: sha256(v) };
  }
  return row;
}
/** Several Prisma calls in ONE Postgres transaction, then a read-back of every key asked for. */
async function runDbTx(job) {
  const ops = Array.isArray(job.ops) ? job.ops.filter((o) => o && typeof o === "object") : [];
  const verify = Array.isArray(job.verify) ? job.verify.filter((v) => v && typeof v === "object") : [];
  const calls = ops.map((o) => {
    const model = prisma[which(o.model)];
    if (!model || typeof model[which(o.op)] !== "function") throw new Error(`unknown op ${which(o.model)}.${which(o.op)}`);
    const args = o.args == null ? {} : reviveTransport(o.args);
    return model[o.op](typeof args === "object" && args !== null && !Array.isArray(args) ? args : { data: args });
  });
  let replayed = false;
  let txResult;
  try {
    txResult = await prisma.$transaction(calls);
  } catch (e) {
    if (e?.code !== "P2002") throw e;
    // A retried batch met rows that already exist: replay call by call, skipping only the duplicates.
    warn("db.tx met rows that already exist (a retry) - replaying call by call");
    replayed = true;
    for (const o of ops) {
      try { await runDbOp(o); } catch (err) { if (!(err?.code === "P2002" && o.op === "create")) throw err; }
    }
  }
  const readback = [];
  for (const v of verify) {
    const model = prisma[which(v.model)];
    if (!model) { readback.push(null); continue; }
    const row = await model.findUnique({ where: { [which(v.pk)]: reviveTransport(v.key) } });
    readback.push(row ? { model: which(v.model), key: v.key, row: hashBytes(row) } : null);
  }
  return { ops: ops.length, replayed, readback };
}
async function doJob(job) {
  if (job.type === "db") return runDbOp(job);
  if (job.type === "db.tx") return runDbTx(job);
  if (job.type === "storage.put") {
    const full = storagePath(job.bucket, job.key);
    const b64 = typeof job.bodyB64 === "string" ? job.bodyB64 : "";
    if (job.bodyB64 !== undefined && typeof job.bodyB64 !== "string") warn(`storage.put ${oneLine(job.key, 80)}: bodyB64 is not text (${typeof job.bodyB64}) - stored as empty`);
    const buf = Buffer.from(b64, "base64");
    const stored = sha256(buf);
    if (job.sha256 && job.sha256 !== stored) warn(`storage.put ${oneLine(job.key, 80)}: checksum differs (got ${stored.slice(0, 12)}, expected ${String(job.sha256).slice(0, 12)}) - stored anyway, it is a dump`);
    atomicWrite(full, buf);
    return { key: job.key, bytes: buf.length, sha256: stored };
  }
  if (job.type === "storage.get") {
    const full = storagePath(job.bucket, job.key);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    const buf = fs.readFileSync(full);
    return { bodyB64: buf.toString("base64"), contentLength: buf.length, contentType: guessContentType(job.key), sha256: sha256(buf) };
  }
  throw new Error(`unknown job type ${which(job.type)}`);
}

async function postResult(jobId, ok, payload) {
  let body = Buffer.from(JSON.stringify({ jobId, ok, ...payload }, jsonReplacer));
  const headers = { "Content-Type": "application/json" };
  if (body.length >= 1024) { body = zlib.gzipSync(body); headers["Content-Encoding"] = "gzip"; }
  const res = await bridgeFetch("/__bridge/result", { method: "POST", headers, body, signal: AbortSignal.timeout(90_000) });
  if (!res.ok && res.status !== 204) throw new Error(`result for ${String(jobId).slice(0, 8)} rejected: HTTP ${res.status}`);
}

let dbDownJobs = 0;
async function runOneJob(job) {
  if (!job || typeof job !== "object" || !job.jobId) { warn(`job without an id arrived (${oneLine(JSON.stringify(job), 120)}) - ignored`); return; }
  const t0 = Date.now();
  const label = job.type === "db" ? `db.${job.model}.${job.op}` : which(job.type);
  try {
    if (db.state !== "up" || !prisma) throw Object.assign(new Error(`local database is not ready: ${db.reason || db.state}`), { code: "WB_DB_DOWN" });
    const data = await doJob(job);
    await postResult(job.jobId, true, { data });
    counters.jobsOk++;
    log(`  ok ${String(job.jobId).slice(0, 8)} ${label} ${Date.now() - t0}ms`);
  } catch (e) {
    counters.jobsFail++;
    const code = typeof e?.code === "string" ? e.code : undefined;
    const message = oneLine(e?.message || e, 600);
    dbDownJobs = code === "WB_DB_DOWN" ? dbDownJobs + 1 : 0;
    if (code !== "WB_DB_DOWN" || dbDownJobs === 1 || dbDownJobs % 25 === 0)
      warn(`job ${String(job.jobId).slice(0, 8)} ${label} FAILED: ${message}${code === "WB_DB_DOWN" ? " (more of these while the database is down)" : ""}`);
    try { await postResult(job.jobId, false, { error: message, ...(code ? { code } : {}) }); }
    catch (err) { warn(`  ...and the failure could not be reported (${oneLine(err?.message || err, 120)})`); }
  }
}

// ---------------------------------------------------------------------------
// Talking to the server
// ---------------------------------------------------------------------------
const POLL_TIMEOUT_MS = 40_000;
const ACK_TIMEOUT_MS = 5_000;
async function bridgeFetch(pathname, init = {}) {
  return await fetch(`${cfg.renderUrl}${pathname}`, { ...init, headers: { "x-internal-token": cfg.token, ...(init.headers || {}) }, signal: init.signal ?? AbortSignal.timeout(POLL_TIMEOUT_MS) });
}
function maybeParseGzip(res, buf) {
  return String(res.headers["content-encoding"] || "").includes("gzip") ? zlib.gunzipSync(buf) : buf;
}
const net = { alive: false, lastPollOkAt: 0, lastPollAt: 0, backoffMs: 0, lastError: "", unreachableFor: 0, authProblem: "", bytesIn: 0, bytesOut: 0, renderStatus: null };

async function pollOnce() {
  net.lastPollAt = Date.now();
  const res = await bridgeFetch("/__bridge/poll?batch=1", { headers: { "x-wb-cap": CAPS.join(","), "Accept-Encoding": "gzip" } });
  if (res.status === 401 || res.status === 403) {
    net.authProblem = "401 - INTERNAL_TOKEN in .env does not match the server. Fix .env (no restart needed).";
    warn(net.authProblem); await sleep(5000); return;
  }
  net.authProblem = "";
  if (!res.ok) throw new Error(`poll HTTP ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  net.bytesIn += raw.length;
  let body;
  try { body = JSON.parse(maybeParseGzip(res, raw).toString("utf8")); }
  catch (e) { throw new Error(`poll answer is not readable (${oneLine(e?.message || e, 80)}) - the server may be restarting`); }
  if (!body || typeof body !== "object") { warn(`poll answer is a ${typeof body}, not a job list - ignored`); return; }
  let jobs = [];
  if (Array.isArray(body.jobs)) jobs = body.jobs;
  else if (body.jobId) jobs = [body];
  else return;
  if (body.jobs !== undefined && !Array.isArray(body.jobs)) warn(`poll "jobs" is a ${typeof body.jobs}, not a list - ignored`);
  const rawJobs = jobs;
  jobs = rawJobs.filter((j) => j && typeof j === "object" && typeof j.jobId === "string" && j.jobId);
  if (rawJobs.length !== jobs.length) warn(`${rawJobs.length - jobs.length} job(s) in the batch had no usable id - skipped (they cannot be answered)`);
  for (const j of jobs) if (!j.type || typeof j.type !== "string") warn(`job ${j.jobId.slice(0, 8)} has no type - it will be answered with "unknown job type"`);
  if (jobs.length === 0) return;
  // Confirm receipt BEFORE the work starts (the server resends what it does not get confirmed).
  try {
    const ack = await bridgeFetch("/__bridge/ack", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobIds: jobs.map((j) => j.jobId) }), signal: AbortSignal.timeout(ACK_TIMEOUT_MS) });
    if (!ack.ok && ack.status !== 204) throw new Error(`HTTP ${ack.status}`);
  } catch (e) {
    log(`  receipt for ${jobs.length} job(s) not confirmed (${oneLine(e?.message || e, 80)}) - the server will send them again`);
    return;
  }
  const runners = [];
  let active = 0;
  for (const job of jobs.slice(0, 8)) {
    while (active >= 4) await Promise.race(runners);
    const p = runOneJob(job).finally(() => { active--; const i = runners.indexOf(p); if (i >= 0) runners.splice(i, 1); });
    runners.push(p); active++;
  }
  await Promise.all(runners);
}

async function refreshRenderStatus() {
  if (envProblems.length) return;
  try {
    const r = await fetch(`${cfg.renderUrl}/__bridge/status`, { signal: AbortSignal.timeout(5000) });
    net.renderStatus = r.ok ? await r.json() : null;
  } catch { net.renderStatus = null; }
}
setInterval(() => { void refreshRenderStatus(); }, 5000).unref();

async function pollLoop() {
  let backoff = 0;
  while (!exiting) {
    net.alive = true;
    // The server learns "connected" from the first poll, so poll only once
    // the local database can do work: while it is (re)starting the server
    // says "laptop not connected" right away instead of handing jobs over
    // that would have to fail. Jobs queued in between run once polls resume.
    if (envProblems.length || db.state !== "up") { if (!dbBringing && db.state !== "up") scheduleDbRecover(); await sleep(300); continue; }
    try {
      await pollOnce();
      backoff = 0; net.backoffMs = 0; net.lastPollOkAt = Date.now();
      counters.polls++;
      if (net.unreachableFor > 0) { log(`the WeildBuild server answers again (after ${net.unreachableFor} s)`); net.unreachableFor = 0; }
      if (db.state !== "up" && !dbBringing) scheduleDbRecover();
    } catch (e) {
      const message = oneLine(e?.message || e, 200);
      net.lastError = message; counters.pollErrors++;
      backoff = backoff ? Math.min(backoff * 2, 15000) : 1000;
      net.backoffMs = backoff;
      if (net.unreachableFor === 0 || net.unreachableFor % 60 === 0)
        warn(`waiting for the WeildBuild server to answer (${message}) - retrying every ${Math.round(backoff / 1000)} s, it catches up on its own`);
      await sleep(backoff);
      net.unreachableFor += Math.max(1, Math.round(backoff / 1000));
      if (db.state !== "up" && !dbBringing) scheduleDbRecover();
    }
  }
}

// ---------------------------------------------------------------------------
// Status page - http://localhost:7878 (ONE place to look)
// ---------------------------------------------------------------------------
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function statusJson() {
  let dbUp = false;
  try { dbUp = db.state === "up" && !!prisma; } catch {}
  const fs2 = net.renderStatus?.fastStore || {};
  return {
    version: BRIDGE_VERSION, pid: process.pid, startedAt: new Date(STARTED_AT).toISOString(), uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    takeover: { at: takeover.at ? new Date(takeover.at).toISOString() : null, fromPids: takeover.fromPids },
    statusPort: actualStatusPort,
    envProblems,
    pollAlive: net.alive, pollBackoff: net.backoffMs, lastPollOkAt: net.lastPollOkAt ? Math.floor((Date.now() - net.lastPollOkAt) / 1000) : -1,
    dbUp, dbState: db.state, dbReason: db.reason, dbRestarts: counters.dbRestarts, schema: db.schema, client: db.client, pgPort: cfg.pgPort,
    renderSeesLaptop: !!(net.renderStatus && net.renderStatus.connected),
    fastStore: net.renderStatus?.fastStore || null,
    caps: CAPS, authProblem: net.authProblem,
    updater: updaterInfo,
    ok: counters.jobsOk, fail: counters.jobsFail, polls: counters.polls, pollErrors: counters.pollErrors, warnings: counters.warnings,
    lastError: net.lastError, lastProblem, crashes: counters.crashes,
    bytesIn: net.bytesIn, bytesOut: net.bytesOut,
    problems: problems.slice().reverse().map((p) => ({ at: new Date(p.at).toISOString(), text: p.text })),
  };
}
function statusPageHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>WeildBuild bridge</title><style>
body{font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:24px}
.card{max-width:820px;margin:0 auto;background:#1a1d24;border:1px solid #2a2f3a;border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px}.sub{color:#8b93a7;margin:0 0 20px}
.row{display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1px solid #2a2f3a}
.dot{width:14px;height:14px;border-radius:50%;flex:0 0 auto}
.ok{background:#3ec47e;box-shadow:0 0 8px #3ec47e80}.bad{background:#ff5c5c;box-shadow:0 0 8px #ff5c5c80}
.wait{background:#f5a623;box-shadow:0 0 8px #f5a62380}
.label{flex:1}.small{color:#8b93a7;font-size:12px}code{background:#0f1115;padding:2px 6px;border-radius:4px}
.stats{margin-top:16px;display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.stat{background:#0f1115;padding:10px;border-radius:6px}.stat b{display:block;font-size:18px}.stat span{color:#8b93a7;font-size:12px}
#problems{margin-top:16px;background:#0f1115;border-radius:6px;padding:10px 12px;font-size:12px;max-height:260px;overflow:auto}
#problems div{padding:3px 0;border-bottom:1px solid #1f232c}#problems .t{color:#8b93a7;margin-right:8px}#problems .e{color:#ff9f9f}
</style></head><body><div class="card">
<h1>WeildBuild bridge <span class="small">v${BRIDGE_VERSION}</span></h1>
<p class="sub">The laptop worker - a data dump that keeps going. Polls <code>${esc(cfg.renderUrl || "(RENDER_URL missing)")}</code> over outbound HTTPS. Status port ${actualStatusPort}, pid ${process.pid}.</p>
<div id="r"></div>
<div class="stats">
<div class="stat"><b id="ok">0</b><span>jobs done</span></div>
<div class="stat"><b id="fail">0</b><span>jobs failed (each one reported)</span></div>
<div class="stat"><b id="polls">0</b><span>poll cycles</span></div>
<div class="stat"><b id="dbr">0</b><span>database restarts</span></div>
<div class="stat"><b id="warn">0</b><span>problems shouted</span></div>
<div class="stat"><b id="in">0</b><span>received (compressed)</span></div>
</div>
<h3 style="font-size:14px;margin:18px 0 6px">Problems (newest first) - the bridge shouts, it never stops</h3>
<div id="problems"><div class="small">none</div></div>
<p class="small" style="margin-top:18px">Stop: <code>stop.bat</code> &nbsp; SQL console: <code>db.bat</code> &nbsp; Update: <code>update-bridge.bat</code> &nbsp; Starts only when you run <code>start.bat</code> (nothing at logon).</p>
</div><script>
const kb = n => n > 1048576 ? (n/1048576).toFixed(1)+' MB' : Math.round(n/1024)+' KB';
const ago = s => s < 0 ? 'never' : (s < 60 ? s+'s ago' : Math.floor(s/60)+'m ago');
async function go(){
  const r = document.getElementById('r');
  try {
    const j = await fetch('/api/status').then(r=>r.json());
    const dot = (b,wait)=>'<span class="dot '+(b?'ok':(wait?'wait':'bad'))+'"></span>';
    const fs = j.fastStore || {};
    const tk = j.takeover && j.takeover.at ? '<div class="small">took over from pid '+j.takeover.fromPids.join(', ')+' at '+new Date(j.takeover.at).toLocaleTimeString()+'</div>' : '';
    let envHtml = (j.envProblems||[]).map(p=>'<div class="small" style="color:#ff9f9f">'+esc(p)+'</div>').join('');
    r.innerHTML =
      '<div class="row">'+dot(j.envProblems.length===0,false)+'<div class="label">Settings (.env)</div>'+envHtml+'<div class="small">'+(j.envProblems.length===0?'ok':'fix .env - no restart needed')+'</div></div>'
      + '<div class="row">'+dot(j.pollAlive && (j.envProblems.length===0), j.pollBackoff>0)+'<div class="label">Poll loop is '+(j.pollAlive?'alive':'backing off')+'</div><div class="small">'+(j.pollBackoff?('retry in '+j.pollBackoff+'ms'):(j.authProblem?esc(j.authProblem):'last ok poll '+ago(j.lastPollOkAt)))+'</div></div>'
      + '<div class="row">'+dot(j.dbUp, j.dbState==='starting')+'<div class="label">Local database (embedded Postgres on :'+j.pgPort+')</div><div class="small">'+esc(j.dbState)+(j.dbReason?': '+esc(j.dbReason):'')+(j.schema?' | schema: '+esc(j.schema):'')+(j.client?' | client: '+esc(j.client):'')+'</div></div>'
      + '<div class="row">'+dot(j.renderSeesLaptop)+'<div class="label">The server sees this laptop</div><div class="small">'+(j.renderSeesLaptop?'connected':'not yet - wait for the next poll, or check INTERNAL_TOKEN')+'</div></div>'
      + '<div class="row">'+dot(fs.pending === 0, fs.pending > 0 && fs.pending < 50)+'<div class="label">Writes waiting on Render to reach this laptop</div><div class="small">'+(fs.pending||0)+' pending'+(fs.degraded?' (server is in direct mode: this laptop was not answering)':'')+'</div></div>'
      + '<div class="row">'+dot(j.updater.ok, !j.updater.ok && j.updater.checked)+'<div class="label">Auto-update</div><div class="small">'+esc(j.updater.text||'not checked yet')+'</div></div>'+tk;
    document.getElementById('ok').textContent=j.ok; document.getElementById('fail').textContent=j.fail; document.getElementById('polls').textContent=j.polls;
    document.getElementById('dbr').textContent=j.dbRestarts||0; document.getElementById('warn').textContent=j.warnings||0; document.getElementById('in').textContent=kb(j.bytesIn);
    document.getElementById('problems').innerHTML=(j.problems||[]).map(p=>'<div><span class="t">'+new Date(p.at).toLocaleTimeString()+'</span><span class="e">'+esc(p.text)+'</span></div>').join('')||'<div class="small">none</div>';
  } catch(e){ r.innerHTML = '<div class="row"><span class="dot bad"></span><div class="label">'+e+'</div></div>'; }
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
go(); setInterval(go, 3000);
</script></body></html>`;
}
function startStatusServer() {
  statusServer.on("request", async (req, res) => {
    const p = (req.url || "").split("?")[0];
    if (p === "/" || p === "/index.html") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(statusPageHtml()); return; }
    if (p === "/api/status") {
      if (!net.renderStatus) await refreshRenderStatus();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(statusJson())); return;
    }
    res.writeHead(404).end();
  });
  statusServer.on("error", (e) => { warn(`status server error: ${oneLine(e?.message || e)}`); });
}

// ---------------------------------------------------------------------------
// Shutdown: always finishes within ~10 s. Then restart when asked to.
// ---------------------------------------------------------------------------
let exiting = false;
async function shutdown(reason, { restart = false, npmInstall = false } = {}) {
  if (exiting) return;
  exiting = true;
  log(`shutting down (${reason})...`);
  // Hard ceiling: nothing below may keep the process alive longer than this.
  const hard = setTimeout(() => { warn("shutdown took too long - exiting anyway (Postgres will recover on the next start)"); process.exit(0); }, 10_000);
  try { if (prisma) await Promise.race([prisma.$disconnect(), sleep(1000)]); } catch {}
  try {
    const pid = pg?.process?.pid ?? pgChild?.pid ?? null;
    if (pid && pidAlive(pid)) {
      const stopped = await stopPostgresClean(pid);
      if (!stopped) await endProcess(pid, { gracefulMs: 0 });
    }
    if (pg) pg.process = undefined; // embedded-postgres' own exit hook must find nothing to do
  } catch (e) { warn(`stopping Postgres: ${oneLine(e?.message || e)}`); }
  try { fs.unlinkSync(STOP_FLAG); } catch {}
  try { fs.unlinkSync(LOCK_FILE); } catch {}
  try { statusServer?.close(); } catch {}
  if (restart) {
    log("restart: launching a new bridge process");
    try {
      if (npmInstall) {
        log("restart: package-lock.json changed, running npm install...");
        await new Promise((resolve) => {
          execFile(IS_WIN ? "npm.cmd" : "npm", ["install", "--no-audit", "--no-fund"], { cwd: __dirname, timeout: 7 * 60_000, shell: IS_WIN, windowsHide: true }, (err) => { if (err) warn("npm install failed, starting anyway: " + String(err?.message || err).split("\n")[0]); resolve(); });
        });
      }
      if (IS_WIN) spawn("cmd.exe", ["/c", "start", "WeildBuild Bridge", "node", path.join(__dirname, "laptop-bridge.mjs")], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: false });
      else spawn(process.execPath, [path.join(__dirname, "laptop-bridge.mjs")], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: true });
    } catch (e) { warn("could not relaunch the bridge: " + oneLine(e?.message || e) + " - run start.bat"); }
  }
  clearTimeout(hard);
  setImmediate(() => process.exit(0));
}
/** Clean, bounded Postgres stop: pg_ctl stop (fast) for up to 8 s, then the process tree is ended. */
async function stopPostgresClean(pid) {
  if (!cfg.useEmbeddedPg) return true;
  let pgCtl;
  try {
    const pkg = IS_WIN ? "@embedded-postgres/windows-x64" : ({ x64: "@embedded-postgres/linux-x64", arm64: "@embedded-postgres/linux-arm64" })[process.arch];
    ({ pg_ctl: pgCtl } = await import(pkg));
  } catch { return false; }
  const r = await run(pgCtl, ["stop", "-D", cfg.pgDataDir, "-m", "fast", "-w", "-t", "6"], { timeout: 9_000 });
  return !pidAlive(pid) || r.ok;
}

process.on("SIGINT", () => { void shutdown("Ctrl+C"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGHUP", () => { void shutdown("SIGHUP"); });
process.on("unhandledRejection", (e) => { counters.crashes++; warn("unexpected error (ignored, the bridge keeps running): " + oneLine(e instanceof Error ? (e.stack || e.message) : e, 400)); });
process.on("uncaughtException", (e) => { counters.crashes++; warn("unexpected error (ignored, the bridge keeps running): " + oneLine(e instanceof Error ? (e.stack || e.message) : e, 400)); });

function watchStopFlag() {
  const timer = setInterval(() => {
    if (exiting) return;
    if (fs.existsSync(STOP_FLAG)) void shutdown("stop-now.flag");
  }, 500);
  timer.unref();
}

// ---------------------------------------------------------------------------
// Updater (kept from 1.3; see bridge-updater.mjs)
// ---------------------------------------------------------------------------
let updaterInfo = { ok: true, checked: false, text: "not checked yet" };
async function runUpdater(trigger) {
  try {
    const { checkAndApply } = await import("./bridge-updater.mjs");
    const result = await checkAndApply({ dir: __dirname, log, env: process.env });
    updaterInfo = { ok: !result.error, checked: true, text: result.summary };
    if (result.error) warn(`update check (${trigger}): ${result.error}`);
    else log(`update check (${trigger}): ${result.summary}`);
    if (result.restartNeeded) await shutdown("bridge update applied", { restart: true, npmInstall: result.npmInstall });
  } catch (e) {
    updaterInfo = { ok: false, checked: true, text: oneLine(e?.message || e, 200) };
    warn(`update check (${trigger}) crashed: ${oneLine(e?.message || e)}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const { port, takenOver } = await claimSingleton();
  startStatusServer();
  log(`status page: http://localhost:${port}  (open this in a browser - ONE place to look)`);
  log(`bridge v${BRIDGE_VERSION}, capabilities: ${CAPS.join(",")}`);
  if (takenOver.length) log(`took over from bridge process ${takenOver.join(", ")} - this one (pid ${process.pid}) is in charge now`);
  checkEnv();
  for (const p of envProblems) warn(p + (envProblems.length ? " - fix .env (saved edits apply without a restart)" : ""));
  if (!cfg.updateCheck) { updaterInfo = { ok: true, checked: true, text: "disabled (BRIDGE_UPDATE_CHECK=0)" }; log("auto-update disabled by BRIDGE_UPDATE_CHECK=0"); }

  watchStopFlag();
  setInterval(reloadEnvIfChanged, 3000).unref();
  watchDatabase();

  // Database in the background; the poll loop starts at once and reports
  // "database not ready" on any job that arrives before the database is up.
  void ensureDatabase().then(() => { if (net.unreachableFor === 0) log("worker ready - polling the server"); });

  void pollLoop();

  if (cfg.updateCheck) {
    setTimeout(() => { void runUpdater("start-up"); }, 20_000);
    const hours = parseFloat(env("BRIDGE_UPDATE_INTERVAL_HOURS") || "6");
    if (hours > 0) setInterval(() => { void runUpdater("schedule"); }, hours * 3600_000).unref();
  }
}

// Tests import this module with WB_BRIDGE_NO_START=1: importing has no side
// effects beyond the unref'd status refresh timer; the test then drives the
// helpers directly.
async function mainWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try { await main(); return; }
    catch (e) { warn(`startup problem (${oneLine(e?.message || e, 300)}) - trying again in 5 s`); await sleep(5000); }
  }
}
if (!process.env.WB_BRIDGE_NO_START) void mainWithRetry();
process.on("exit", () => { try { if (fs.existsSync(LOCK_FILE)) { const l = readLock(); if (l.pid === process.pid) fs.unlinkSync(LOCK_FILE); } } catch {} });

// Test hooks (WB_BRIDGE_NO_START=1 imports): let a test drive the job runner against its own database.
const setPrisma = (p) => { prisma = p; };
const getPrisma = () => prisma;
const setDbUp = (up) => { db.state = up ? "up" : "down"; };
export {
  BRIDGE_VERSION, cfg, env, problems, log, warn, storagePath, doJob, runDbOp, runDbTx, reviveTransport,
  ensureDatabase, ensurePrismaClient, syncSchema, claimSingleton, shutdown, statusJson, pidAlive, portOwner, isBridgeCmd, isBridgeArgv, tokenize, parseDotEnv,
  setPrisma, getPrisma, setDbUp,
};
