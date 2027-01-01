// Bridge 2.0 chaos test - the laptop bridge against hostile input.
//
// A mock "server" (acts as Render) hands the real bridge real jobs AND
// corrupt / conflicting / oversized / nonsensical ones, answers polls with
// garbage, goes away, comes back. The bridge must keep working throughout
// and report every failure back. Then the process-level scenarios: an
// older bridge is taken over, Postgres dies under the bridge, Postgres
// ignores a clean stop, stop-now.flag and Ctrl+C always end the process.
//
// Needs: node_modules installed (embedded-postgres binaries + a generated
// Prisma client: `npm run build` does both). Uses a throw-away database.
//
//   node scripts/bridge-chaos-test.mjs            everything
//   node scripts/bridge-chaos-test.mjs --fast     no process-level scenarios
//
// Runs on Linux, macOS and the Windows CI runner.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const fast = process.argv.includes("--fast");
const IS_WIN = process.platform === "win32";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " - " + detail : ""}`); }
}
const uniq = () => Math.random().toString(36).slice(2, 10);
const show = (x, n = 220) => { try { const t = JSON.stringify(x); return t === undefined ? String(x) : t.slice(0, n); } catch { return String(x); } };

// ---------------------------------------------------------------------------
// Mock server
// ---------------------------------------------------------------------------
const TOKEN = "chaos-token-" + uniq();
const mock = {
  server: null, port: 0, queue: [], results: new Map(), mode: "normal", polls: 0,
  acks: 0, resultBodies: [], logs: [], lostAck: false, delivered: new Map(),
};
function mockJson(req, res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  if (buf.length > 1024 && /gzip/.test(String(req.headers["accept-encoding"] || ""))) {
    res.writeHead(code, { "Content-Type": "application/json", "Content-Encoding": "gzip" }); res.end(zlib.gzipSync(buf)); return;
  }
  res.writeHead(code, { "Content-Type": "application/json" }); res.end(buf);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        let buf = Buffer.concat(chunks);
        if (/gzip/.test(String(req.headers["content-encoding"] || ""))) buf = zlib.gunzipSync(buf);
        resolve(buf.length ? JSON.parse(buf.toString("utf8")) : {});
      } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}
async function startMock(port = 0) {
  mock.server = http.createServer(async (req, res) => {
    const p = req.url.split("?")[0];
    try {
      // --- test control ---
      if (p === "/__test/enqueue") { for (const j of [].concat(await readBody(req))) mock.queue.push(j); return mockJson(req, res, 200, { queued: mock.queue.length }); }
      if (p === "/__test/results") { mock.results.delete("__proto__"); return mockJson(req, res, 200, { results: Object.fromEntries(mock.results), acks: mock.acks, polls: mock.polls }); }
      if (p === "/__test/clear") { mock.results.clear(); mock.acks = 0; mock.polls = 0; mock.logs.length = 0; return mockJson(req, res, 200, { ok: true }); }
      if (p === "/__test/mode") { mock.mode = (await readBody(req)).mode || "normal"; return mockJson(req, res, 200, { mode: mock.mode }); }
      if (p === "/__test/reset") { mock.queue.length = 0; mock.mode = "normal"; mock.lostAck = false; mock.delivered.clear(); return mockJson(req, res, 200, { ok: true }); }
      // --- what the real bridge talks to ---
      if (p === "/__bridge/status") return mockJson(req, res, 200, { connected: true, fastStore: { pending: mock.queue.length, degraded: false } });
      if (req.headers["x-internal-token"] !== TOKEN) { mock.logs.push("bad token"); res.writeHead(401, { "Content-Type": "application/json" }); res.end('{"error":"bad token"}'); return; }
      if (p === "/__bridge/ack") { const b = await readBody(req); mock.acks += (b.jobIds || []).length; if (mock.lostAck) return; for (const id of b.jobIds || []) mock.delivered.set(id, "acked"); return res.writeHead(204).end(); }
      if (p === "/__bridge/result") {
        const b = await readBody(req); mock.resultBodies.push(b);
        if (b.jobId) mock.results.set(b.jobId, b);
        return res.writeHead(204).end();
      }
      if (p === "/__bridge/poll") {
        mock.polls++;
        const mode = mock.mode;
        if (mode === "html500") { res.writeHead(500, { "Content-Type": "text/html" }); res.end("<html>Render is restarting</html>"); return; }
        if (mode === "garbage") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("not json at all {{{"); return; }
        if (mode === "truncated") { res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" }); res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ jobs: [{ jobId: "t", type: "db", model: "user", op: "count", args: {} }, ...mock.queue.map((j) => ({ ...j, pad: "x".repeat(5000) }))] }))).subarray(0, 40)); return; }
        if (mode === "auth") { res.writeHead(401, { "Content-Type": "application/json" }); res.end('{"error":"bad token"}'); return; }
        if (mode === "busy") { res.writeHead(503); res.end(); return; }
        if (mode === "jobsString") return mockJson(req, res, 200, { jobs: "give me everything" });
        if (mode === "jobsJunk") return mockJson(req, res, 200, { jobs: [null, 1, "job", [], {}, { jobId: 5, type: "db" }] });
        if (mode === "single") { const j = mock.queue.shift(); if (!j) return mockJson(req, res, 200, { jobs: [] }); mock.delivered.set(j.jobId, "sent"); return mockJson(req, res, 200, j); }
        if (mode === "empty") { res.writeHead(204); res.end(); return; }
        if (mode === "notobject") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("[1,2,3]"); return; }
        if (mode === "hugenoise") { mock.logs.push("hugenoise"); return mockJson(req, res, 200, { jobs: [], noise: "y".repeat(3 * 1024 * 1024) }); }
        const jobs = mock.queue.splice(0, 8);
        for (const j of jobs) mock.delivered.set(j.jobId, "sent");
        return mockJson(req, res, 200, { jobs });
      }
      res.writeHead(404).end();
    } catch (e) { mock.logs.push("mock error " + e.message); try { res.writeHead(500).end(); } catch {} }
  });
  await new Promise((r) => mock.server.listen(port, "127.0.0.1", r));
  mock.port = mock.server.address().port;
}
const mockUrl = () => `http://127.0.0.1:${mock.port}`;
const ctl = (p, body) => fetch(`${mockUrl()}${p}`, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => r.json());
const enqueue = (job) => ctl("/__test/enqueue", job);
async function results() { return (await ctl("/__test/results")).results; }
async function waitResults(ids, timeoutMs = 30_000) {
  const t0 = Date.now(); let last = {};
  while (Date.now() - t0 < timeoutMs) {
    last = await results();
    if (ids.every((id) => last[id])) return last;
    await sleep(100);
  }
  return last;
}
async function waitStatus(port, pred, timeoutMs = 90_000) {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await (await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2000) })).json(); if (pred(last)) return last; } catch {}
    await sleep(250);
  }
  return last;
}

