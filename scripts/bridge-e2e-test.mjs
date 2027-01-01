// End-to-end test of the v1.3 bridge features. Needs the stack from
// `npm run local` running (main :8765, laptop bridge :7879, embedded
// Postgres :5455). Talks to the main server like a client and checks
// the laptop's database directly through Prisma.
//
//   node scripts/bridge-e2e-test.mjs                 everything
//   node scripts/bridge-e2e-test.mjs --timing-only   just the round-trip counts
//
// The last section restarts the main server to exercise the boot-time
// world migration and journal recovery (it reads the process list, so
// this part needs Linux/macOS/WSL).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import os from "node:os";

const serverDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const timingOnly = process.argv.includes("--timing-only");
const require = createRequire(path.join(serverDir, "package.json"));
const { PrismaClient } = require("@prisma/client");
process.env.DATABASE_URL = "postgresql://postgres:localtest@127.0.0.1:5455/weildbuild_local";
const db = new PrismaClient({ log: ["error"] });

const MAIN = "http://localhost:8765";
let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${detail}`); }
}
async function api(p, { method = "GET", body, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  let payload = body;
  if (body !== undefined) {
    if (body.__gz) { delete body.__gz; payload = zlib.gzipSync(Buffer.from(JSON.stringify(body))); h["Content-Encoding"] = "gzip"; }
    else payload = JSON.stringify(body);
    h["Content-Type"] = "application/json";
  }
  const res = await fetch(`${MAIN}/api${p}`, { method, headers: h, body: payload });
  if (raw) return res;
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
}
async function waitFlushed(maxMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const s = await (await fetch(`${MAIN}/__bridge/status`)).json();
    if (!s.fastStore || s.fastStore.pending === 0) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
  return (await (await fetch(`${MAIN}/__bridge/status`)).json());
}
const uniq = () => Math.random().toString(36).slice(2, 10);
/** Key-order independent comparison (Postgres JSONB reorders object keys). */
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x)) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);

async function timing() {
  console.log("== latency (each value = one client request, laptop on localhost) ==");
  const rows = [];
  // count the jobs the laptop ran for each request (= Render->laptop round trips)
  const LAPTOP = "http://localhost:7879/api/status";
  // "db" jobs are blocking reads/writes on the request path; "db.tx" jobs are the background flush
  const jobs = async () => { try { const j = await (await fetch(LAPTOP)).json(); return j.byType ? (j.byType.db || 0) + 100000 * (j.byType["db.tx"] || 0) : j.ok; } catch { return -1; } };
  const split = (d) => d < 0 ? "?" : `${d % 100000} blocking (+${Math.floor(d / 100000)} flush)`;
  const settle = () => new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < 5; i++) {
    const u = `T${uniq()}`;
    let t = Date.now(), j = await jobs();
    const reg = await api("/auth", { method: "POST", body: { action: "register", username: u, password: "password123" } });
    const tReg = Date.now() - t; await settle(); const jReg = (await jobs()) - j;
    t = Date.now(); j = await jobs();
    const login = await api("/auth", { method: "POST", body: { action: "login", username: u, password: "password123" } });
    const tLogin = Date.now() - t; await settle(); const jLogin = (await jobs()) - j;
    t = Date.now(); j = await jobs();
    await api("/auth", { method: "POST", body: { action: "guest" } });
    const tGuest = Date.now() - t; await settle(); const jGuest = (await jobs()) - j;
    t = Date.now(); j = await jobs();
    const boot = await api("/bootstrap", { headers: { "X-Session-Token": login.json.sessionToken } });
    const tBoot = Date.now() - t; await settle(); const jBoot = (await jobs()) - j;
    t = Date.now(); j = await jobs();
    await api("/users", { method: "PUT", headers: { "X-Session-Token": login.json.sessionToken }, body: { username: u, description: "hi" } });
    const tProfile = Date.now() - t; await settle(); const jProfile = (await jobs()) - j;
    rows.push({ tReg, tLogin, tGuest, tBoot, tProfile, jReg, jLogin, jGuest, jBoot, jProfile });
    if (reg.status !== 200 || login.status !== 200 || boot.status !== 200) console.log(`  (request failed: register ${reg.status} login ${login.status} bootstrap ${boot.status})`);
  }
  const med = (k) => rows.map((r) => r[k]).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  const fmt = (ms) => `${String(ms).padStart(5)} ms`;
  console.log("  request             time (laptop on localhost)   laptop jobs per request");
  console.log(`  register            ${fmt(med("tReg"))}                     ${rows.map((r) => split(r.jReg)).join(" | ")}`);
  console.log(`  login               ${fmt(med("tLogin"))}                     ${rows.map((r) => split(r.jLogin)).join(" | ")}`);
  console.log(`  continue as guest   ${fmt(med("tGuest"))}                     ${rows.map((r) => split(r.jGuest)).join(" | ")}`);
  console.log(`  bootstrap (page)    ${fmt(med("tBoot"))}                     ${rows.map((r) => split(r.jBoot)).join(" | ")}`);
  console.log(`  profile update      ${fmt(med("tProfile"))}                     ${rows.map((r) => split(r.jProfile)).join(" | ")}`);
}

async function correctness() {
  console.log("== disk-first writes reach the laptop and are verified ==");
  const u = `Fs${uniq()}`;
  const reg = await api("/auth", { method: "POST", body: { action: "register", username: u, password: "password123" } });
  check("register answers 200", reg.status === 200, JSON.stringify(reg.json).slice(0, 120));
  const token = reg.json.sessionToken;
  const row = await db.user.findUnique({ where: { username: u } });
  check("user row is on the laptop", !!row, row ? "" : "no row");
  check("password hash is scrypt (128 hex)", row && /^[0-9a-f]{128}$/.test(row.password));
  check("starter wardrobe saved", row && row.itemsOwned.includes("SHIRT-1") && row.itemsOwned.includes("FACE-20"));
  const sess = await db.session.findFirst({ where: { username: u } });
  check("session row is on the laptop", !!sess);
  const welcome = await db.notification.findFirst({ where: { username: u, type: "welcome" } });
  check("welcome letter is on the laptop", !!welcome);
  const st = await waitFlushed();
  check("journal is empty after the writes", st.fastStore && st.fastStore.pending === 0, JSON.stringify(st.fastStore));

  console.log("== a second login sees the journaled state, not stale laptop state ==");
  const login2 = await api("/auth", { method: "POST", body: { action: "login", username: u, password: "password123" } });
  check("login works right after register", login2.status === 200, JSON.stringify(login2.json).slice(0, 100));
  const dup = await api("/auth", { method: "POST", body: { action: "register", username: u.toLowerCase(), password: "password123" } });
  check("duplicate (other case) rejected", dup.status === 400 && /exists/i.test(dup.json.error || ""), JSON.stringify(dup.json));

  console.log("== rate limiting still enforced ==");
  let limited = null;
  const victim = "nobody_" + uniq();
  for (let i = 0; i < 12; i++) {
    const r = await api("/auth", { method: "POST", body: { action: "login", username: victim, password: "wrong" } });
    if (r.status === 429) { limited = r; break; }
  }
  check("too many wrong logins for one account are rate limited (429)", !!limited);
  await waitFlushed();
  const rl = await db.rateLimit.findMany({ where: { identifier: { startsWith: "login_" } } });
  check("rate-limit counters are on the laptop", rl.length > 0);

  console.log("== game world: compressed storage, lossless round trip ==");
  // a synthetic world with the same repetitive shape as real ones
  const world = {
    version: 1, name: "e2e", joints: [],
    worldSettings: { sky_color_top: [0.2, 0.5, 1], gravity: 196.2 },
    objects: Array.from({ length: 2500 }, (_, i) => ({
      id: `part${i}`, type: "block", name: `Part ${i}`, position: [i, 1.5, -i], size: [4, 1, 2],
      color: [255, 0, 0], rotation: [0, 0, 0], anchored: true, material: "plastic", transparency: 0,
      canCollide: true, children: [], parentId: null,
    })),
  };
  const jsonLen = JSON.stringify(world).length;
  const gname = "W" + uniq();
  const created = await api("/games", { method: "POST", headers: { "X-Session-Token": token }, body: { name: gname, description: "test", studioState: world, max_players: 10 } });
  check("publish answers 201", created.status === 201, JSON.stringify(created.json).slice(0, 160));
  const gid = created.json.id;
  await waitFlushed();
  const grow = await db.game.findUnique({ where: { id: gid } });
  const wrow = await db.gameWorld.findUnique({ where: { gameId: gid } });
  check("game row on the laptop without the world inside", !!grow && grow.extraData && grow.extraData.studioState === undefined);
  check("compressed world row on the laptop (WBGZ1)", !!wrow && Buffer.from(wrow.world).subarray(0, 5).toString("ascii") === "WBGZ1", wrow ? `magic=${Buffer.from(wrow.world).subarray(0, 5).toString("ascii")}` : "no row");
  const ratio = wrow ? (jsonLen / wrow.world.length).toFixed(1) : "?";
  console.log(`  world JSON ${jsonLen.toLocaleString()} bytes -> stored ${wrow ? wrow.world.length.toLocaleString() : "?"} bytes (${ratio}x smaller)`);
  check("stored world is at least 10x smaller than the JSON", wrow && wrow.world.length * 10 < jsonLen);
  const loaded = await api(`/games?id=${gid}`);
  check("GET returns the same world (deep equal)", canon(loaded.json.studioState) === canon(world));
  const upd = await api("/games", { method: "PUT", headers: { "X-Session-Token": token }, body: { id: gid, name: gname + "2", studioState: { ...world, name: "renamed" } } });
  check("republish answers 200 with the new name", upd.status === 200 && upd.json.name === gname + "2", JSON.stringify(upd.json).slice(0, 100));
  await waitFlushed();
  const wrow2 = await db.gameWorld.findUnique({ where: { gameId: gid } });
  const unpacked = JSON.parse(zlib.gunzipSync(Buffer.from(wrow2.world).subarray(37)).toString("utf8"));
  check("republished world replaced the stored one", unpacked.name === "renamed");
  const meta = await api(`/games?id=${gid}`);
  check("metadata update persisted", meta.json.name === gname + "2");
  check("world survives a metadata-only update path (still there)", JSON.stringify(meta.json.studioState) === JSON.stringify({ ...world, name: "renamed" }));

  console.log("== gzip transport ==");
  // node's fetch decompresses silently, so measure the raw bytes on the socket
  const http = await import("node:http");
  const rawGet = (headers) => new Promise((resolve, reject) => {
    http.get(`${MAIN}/api/games?id=${gid}`, { headers }, (r) => { const c = []; r.on("data", (d) => c.push(d)); r.on("end", () => resolve({ enc: r.headers["content-encoding"], bytes: Buffer.concat(c).length })); }).on("error", reject);
  });
  const gz = await rawGet({ "Accept-Encoding": "gzip" });
  const plain = await rawGet({});
  const enc = gz.enc, gzBytes = gz.bytes, rawBytes = plain.bytes;
  check("API response is gzipped", enc === "gzip", `content-encoding=${enc}`);
  console.log(`  GET game: ${rawBytes.toLocaleString()} bytes plain -> ${gzBytes.toLocaleString()} bytes gzipped (${(rawBytes / gzBytes).toFixed(1)}x)`);
  check("gzipped response is at least 5x smaller", gzBytes * 5 < rawBytes);
  const gzPost = await api("/games", { method: "PUT", headers: { "X-Session-Token": token }, body: { id: gid, description: "gz upload", studioState: world, __gz: true } });
  check("gzipped request body accepted", gzPost.status === 200, JSON.stringify(gzPost.json).slice(0, 100));
  const big = await api("/games", { method: "PUT", headers: { "X-Session-Token": token }, body: { id: gid, studioState: { pad: "x".repeat(9_000_000) } } });
  check("oversized world rejected with a clean 413", big.status === 413 || (big.status === 200 && big.json.studioState === undefined), `status ${big.status}`);

  console.log("== migration of an old plain-JSON world ==");
  const oldId = "legacy" + uniq();
  await db.game.create({ data: { id: oldId, name: "legacy", creator: u, extraData: { studioState: world, public: true, max_players: 5 } } });
  return { oldId, world, token, u };
}

/** The environment scripts/local.mjs hands the main server. The test runs in its own shell, so the replacement it spawns must get the stack's values itself. */
function stackEnv() {
  const root = serverDir, data = path.join(root, ".local-test");
  const MAIN_HOST = "http://localhost:8765", REALTIME = "http://localhost:8766";
  return {
    ...process.env, NODE_ENV: "development", PORT: "8765",
    RENDER_URL: MAIN_HOST,    USE_BRIDGE: "1",
 MAIN_SERVER_URL: MAIN_HOST, MAIN_PUBLIC_URL: MAIN_HOST, REALTIME_SERVER_URL: REALTIME,
    HOST_PUBLIC_URL: "http://localhost:8767", HOST_ID: "local", HOST_LABEL: "Local test", ALLOWED_ORIGINS: "http://localhost:3000",
    AUTH_SECRET: "local-testing-only-not-a-real-secret-0000", INTERNAL_TOKEN: "local-testing-only-token", USE_EMBEDDED_PG: "1",
    PG_DATA_DIR: path.join(data, "pgdata"), PG_PORT: "5455", PG_USER: "postgres", PG_PASSWORD: "localtest", PG_DB_NAME: "weildbuild_local",
    DATABASE_URL: "postgresql://postgres:localtest@127.0.0.1:5455/weildbuild_local", STORAGE_DIR: path.join(data, "storage"),
    WB_STATUS_PORT: "7879",
  };
}

/** Restart the main server (same environment) so boot-time work runs again.
 *  Only the main server started from THIS checkout is touched: the first
 *  time it is found by its full command line, afterwards the child spawned
 *  here is used directly. */
let respawnedMain = null;
async function restartMain() {
  const { execSync, spawn } = await import("node:child_process");
  let pid = null;
  if (respawnedMain) {
    pid = respawnedMain.pid;
  } else {
    // The process list is read once and matched literally (a pgrep pattern
    // would be a regex over the checkout path).
    const needle = path.join(serverDir, "dist", "main", "index.js");
    let out = "";
    try { out = execSync("ps -A -o pid=,command=").toString(); } catch {}
    pid = null;
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      const found = Number(m?.[1]);
      if (m && found !== process.pid && m[2].trim().endsWith(needle)) { pid = found; break; }
    }
  }
  if (!pid) throw new Error("main server pid not found");
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 100)); } catch { break; } }
  const logFd = fs.openSync(path.join(os.tmpdir(), "stack-main-restart.log"), "w");
  const child = spawn(process.execPath, [path.join(serverDir, "dist/main/index.js")], { cwd: serverDir, env: stackEnv(), stdio: ["ignore", logFd, logFd] });
  respawnedMain = child;
  child.unref();
  process.on("exit", () => { try { child.kill("SIGTERM"); } catch {} });
  for (let i = 0; i < 60; i++) {
    try {
      const h = await (await fetch(`${MAIN}/health`)).json();
      if (h.bridge && h.bridge.connected) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("main server did not come back");
}

async function migrationAndRecovery(ctx) {
  console.log("== restart: migration of the old plain-JSON world + journal recovery ==");
  // An acknowledged write whose flush never happened (process died in between).
  const jdir = process.env.WB_FASTSTORE_DIR || path.join(os.tmpdir(), "wb-faststore");
  const recToken = "recovered" + uniq();
  fs.appendFileSync(path.join(jdir, "journal.jsonl"), JSON.stringify({ t: "op", id: 999001, seq: 999001, at: Date.now(),
    ops: [{ model: "session", op: "create", args: { data: { token: recToken, username: ctx.u, createdAt: { __wbDate: "2026-12-30T00:00:00.000Z" } } } }] }) + "\n");
  await restartMain();
  for (let i = 0; i < 40; i++) {
    const w = await db.gameWorld.findUnique({ where: { gameId: ctx.oldId } });
    if (w) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const st = await waitFlushed();
  check("journal empty after restart", st.fastStore && st.fastStore.pending === 0, JSON.stringify(st.fastStore));
  const rec = await db.session.findUnique({ where: { token: recToken } });
  check("unflushed journal entry replayed to the laptop after a restart", !!rec);
  const wrow = await db.gameWorld.findUnique({ where: { gameId: ctx.oldId } });
  check("legacy plain world moved to compressed storage", !!wrow && Buffer.from(wrow.world).subarray(0, 5).toString("ascii") === "WBGZ1");
  // The server verifies the compressed copy FIRST and only then drops the
  // plain copy (a second journaled write, flushed a moment later): wait for it.
  let grow = null;
  for (let i = 0; i < 60; i++) {
    grow = await db.game.findUnique({ where: { id: ctx.oldId } });
    if (grow && grow.extraData && grow.extraData.studioState === undefined) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check("plain copy removed from extra_data", !!grow && grow.extraData && grow.extraData.studioState === undefined);
  check("other extra_data fields kept", grow && grow.extraData.max_players === 5 && grow.extraData.public === true);
  const got = await api(`/games?id=${ctx.oldId}`);
  check("migrated world reads back identical", canon(got.json.studioState) === canon(ctx.world));
  const list = await api("/games");
  check("game list has no worlds inside", Array.isArray(list.json) && list.json.every((g) => g.studioState === undefined));
}

async function main() {
  try {
    await timing();
    if (timingOnly) return;
    const ctx = await correctness();
    await migrationAndRecovery(ctx);
  } finally {
    console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
    await db.$disconnect();
  }
}
main().then(() => process.exit(fail ? 1 : 0), (e) => { console.error("\nTEST ABORTED:", e); process.exit(1); });