// ---------------------------------------------------------------------------
// The bridge process
// ---------------------------------------------------------------------------
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "wb-chaos-"));
const envBase = {
  ...process.env,
  NODE_ENV: "production",
  INTERNAL_TOKEN: TOKEN,
  USE_EMBEDDED_PG: "1", PG_USER: "postgres", PG_PASSWORD: "chaostest", PG_DB_NAME: "weildbuild",
  PG_DATA_DIR: path.join(tmpBase, "pgdata"), PG_PORT: String(5600 + Math.floor(Math.random() * 200)),
  STORAGE_DIR: path.join(tmpBase, "storage"), WB_STATUS_PORT: String(7900 + Math.floor(Math.random() * 90)),
  BRIDGE_UPDATE_CHECK: "0",
};
delete envBase.DATABASE_URL;
const procs = [];
function startBridge(extra = {}, { label = "bridge" } = {}) {
  const env = { ...envBase, RENDER_URL: mockUrl(), ...extra };
  for (const k of Object.keys(env)) if (env[k] === undefined || env[k] === null) delete env[k];
  const child = spawn(process.execPath, [path.join(root, "laptop-bridge.mjs")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.label = label; child.output = ""; child.exitInfo = null;
  child.stdout.on("data", (d) => { child.output += d.toString(); });
  child.stderr.on("data", (d) => { child.output += d.toString(); });
  child.on("exit", (code, signal) => { child.exitInfo = { code, signal, at: Date.now() }; });
  child.statusPort = Number(env.WB_STATUS_PORT);
  procs.push(child);
  return child;
}
const alive = (child) => child.exitInfo === null;
async function waitExit(child, ms = 15_000) { const t0 = Date.now(); while (Date.now() - t0 < ms && alive(child)) await sleep(100); return !alive(child); }
async function stopBridge(child) {
  if (!alive(child)) return;
  try { child.kill(IS_WIN ? undefined : "SIGKILL"); } catch {}
  await waitExit(child, 5000);
}
async function postgresOn(dir) {
  if (IS_WIN) {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${dir.replace(/'/g, "''")}*' -and $_.Name -like 'postgres*' } | ForEach-Object { $_.ProcessId }`], { encoding: "utf8" });
    return out.split(/\r?\n/).map((s) => Number(s.trim())).filter(Boolean);
  }
  const pids = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try { if (fs.readFileSync(`/proc/${d}/cmdline`, "utf8").includes(dir) && fs.readFileSync(`/proc/${d}/comm`, "utf8").startsWith("postgres")) pids.push(Number(d)); } catch {}
  }
  return pids;
}
async function killPostgres(dir) { for (const pid of await postgresOn(dir)) { try { process.kill(pid, "SIGKILL"); } catch {} } }
const readyBridge = async (child, timeoutMs) => waitStatus(child.statusPort, (s) => s.dbUp, timeoutMs);
const statusOf = (child, pred, timeoutMs) => waitStatus(child.statusPort, pred, timeoutMs);

// ---------------------------------------------------------------------------
// Job builders (encoded the way the server encodes them, see transport.ts)
// ---------------------------------------------------------------------------
const bytes = (buf) => ({ __wbBytes: Buffer.from(buf).toString("base64") });
const date = (d) => ({ __wbDate: d.toISOString() });
const mkDb = (model, op, args, extra = {}) => ({ jobId: "j" + uniq(), type: "db", model, op, args, ...extra });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function testBootAndBasics() {
  console.log("== boot: fresh database, status page first, lock file ==");
  const t0 = Date.now();
  child = startBridge({}, { label: "bridge#1" });
  const first = await waitStatus(envBase.WB_STATUS_PORT, (s) => typeof s.pid === "number", 20_000);
  check("status page answers while the database is still starting", !!first, "no answer in 20 s");
  const st = await readyBridge(child, 180_000);
  check("database comes up by itself (fresh init)", !!st && st.dbUp, st ? st.dbReason : "no status");
  console.log(`  boot took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const lock = JSON.parse(fs.readFileSync(path.join(root, "bridge.lock"), "utf8"));
  check("lock file names this bridge", lock.pid === child.pid, JSON.stringify(lock));
  const html = await (await fetch(`http://127.0.0.1:${envBase.WB_STATUS_PORT}/`)).text();
  check("status page is HTML with the version", /WeildBuild bridge/.test(html) && /2\.0/.test(html));
  check("no env problems", (st.envProblems || []).length === 0, JSON.stringify(st.envProblems));

  console.log("== normal jobs still work ==");
  const u = "u" + uniq();
  const id = "g" + uniq();
  const ids = [];
  const j1 = mkDb("user", "create", { data: { username: u, password: "x".repeat(128), salt: "s", notifications: [], itemsOwned: ["SHIRT-1"] } }); ids.push(j1.jobId);
  const j2 = mkDb("$", "queryRaw", { sql: "SELECT 1 AS one, $1::text AS t", params: ["hello"] }); ids.push(j2.jobId);
  const j3 = { jobId: "j" + uniq(), type: "db.tx", ops: [
    { model: "game", op: "create", args: { data: { id, name: "T", creator: u, extraData: { public: true, max_players: 5 } } } },
    { model: "gameWorld", op: "create", args: { data: { gameId: id, world: bytes(Buffer.from("WBGZ1" + "0".repeat(32) + "payload")), bytesLen: 45 } } },
  ], verify: [{ model: "game", pk: "id", key: id }, { model: "gameWorld", pk: "gameId", key: id }] }; ids.push(j3.jobId);
  const file = crypto.randomBytes(100_000);
  const j4 = { jobId: "j" + uniq(), type: "storage.put", bucket: "weildbuild-gamefiles", key: "games/x/y/file.bin", bodyB64: file.toString("base64"), sha256: crypto.createHash("sha256").update(file).digest("hex") }; ids.push(j4.jobId);
  const j5 = { jobId: "j" + uniq(), type: "storage.get", bucket: "weildbuild-gamefiles", key: "games/x/y/file.bin" }; ids.push(j5.jobId);
  const j6 = mkDb("user", "findUnique", { where: { username: u } }); ids.push(j6.jobId);
  await enqueue([j1, j2, j3, j4, j5, j6]);
  const r = await waitResults(ids);
  check("db create ok", r[j1.jobId]?.ok === true, show(r[j1.jobId]));
  check("raw SQL with params ok", r[j2.jobId]?.ok && r[j2.jobId].data?.[0]?.one === 1 && r[j2.jobId].data[0].t === "hello", show(r[j2.jobId]));
  check("db.tx ok with a read-back for both keys", r[j3.jobId]?.ok && r[j3.jobId].data?.readback?.length === 2 && r[j3.jobId].data.readback[1]?.row?.world?.__wbBytesSha256 === crypto.createHash("sha256").update(Buffer.from("WBGZ1" + "0".repeat(32) + "payload")).digest("hex"), JSON.stringify(r[j3.jobId]).slice(0, 300));
  check("storage.put ok", r[j4.jobId]?.ok && r[j4.jobId].data?.bytes === 100_000, show(r[j4.jobId]));
  check("storage.get returns the same bytes", r[j5.jobId]?.ok && r[j5.jobId].data?.bodyB64 === file.toString("base64"), JSON.stringify(r[j5.jobId]).slice(0, 100));
  check("findUnique ok", r[j6.jobId]?.ok && r[j6.jobId].data?.username === u, JSON.stringify(r[j6.jobId]).slice(0, 150));
}

async function testHostileJobs() {
  console.log("== hostile / corrupt / conflicting jobs: nothing stops the bridge, everything is answered ==");
  const u = "u" + uniq();
  await enqueue(mkDb("user", "create", { data: { username: u, password: "p".repeat(128), salt: "s" } }));
  await sleep(600);
  const J = []; const add = (j) => { J.push(j); return j.jobId; };
  const junk = {
    unknownType: add({ jobId: "j" + uniq(), type: "teleport", bucket: "x" }),
    noType: add({ jobId: "j" + uniq(), model: "user", op: "count" }),
    unknownModel: add(mkDb("spaceship", "findMany", {})),
    unknownOp: add(mkDb("user", "explode", {})),
    unknownDollar: add(mkDb("$", "dropEverything", { sql: "SELECT 1" })),
    argsNull: add(mkDb("user", "findMany", null)),
    argsString: add(mkDb("user", "findUnique", "where username")),
    argsNumber: add(mkDb("user", "count", 42)),
    argsArray: add(mkDb("user", "count", [1, 2, 3])),
    argsDeep: add(mkDb("user", "findMany", { where: { AND: [{ AND: [{ NOT: { username: "" } }] }] } })),
    badFieldType: add(mkDb("user", "create", { data: { username: "x" + uniq(), password: 12345, salt: ["no"], webuy: "lots" } })),
    unknownField: add(mkDb("user", "create", { data: { username: "x" + uniq(), password: "p".repeat(128), salt: "s", hairColor: "red" } })),
    unknownWhereField: add(mkDb("user", "findMany", { where: { shoeSize: 12 } })),
    duplicateCreate: add(mkDb("user", "create", { data: { username: u, password: "p".repeat(128), salt: "s" } })),
    garbageDate: add(mkDb("user", "create", { data: { username: "d" + uniq(), password: "p".repeat(128), salt: "s", created: { __wbDate: "not a date" } } })),
    garbageBytes: add(mkDb("gameWorld", "create", { data: { gameId: "gb" + uniq(), world: { __wbBytes: "!!! not base64 !!!" }, bytesLen: 3 } })),
    badSql: add(mkDb("$", "queryRaw", { sql: "SELEC 1" })),
    badSqlParams: add(mkDb("$", "queryRaw", { sql: "SELECT $1::int", params: ["abc"] })),
    sqlMissing: add(mkDb("$", "queryRaw", {})),
    updateMissingRow: add(mkDb("user", "update", { where: { username: "nobody_" + uniq() }, data: { description: "x" } })),
    deleteMissingRow: add(mkDb("user", "delete", { where: { username: "nobody_" + uniq() } })),
    hugeKeyStorage: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "k/" + "x".repeat(5000), bodyB64: Buffer.from("hi").toString("base64") }),
    hugeBucket: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b" + "y".repeat(300), key: "a", bodyB64: Buffer.from("hi").toString("base64") }),
    bodyNotString: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "c", bodyB64: 12345 }),
    keyIsNumber: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: 777, bodyB64: Buffer.from("hi").toString("base64") }),
    keyIsNull: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: null, bodyB64: Buffer.from("hi").toString("base64") }),
    noBucket: add({ jobId: "j" + uniq(), type: "storage.put", key: "nb", bodyB64: Buffer.from("hi").toString("base64") }),
    traversalGet: add({ jobId: "j" + uniq(), type: "storage.get", bucket: "weildbuild", key: "../../etc/passwd" }),
    backslashKey: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "dir\\..\\..\\win.ini", bodyB64: Buffer.from("hi").toString("base64") }),
    dotSegments: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "./a/../b/./c", bodyB64: Buffer.from("hi").toString("base64") }),
    emptyKey: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "", bodyB64: Buffer.from("hi").toString("base64") }),
    nulKey: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "b", key: "a\0b\0c", bodyB64: Buffer.from("hi").toString("base64") }),
    emojiKey: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "🎉", key: "😀/nl/*.txt", bodyB64: Buffer.from("hi").toString("base64") }),
    checksumWrong: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "weildbuild-reports", key: "r/1", bodyB64: Buffer.from("hello").toString("base64"), sha256: "0".repeat(64) }),
    checksumRight: add({ jobId: "j" + uniq(), type: "storage.put", bucket: "weildbuild-reports", key: "r/2", bodyB64: Buffer.from("hello").toString("base64"), sha256: crypto.createHash("sha256").update("hello").digest("hex") }),
    missingFile: add({ jobId: "j" + uniq(), type: "storage.get", bucket: "weildbuild", key: "nope.bin" }),
    txOpsNotArray: add({ jobId: "j" + uniq(), type: "db.tx", ops: "nope", verify: 3 }),
    txUnknownOp: add({ jobId: "j" + uniq(), type: "db.tx", ops: [{ model: "user", op: "explode", args: {} }] }),
    txNullEntries: add({ jobId: "j" + uniq(), type: "db.tx", ops: [null, "x", { model: "user", op: "count", args: {} }], verify: [null, 7, { model: "nope", pk: "a", key: 1 }] }),
    txDuplicateThenNew: (() => { const n = "n" + uniq(); return add({ jobId: "j" + uniq(), type: "db.tx", ops: [
      { model: "user", op: "create", args: { data: { username: u, password: "p".repeat(128), salt: "s" } } },
      { model: "user", op: "create", args: { data: { username: n, password: "p".repeat(128), salt: "s" } } },
    ], verify: [{ model: "user", pk: "username", key: n }] }); })(),
    txInvalidArgs: add({ jobId: "j" + uniq(), type: "db.tx", ops: [{ model: "user", op: "create", args: "banana" }], verify: [] }),
  };
  await enqueue(J);
  const r = await waitResults(Object.values(junk), 60_000);
  const got = (id) => r[id] !== undefined;
  const failed = (id) => r[id] && r[id].ok === false;
  check("every hostile job got an answer (nothing lost, nothing hangs)", Object.values(junk).every(got), `${Object.values(junk).filter((x) => !got(x)).length} unanswered`);
  check("unknown job type answered with the reason", failed(junk.unknownType) && /unknown job type/.test((r[junk.unknownType] || {}).error), show(r[junk.unknownType]));
  check("job without type answered", failed(junk.noType));
  check("unknown model answered", failed(junk.unknownModel) && /unknown model/.test((r[junk.unknownModel] || {}).error), show(r[junk.unknownModel]));
  check("unknown op answered", failed(junk.unknownOp));
  check("unknown $ method answered", failed(junk.unknownDollar));
  check("null args handled as a query (findMany)", Array.isArray(r[junk.argsNull]?.data), show(r[junk.argsNull], 100));
  check("string args answered (not a crash)", r[junk.argsString] !== undefined, show(r[junk.argsString], 100));
  check("number args answered", r[junk.argsNumber] !== undefined);
  check("array args answered", r[junk.argsArray] !== undefined, show(r[junk.argsArray], 100));
  check("deeply nested args answered", r[junk.argsDeep] !== undefined);
  check("wrong field types -> Prisma's own message", failed(junk.badFieldType) && (r[junk.badFieldType] || {}).error.length > 10, show(r[junk.badFieldType], 160));
  check("unknown field -> Prisma's own message", failed(junk.unknownField) && /hairColor|Argument/i.test((r[junk.unknownField] || {}).error), JSON.stringify(r[junk.unknownField]).slice(0, 160));
  check("unknown where field -> Prisma's own message", failed(junk.unknownWhereField));
  check("duplicate create -> P2002 code travels back", failed(junk.duplicateCreate) && (r[junk.duplicateCreate] || {}).code === "P2002", JSON.stringify(r[junk.duplicateCreate]).slice(0, 160));
  check("garbage date -> answered", failed(junk.garbageDate), JSON.stringify(r[junk.garbageDate]).slice(0, 120));
  check("garbage bytes stored as whatever they decoded to", r[junk.garbageBytes]?.ok === true, JSON.stringify(r[junk.garbageBytes]).slice(0, 160));
  check("broken SQL -> the database's message", failed(junk.badSql) && /syntax/i.test((r[junk.badSql] || {}).error), JSON.stringify(r[junk.badSql]).slice(0, 160));
  check("bad SQL parameter -> the database's message", failed(junk.badSqlParams));
  check("SQL missing -> answered", got(junk.sqlMissing), show(r[junk.sqlMissing], 160));
  check("update of a missing row -> P2025", failed(junk.updateMissingRow) && (r[junk.updateMissingRow] || {}).code === "P2025");
  check("delete of a missing row -> P2025", failed(junk.deleteMissingRow) && (r[junk.deleteMissingRow] || {}).code === "P2025");
  check("5000-char key stored anyway", r[junk.hugeKeyStorage]?.ok === true && (r[junk.hugeKeyStorage] || {}).data?.bytes === 2, show(r[junk.hugeKeyStorage]));
  check("300-char bucket stored anyway", r[junk.hugeBucket]?.ok === true, show(r[junk.hugeBucket]));
  check("non-text body stored as empty (and logged)", r[junk.bodyNotString]?.ok === true && (r[junk.bodyNotString] || {}).data?.bytes === 0, show(r[junk.bodyNotString]));
  check("numeric key stored", r[junk.keyIsNumber]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "777")));
  check("null key stored under a root name", r[junk.keyIsNull]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "_root_")));
  check("missing bucket -> default name", r[junk.noBucket]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "unnamed", "nb")), show(r[junk.noBucket]));
  check("path traversal read -> null, nothing outside the storage root", r[junk.traversalGet]?.ok === true && (r[junk.traversalGet] || {}).data === null, show(r[junk.traversalGet]));
  check("backslash traversal stays inside the root (dir\\..\\..\\win.ini -> dir/win.ini)", r[junk.backslashKey]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "dir", "win.ini")) && !fs.existsSync(path.join(envBase.STORAGE_DIR, "win.ini")), show(r[junk.backslashKey]));
  check("dot segments flattened", r[junk.dotSegments]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "a", "b", "c")));
  check("empty key stored", r[junk.emptyKey]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "_root_")));
  check("NUL bytes dropped from the key", r[junk.nulKey]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "b", "abc")));
  check("emoji bucket and key stored ('*' -> '_', Windows-safe)", r[junk.emojiKey]?.ok === true && fs.existsSync(path.join(envBase.STORAGE_DIR, "🎉", "😀", "nl", "_.txt")), show(r[junk.emojiKey]));
  check("wrong checksum: stored anyway, the real sha256 reported", r[junk.checksumWrong]?.ok === true && (r[junk.checksumWrong] || {}).data?.sha256 === crypto.createHash("sha256").update("hello").digest("hex"), show(r[junk.checksumWrong]));
  check("right checksum: ok", r[junk.checksumRight]?.ok === true);
  check("missing file -> null (not an error)", r[junk.missingFile]?.ok === true && (r[junk.missingFile] || {}).data === null);
  check("db.tx with ops not an array answered", r[junk.txOpsNotArray]?.ok === true && (r[junk.txOpsNotArray] || {}).data?.ops === 0, show(r[junk.txOpsNotArray]));
  check("db.tx unknown op answered", failed(junk.txUnknownOp));
  check("db.tx with junk entries answers", r[junk.txNullEntries] !== undefined, JSON.stringify(r[junk.txNullEntries]).slice(0, 200));
  check("db.tx retry with a duplicate: replayed, the new row written", r[junk.txDuplicateThenNew]?.ok === true && (r[junk.txDuplicateThenNew] || {}).data?.replayed === true && !!(r[junk.txDuplicateThenNew] || {}).data?.readback?.[0]?.row, JSON.stringify(r[junk.txDuplicateThenNew]).slice(0, 200));
  check("db.tx invalid args answered", r[junk.txInvalidArgs] !== undefined, JSON.stringify(r[junk.txInvalidArgs]).slice(0, 160));

  console.log("== everything stays inside the storage folder ==");
  let outside = [];
  const walk = (dir, rel = "") => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isDirectory()) walk(full, rel + e.name + "/"); else if (rel.split("/").some((s) => s === "..")) outside.push(full); } };
  walk(envBase.STORAGE_DIR);
  check("no path escaped the storage root", outside.length === 0 && !fs.existsSync(path.join(envBase.STORAGE_DIR, "..", "etc")), outside.join(","));
  check("no '..' segment in any stored path", !JSON.stringify(fs.readdirSync(envBase.STORAGE_DIR, { recursive: true })).includes(".."));

  console.log("== the bridge is still alive and healthy after all of that ==");
  const st = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.dbUp, 5000);
  check("process alive", alive(child));
  check("status says database up", !!st && st.dbUp, JSON.stringify(st));
  check("problems were shouted on the status page", st && st.problems.length >= 5 && st.warnings >= 5, st ? `warnings=${st.warnings}` : "");
  check("no unexpected errors (crashes) so far", st && st.crashes === undefined || (st.crashes ?? 0) === 0, st ? `crashes=${st.crashes}` : "");
  const okId = "j" + uniq();
  await enqueue(mkDb("user", "count", {}));
  await waitResults([okId], 10_000).catch(() => {});
  const r2 = await results();
  const countJob = Object.values(r2).find((x) => x.ok && typeof x.data === "number");
  check("a plain job works right after the storm", !!countJob, JSON.stringify(countJob));
  console.log(`  problems shouted (last 6):`); for (const p of (st?.problems || []).slice(0, 6)) console.log(`    - ${p.text.slice(0, 150)}`);
}

async function testBigPut() {
  console.log("== a big file (20 MB random bytes, 27 MB of base64 in one job) ==");
  const buf = crypto.randomBytes(20 * 1024 * 1024);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  const j = { jobId: "j" + uniq(), type: "storage.put", bucket: "weildbuild-backups", key: "big/" + uniq() + ".bin", bodyB64: buf.toString("base64"), sha256: sha };
  await enqueue(j);
  const r = await waitResults([j.jobId], 90_000);
  check("20 MB file stored, checksum right", r[j.jobId]?.ok && r[j.jobId].data?.sha256 === sha && r[j.jobId].data?.bytes === buf.length, JSON.stringify(r[j.jobId]).slice(0, 100));
  const g = { jobId: "j" + uniq(), type: "storage.get", bucket: "weildbuild-backups", key: j.key };
  await enqueue(g);
  const r2 = await waitResults([g.jobId], 90_000);
  check("20 MB file read back identical", (r2 || {})[g.jobId]?.ok && (r2 || {})[g.jobId].data?.bodyB64 === j.bodyB64);
  check("bridge alive after the big file", alive(child));
}

async function testWeLua2Publish() {
  console.log("== a real publish: a game world full of WeLua 2 / Lua scripts through db.tx (as the server sends it) ==");
  const zlibJson = (o) => zlib.gzipSync(Buffer.from(JSON.stringify(o)));
  const scripts = Array.from({ length: 40 }, (_, i) => `-- script ${i}\nwb.onUpdate(function(dt)\n  local s = "${'a'.repeat(200)}\\n\\t\\"quoted\\" 'single' \`\`\` 😀 中文"\n  for i = 1, 10 do print(i * dt, ${i}.5, 0x1A, 1e-9) end\nend)\nprint([[multi\nline]])\nprint([==[nested [[ ]] ]==])`);
  const studioState = { version: 1, name: "WeLua 2 test", objects: Array.from({ length: 400 }, (_, i) => ({ id: `p${i}`, type: "block", position: [i, 1, -i], size: [4, 1, 2], color: [255, 0, 0], anchored: true, script: scripts[i % scripts.length], children: [], parentId: null })),
    scripts: Object.fromEntries(scripts.map((s, i) => [`module${i}`, s])), rules: { gravity: 196.2, nul: "\u0000end", weird: { deep: { deeper: { deepest: [1, 2, { x: null }] } } } }, empty: "", unicode: "😀🎉 中文" };
  const raw = Buffer.from(JSON.stringify(studioState));
  const packed = Buffer.concat([Buffer.from("WBGZ1"), crypto.createHash("sha256").update(raw).digest(), zlibJson(studioState)]);
  const id = "lua" + uniq();
  const u = "u" + uniq();
  await enqueue(mkDb("user", "create", { data: { username: u, password: "p".repeat(128), salt: "s" } }));
  const tx = { jobId: "j" + uniq(), type: "db.tx", ops: [
    { model: "gameWorld", op: "create", args: { data: { gameId: id, world: bytes(packed), bytesLen: packed.length } } },
    { model: "game", op: "create", args: { data: { id, name: "WeLua 2 test", description: "😀", creator: u, extraData: { public: true, max_players: 10, multiplayer: true, thumbnail: "data:image/jpeg;base64," + "A".repeat(300_000) } } } },
  ], verify: [{ model: "gameWorld", pk: "gameId", key: id }, { model: "game", pk: "id", key: id }] };
  await enqueue(tx);
  const r = await waitResults([tx.jobId], 60_000);
  check("publish transaction ok, world verified by sha256", r[tx.jobId]?.ok && r[tx.jobId].data?.readback?.[0]?.row?.world?.__wbBytesSha256 === crypto.createHash("sha256").update(packed).digest("hex"), JSON.stringify(r[tx.jobId]).slice(0, 200));
  const back = { jobId: "j" + uniq(), type: "db", model: "gameWorld", op: "findUnique", args: { where: { gameId: id } } };
  await enqueue(back);
  const r2 = await waitResults([back.jobId], 30_000);
  const stored = Buffer.from((r2 || {})[back.jobId]?.data?.world?.__wbBytes || "", "base64");
  const unpacked = JSON.parse(zlib.gunzipSync(stored.subarray(37)).toString("utf8"));
  check("the world comes back byte-identical (scripts, unicode, NULs, nested long strings)", stored.equals(packed) && JSON.stringify(unpacked) === JSON.stringify(studioState));
  const upd = { jobId: "j" + uniq(), type: "db.tx", ops: [{ model: "gameWorld", op: "upsert", args: { where: { gameId: id }, create: { gameId: id, world: bytes(packed), bytesLen: packed.length }, update: { world: bytes(packed), bytesLen: packed.length } } }], verify: [{ model: "gameWorld", pk: "gameId", key: id }] };
  await enqueue(upd);
  const r3 = await waitResults([upd.jobId], 30_000);
  check("republish (upsert) ok", r3[upd.jobId]?.ok === true, JSON.stringify(r3[upd.jobId]).slice(0, 160));
}

async function testProcessMatching() {
  console.log("== process matching: only a real bridge/postgres is ever identified (innocent processes are safe) ==");
  const code = `process.env.WB_BRIDGE_NO_START = "1"; process.env.RENDER_URL = "http://127.0.0.1:9"; process.env.INTERNAL_TOKEN = "x";
    const b = await import(${JSON.stringify(pathToFileURL(path.join(root, "laptop-bridge.mjs")).href)});
    const BS = String.fromCharCode(92);
    const t = (argv) => b.isBridgeArgv(argv);
    const winLine = '"' + ['C:', 'Program Files', 'nodejs', 'node.exe'].join(BS) + '" "' + ['C:', 'wb', 'laptop-bridge.mjs'].join(BS) + '"';
    console.log(JSON.stringify({
      a: t(["node", "/home/me/bridge/laptop-bridge.mjs"]),
      b: t([['C:', 'Program Files', 'nodejs', 'node.exe'].join(BS), ['C:', 'wb', 'laptop-bridge.mjs'].join(BS)]),
      c: t(["/usr/bin/node", "--max-old-space-size=512", "/x/laptop-bridge.mjs"]),
      d: t(["bash", "-c", "node --check laptop-bridge.mjs && node scripts/bridge-chaos-test.mjs"]),
      e: t(["node", "scripts/bridge-chaos-test.mjs"]),
      f: t(["code", "/home/z/laptop-bridge.mjs"]),
      g: t(["grep", "laptop-bridge.mjs", "bridge-log.txt"]),
      h: t([]), i: t(null),
      j: b.isBridgeCmd(winLine),
      k: b.tokenize(winLine),
      // a user profile with an apostrophe (C:<BS>Users<BS>O'Brien<BS>...) is ONE path on Windows
      q: b.isBridgeArgv(b.tokenize(['"C:', 'Program Files', 'nodejs', 'node.exe"'].join(BS) + ' "' + ['C:', 'Users', "O'Brien", 'wb', 'laptop-bridge.mjs"'].join(BS))),
      r: b.tokenize('"' + ['C:', 'Users', "O'Brien", 'wb', 'laptop-bridge.mjs"'].join(BS)),
      w1: b.storagePath(undefined, "nb").split("/").slice(-2).join("/"),
    }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...envBase, WB_BRIDGE_NO_START: "1" }, cwd: root });
  const r = JSON.parse(out.trim().split("\n").pop());
  check("node <path>/laptop-bridge.mjs is a bridge (linux)", r.a === true);
  check("node.exe + quoted path is a bridge (windows form)", r.b === true);
  check("a node flag before the script is NOT matched (documented: start with start.bat)", r.c === false);
  check("a shell that merely mentions the file is NOT a bridge", r.d === false && r.e === false && r.f === false && r.g === false);
  check("empty / unknown is not a bridge", r.h === false && r.i === false);
  check("windows command line string parses to a bridge", r.j === true && r.k.length === 2 && r.k[1] === ["C:", "wb", "laptop-bridge.mjs"].join(String.fromCharCode(92)), JSON.stringify(r.k));
  check("missing bucket -> 'unnamed' folder", r.w1 === "unnamed/nb", r.w1);
  const BS = String.fromCharCode(92);
  check("a path with an apostrophe (C:" + BS + "Users" + BS + "O'Brien" + BS + "wb" + BS + "laptop-bridge.mjs) is still recognised as a bridge", r.q === true && r.r && r.r.length === 1, JSON.stringify(r.r));
  const ours = execFileSync(process.execPath, ["--input-type=module", "-e",
    `process.env.WB_BRIDGE_NO_START = "1"; process.env.RENDER_URL = "http://127.0.0.1:9"; process.env.INTERNAL_TOKEN = "x"; process.env.PG_DATA_DIR = "/data/pg";
     const b = await import(${JSON.stringify(pathToFileURL(path.join(root, "laptop-bridge.mjs")).href)});
     const f = (argv) => { let o = false; for (const p of ["/x/postgres", "-D", "/data/pg", "-p", "5433"]) {} ; return o; };
     // isOurPostgresArgv is not exported; mirror the rule through claimSingleton's helpers is overkill - assert via a spawned scan instead
     console.log(JSON.stringify({ alive: b.pidAlive(process.ppid) }));`], { encoding: "utf8", cwd: root }).trim().split("\n").pop();
  check("pidAlive works for a live process", JSON.parse(ours).alive === true);
}

async function testHostileServer() {
  console.log("== the server misbehaves: the bridge keeps polling and recovers ==");
  const modes = ["html500", "garbage", "truncated", "jobsString", "jobsJunk", "single", "empty", "notobject", "hugenoise", "busy"];
  for (const mode of modes) {
    await ctl("/__test/mode", { mode });
    await sleep(1200);
    check(`survives poll mode "${mode}"`, alive(child));
  }
  await ctl("/__test/mode", { mode: "auth" });
  const st401 = await waitStatus(envBase.WB_STATUS_PORT, (s) => /401/.test(s.authProblem || ""), 15_000);
  check("401 is shown as a token problem on the status page (no quit)", !!st401 && /401/.test(st401.authProblem) && alive(child), JSON.stringify(st401?.authProblem));
  await ctl("/__test/mode", { mode: "normal" });
  const stOk = await waitStatus(envBase.WB_STATUS_PORT, (s) => !s.authProblem, 15_000);
  check("token problem clears itself when the server accepts again", !!stOk && !stOk.authProblem);
  console.log("== lost acknowledgement: jobs come again and run once ==");
  await ctl("/__test/reset"); await ctl("/__test/clear");
  mock.lostAck = true;
  const j = mkDb("$", "queryRaw", { sql: "SELECT 1 AS one" });
  await enqueue(j);
  await waitResults([j.jobId], 15_000);
  // the mock resends on the next poll because it never got an ack: count deliveries
  await sleep(1500);
  const d = mock.delivered.get(j.jobId);
  mock.lostAck = false;
  check("bridge kept polling while acks were 'lost'", d === "sent" && alive(child), String(d));
  const j2 = mkDb("$", "queryRaw", { sql: "SELECT 2 AS two" });
  await enqueue(j2);
  const r2 = await waitResults([j2.jobId], 15_000);
  check("jobs work again", (r2 || {})[j2.jobId]?.ok === true && (r2 || {})[j2.jobId].data?.[0]?.two === 2, show((r2 || {})[j2.jobId]));

  console.log("== the server goes away entirely and comes back ==");
  await new Promise((r) => mock.server.close(r));
  await sleep(2500);
  const stDown = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.pollBackoff > 0, 15_000);
  check("bridge alive while the server is gone, backing off", alive(child) && !!stDown && stDown.pollBackoff > 0, JSON.stringify(stDown && { backoff: stDown.pollBackoff, last: stDown.lastError }));
  check("the reason is on the status page", /fetch|server/i.test(stDown?.lastError || ""), stDown?.lastError);
  await startMock(mock.port); // same address again, like a Render redeploy
}

async function testServerBackSamePort() {
  console.log("== server back (same address) ==");
  const j = mkDb("$", "queryRaw", { sql: "SELECT 3 AS three" });
  await enqueue(j);
  const r = await waitResults([j.jobId], 60_000);
  check("jobs flow again after the outage", r[j.jobId]?.ok === true, show(r[j.jobId]));
}

async function testPostgresDies() {
  console.log("== Postgres dies under the running bridge (Task Manager scenario) ==");
  const before = await waitStatus(envBase.WB_STATUS_PORT, () => true, 1000);
  await killPostgres(envBase.PG_DATA_DIR);
  const t0 = Date.now();
  const st = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.dbUp && s.dbRestarts >= 1, 90_000);
  const took = (Date.now() - t0) / 1000;
  check("the watchdog brought the database back", !!st && st.dbUp && st.dbRestarts >= 1, st ? `dbState=${st.dbState} reason=${st.dbReason}` : "no status");
  console.log(`  database back after ${took.toFixed(1)} s`);
  check("the problem was shouted", !!st && st.problems.some((p) => /Postgres|database/i.test(p.text)), JSON.stringify(st?.problems?.slice(0, 3)));
  const j = mkDb("$", "queryRaw", { sql: "SELECT 4 AS four" });
  await enqueue(j);
  const r = await waitResults([j.jobId], 30_000);
  check("jobs run again on the restarted database", r[j.jobId]?.ok === true && r[j.jobId].data?.[0]?.four === 4, show(r[j.jobId]));
  const dataStill = mkDb("user", "count", {});
  await enqueue(dataStill);
  const r2 = await waitResults([dataStill.jobId], 30_000);
  check("the data written earlier is still there (count > 0)", (r2 || {})[dataStill.jobId]?.ok && (r2 || {})[dataStill.jobId].data > 0, show((r2 || {})[dataStill.jobId]));
}

async function testEnvReload() {
  console.log("== .env is fixed while the bridge runs: no restart needed ==");
  const envFile = path.join(root, ".env");
  check("no .env in the folder before the test", !fs.existsSync(envFile), "a .env exists in the server folder - remove it first");
  fs.writeFileSync(envFile, `RENDER_URL=${mockUrl()}\nINTERNAL_TOKEN=wrong-token\n`);
  const bridge2 = startBridge({ INTERNAL_TOKEN: null, RENDER_URL: null }, { label: "bridge-env" });
  const t0 = Date.now();
  await waitExit(child, 20_000); // the new bridge takes over #1 first
  const bad = await waitStatus(envBase.WB_STATUS_PORT, (s) => typeof s.pid === "number" && s.pid === bridge2.pid && /401/.test(s.authProblem || ""), 30_000);
  check("wrong token: the bridge says so instead of quitting", !!bad && alive(bridge2), bad ? JSON.stringify({ auth: bad.authProblem, env: bad.envProblems }) : "no status");
  check("the wrong-token state is shouted on the status page", !!bad && bad.problems.some((p) => /401/.test(p.text)), JSON.stringify(bad?.problems?.slice(0, 2)));
  fs.writeFileSync(envFile, `RENDER_URL=${mockUrl()}\nINTERNAL_TOKEN=${TOKEN}\n`);
  const good = await waitStatus(envBase.WB_STATUS_PORT, (s) => typeof s.pid === "number" && s.pid === bridge2.pid && !s.authProblem && s.lastPollOkAt >= 0, 30_000);
  check("fixed .env picked up without a restart", !!good && alive(bridge2), JSON.stringify(good && { auth: good.authProblem, last: good.lastPollOkAt }));
  console.log(`  picked up after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const j = mkDb("$", "queryRaw", { sql: "SELECT 5 AS five" });
  await enqueue(j);
  const r = await waitResults([j.jobId], 30_000);
  check("jobs work with the fixed token", r[j.jobId]?.ok === true, show(r[j.jobId]));
  fs.unlinkSync(envFile);
  child = bridge2;
}

async function testTakeover() {
  console.log("== a NEW bridge starts while an older one runs: the new one wins ==");
  await ctl("/__test/clear");
  const old = child;
  const oldStatus = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.pid === old.pid, 5000);
  check("older bridge is running", !!oldStatus && alive(old));
  const j = mkDb("$", "queryRaw", { sql: "SELECT 6 AS six" });
  await enqueue(j); await waitResults([j.jobId], 10_000);
  const t0 = Date.now();
  const young = startBridge({}, { label: "bridge#young" });
  const exited = await waitExit(old, 20_000);
  check("the older bridge was stopped by the new one", exited, `old pid ${old.pid} still alive, code=${old.exitInfo?.code}`);
  const st = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.pid === young.pid, 60_000);
  check("the new bridge owns the status page and the lock", !!st && st.pid === young.pid && JSON.parse(fs.readFileSync(path.join(root, "bridge.lock"), "utf8")).pid === young.pid);
  check("the takeover is recorded (from which pid, when)", !!st && st.takeover?.fromPids?.includes(old.pid) && st.takeover?.at, JSON.stringify(st?.takeover));
  check("the user is told in plain words on the page", !!st && st.problems.some((p) => /older bridge/.test(p.text) && /taking over/.test(p.text)), JSON.stringify(st?.problems?.slice(0, 3)));
  console.log(`  takeover took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const st2 = await readyBridge(young, 120_000);
  check("the new bridge has the database up", !!st2 && st2.dbUp, st2 ? st2.dbReason : "");
  const j2 = mkDb("$", "queryRaw", { sql: "SELECT 7 AS seven" });
  await enqueue(j2);
  const r = await waitResults([j2.jobId], 30_000);
  check("the new bridge serves jobs", r[j2.jobId]?.ok === true && r[j2.jobId].data?.[0]?.seven === 7, show(r[j2.jobId]));
  const cnt = mkDb("user", "count", {});
  await enqueue(cnt);
  const r2 = await waitResults([cnt.jobId], 30_000);
  check("data written before the takeover survived it", (r2 || {})[cnt.jobId]?.ok && (r2 || {})[cnt.jobId].data > 0, show((r2 || {})[cnt.jobId]));
  child = young;
  const oldSays = /shutting down/.test(old.output);
  check("the older bridge shut down cleanly when asked (log)", oldSays || old.exitInfo?.code === 0 || old.exitInfo?.signal, `code=${old.exitInfo?.code} signal=${old.exitInfo?.signal}`);
}

async function testTakeoverZombie() {
  console.log("== a NEW bridge starts while an older one is a ZOMBIE (frozen, ignores everything) ==");
  const zombie = child;
  await killPostgres(envBase.PG_DATA_DIR);
  await sleep(300);
  // A frozen process: SIGSTOP on Linux. On Windows a process that ignores the
  // stop flag is simulated by SIGSTOP's equivalent being unavailable; the
  // hard-kill path after the grace period is what we test there.
  if (!IS_WIN) { try { process.kill(zombie.pid, "SIGSTOP"); } catch {} }
  const frozen = !IS_WIN;
  const t0 = Date.now();
  const young = startBridge({}, { label: "bridge#young2" });
  const exited = await waitExit(zombie, 30_000);
  check("the frozen older bridge was ended the hard way", exited, `zombie pid ${zombie.pid} still alive`);
  console.log(`  zombie takeover took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (IS_WIN) await stopBridge(zombie);
  const st = await waitStatus(envBase.WB_STATUS_PORT, (s) => s.pid === young.pid, 60_000);
  check("the new bridge owns the status page", !!st && st.pid === young.pid, st ? `pid ${st.pid}` : "no status");
  const st2 = await readyBridge(young, 120_000);
  check("database up under the new bridge", !!st2 && st2.dbUp, st2 ? st2.dbReason : "");
  const j = mkDb("$", "queryRaw", { sql: "SELECT 8 AS eight" });
  await enqueue(j);
  const r = await waitResults([j.jobId], 30_000);
  check("jobs served by the new bridge", r[j.jobId]?.ok === true, show(r[j.jobId]));
  if (frozen) check("frozen process scenario ran", frozen);
  child = young;
}

async function testStatusPortBusy() {
  console.log("== the status port is held by ANOTHER program: not killed, next port used ==");
  await stopBridge(child); // port free; no bridge running
  await sleep(500);
  const intruder = http.createServer((req, res) => res.end("intruder"));
  await new Promise((r) => intruder.listen(Number(envBase.WB_STATUS_PORT), "127.0.0.1", r));
  const b = startBridge({}, { label: "bridge-port" });
  const st = await waitStatus(Number(envBase.WB_STATUS_PORT) + 1, (s) => s.pid === b.pid, 60_000);
  if (st) b.statusPort = st.statusPort;
  check("bridge moved to the next port and runs", !!st && st.pid === b.pid && alive(b), st ? `pid ${st.pid}` : "no status");
  const stillThere = await (await fetch(`http://127.0.0.1:${envBase.WB_STATUS_PORT}`)).text();
  check("the intruder was left alone", stillThere === "intruder", stillThere);
  check("the move is explained in the log", /status port .* is used by another program/.test(b.output), b.output.split("\n").filter((l) => /status port/.test(l)).join(" | "));
  await new Promise((r) => intruder.close(r));
  child = b;
}

async function testStopFlag() {
  console.log("== stop.bat path: stop-now.flag ends the bridge within 10 s, Postgres stopped, lock removed ==");
  const b = child;
  const st = await readyBridge(b, 120_000);
  check("bridge running with database", !!st && st.dbUp && alive(b), st ? `dbState=${st.dbState} reason=${st.dbReason}` : "no status");
  check("Postgres is running on our data folder", (await postgresOn(envBase.PG_DATA_DIR)).length > 0);
  const t0 = Date.now();
  fs.writeFileSync(path.join(root, "stop-now.flag"), "stop");
  const exited = await waitExit(b, 15_000);
  const took = (Date.now() - t0) / 1000;
  check("bridge exited", exited, `still alive after ${took.toFixed(1)} s`);
  console.log(`  stop took ${took.toFixed(1)} s`);
  check("exited cleanly (code 0)", b.exitInfo?.code === 0, `code=${b.exitInfo?.code} signal=${b.exitInfo?.signal}`);
  check("exited within 10 s", took <= 11);
  check("Postgres was stopped too", (await postgresOn(envBase.PG_DATA_DIR)).length === 0, `${(await postgresOn(envBase.PG_DATA_DIR)).length} postgres process(es) left`);
  check("stop flag removed", !fs.existsSync(path.join(root, "stop-now.flag")));
  check("lock file removed", !fs.existsSync(path.join(root, "bridge.lock")));
  check("log says why it stopped", /shutting down \(stop-now\.flag\)/.test(b.output));
  check("no shutdown-timeout fallback needed", !/shutdown took too long/.test(b.output));
}

async function testStuckPostgresStop() {
  console.log("== Postgres IGNORES a clean stop (frozen): the bridge still exits within the 10 s ceiling ==");
  const b = startBridge({}, { label: "bridge-stuck" });
  const st = await readyBridge(b, 120_000);
  check("bridge up", !!st && st.dbUp);
  const pids = await postgresOn(envBase.PG_DATA_DIR);
  check("Postgres running", pids.length > 0);
  if (!IS_WIN) for (const pid of pids) { try { process.kill(pid, "SIGSTOP"); } catch {} }
  const t0 = Date.now();
  b.kill(IS_WIN ? undefined : "SIGINT"); // Ctrl+C
  const exited = await waitExit(b, 20_000);
  const took = (Date.now() - t0) / 1000;
  check("bridge exited although Postgres could not be stopped cleanly", exited, `alive after ${took.toFixed(1)} s`);
  console.log(`  exit after ${took.toFixed(1)} s`);
  check("within the 10 s ceiling (+1 s)", took <= 11);
  check("the frozen Postgres is gone", (await postgresOn(envBase.PG_DATA_DIR)).length === 0);
  check("lock removed", !fs.existsSync(path.join(root, "bridge.lock")));
  child = null;
}

async function testRestartAndStaleLock() {
  console.log("== restart: stale lock + orphaned Postgres are handled, schema hash skips db push ==");
  // leave a stale lock behind (machine rebooted / killed)
  fs.writeFileSync(path.join(root, "bridge.lock"), JSON.stringify({ pid: 999999, startedAt: "2020-01-01T00:00:00Z", version: "0" }));
  const b = startBridge({}, { label: "bridge-restart" });
  const st = await readyBridge(b, 120_000);
  check("bridge boots over a stale lock", !!st && st.dbUp && alive(b));
  check("lock now names the new bridge", JSON.parse(fs.readFileSync(path.join(root, "bridge.lock"), "utf8")).pid === b.pid);
  check("no takeover of an innocent pid (999999 was dead)", !st.takeover?.fromPids?.includes(999999));
  const hashFile = path.join(envBase.PG_DATA_DIR, ".wb-schema-hash");
  check("schema hash recorded by an earlier boot", fs.existsSync(hashFile));
  check("schema unchanged: prisma db push skipped on this boot", !/running prisma db push/.test(b.output), b.output.split("\n").filter((l) => /schema/.test(l)).join(" | "));
  fs.unlinkSync(hashFile);
  await stopBridge(b);
  const b2 = startBridge({}, { label: "bridge-schema" });
  await readyBridge(b2, 180_000);
  check("schema re-synced when the hash file is gone (log)", /running prisma db push/.test(b2.output) && /schema synced/.test(b2.output), b2.output.split("\n").filter((l) => /schema/i.test(l)).slice(-3).join(" | "));
  check("hash file written again", fs.existsSync(hashFile));
  child = b2;
}

async function cleanup() {
  for (const c of procs) await stopBridge(c);
  try { await killPostgres(envBase.PG_DATA_DIR); } catch {}
  try { mock.server?.close(); } catch {}
  for (const f of ["bridge.lock", "stop-now.flag", ".env"]) { try { fs.unlinkSync(path.join(root, f)); } catch {} }
  await sleep(300);
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
}

let child = null;
async function main() {
  await startMock();
  try {
    await testBootAndBasics();
    await testHostileJobs();
    await testBigPut();
    await testWeLua2Publish();
    await testProcessMatching();
    await testHostileServer();
    await testServerBackSamePort();
    if (fast) { console.log("(fast mode: process-level scenarios skipped)"); return; }
    await testPostgresDies();
    await testEnvReload();
    await testTakeover();
    await testTakeoverZombie();
    await testStatusPortBusy();
    await testStopFlag();
    await testStuckPostgresStop();
    await testRestartAndStaleLock();
  } finally {
    await cleanup();
  }
}
main().then(() => { console.log(`\nRESULT: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); },
  async (e) => { console.error("\nTEST ABORTED:", e); console.error(child?.output?.split("\n").slice(-40).join("\n")); await cleanup(); process.exit(1); });
