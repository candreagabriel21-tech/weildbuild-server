// Bridge end-to-end test: the server in bridge mode + the REAL laptop worker (bridge/laptop/main.mjs)
// with its own embedded Postgres, talking over HTTP exactly as on Render <-> a computer.
// Run: npm run test:bridge

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { io, type Socket } from "socket.io-client";
import { createApp, type App } from "../../src/main";

const results: Array<{ name: string; ok: boolean }> = [];
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL ${name}: ${e instanceof Error ? e.stack : e}`);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let base = "";
async function api(p: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api${p}`, {
    method: opts.method || "GET",
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.token ? { "x-session-token": opts.token } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
function connect(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ["websocket"], forceNew: true, reconnection: false });
    s.on("ready", () => resolve(s));
    s.on("connect_error", reject);
    setTimeout(() => reject(new Error("socket timeout")), 10_000);
  });
}
function next(s: Socket, event: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), 8_000);
    s.once(event, (p) => { clearTimeout(t); resolve(p); });
  });
}

async function main(): Promise<void> {
  const token = "bridge-test-token";
  const root = path.resolve(__dirname, "../..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bridge-"));
  const pgPort = await freePort();
  const statusPort = await freePort();

  process.env.WB_ENV = "test";
  process.env.AUTH_SECRET = "bridge-secret-bridge-secret-bridge-secret";
  process.env.USE_BRIDGE = "1";
  process.env.INTERNAL_TOKEN = token;
  process.env.BRIDGE_CONNECTED_WINDOW_MS = "5000";
  process.env.BRIDGE_POLL_HOLD_MS = "2000";
  process.env.WB_STORAGE_DIR = path.join(tmp, "server-storage");

  let app: App | null = null;
  let laptop: ChildProcess | null = null;
  const laptopEnv = {
    ...process.env,
    RENDER_URL: "", // set after the server listens
    INTERNAL_TOKEN: token,
    STORAGE_DIR: path.join(tmp, "laptop-storage"),
    PG_DATA_DIR: path.join(tmp, "pgdata"),
    PG_PORT: String(pgPort),
    PG_PASSWORD: "laptop-pw",
    WB_STATUS_PORT: String(statusPort),
    WB_BACKUP_HOUR: "",
    BRIDGE_UPDATE_CHECK: "0",
    BRIDGE_POLL_HOLD_MS: "2000",
    USE_BRIDGE: "",
    AUTH_SECRET: "",
    DATABASE_URL: "",
  };
  const laptopLog: string[] = [];
  const startLaptop = (): ChildProcess => {
    const child = spawn(process.execPath, [path.join(root, "bridge/laptop/main.mjs")], { cwd: root, env: laptopEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", (d) => laptopLog.push(String(d)));
    child.stderr!.on("data", (d) => laptopLog.push(String(d)));
    child.on("exit", (code) => laptopLog.push(`[laptop exited ${code}]`));
    return child;
  };
  const waitConnected = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = await (await fetch(`${base}/__bridge/status`)).json();
      if (s.connected) return;
      await sleep(300);
    }
    throw new Error("laptop never connected");
  };

  try {
    app = await createApp();
    await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    laptopEnv.RENDER_URL = base;

    await step("health answers while no computer is connected (bridge offline, never a hang)", async () => {
      const h = await (await fetch(`${base}/health`)).json();
      assert.equal(h.status, "ok");
      assert.equal(h.db, "bridge");
      assert.equal(h.bridge.connected, false);
    });

    await step("writes fail fast with bridge_offline (503) instead of pretending", async () => {
      const r = await api("/auth", { method: "POST", body: { action: "register", username: "alice", password: "password1" } });
      assert.equal(r.status, 503);
      assert.equal(r.json.code, "bridge_offline");
    });

    laptop = startLaptop();
    await step("the laptop worker boots Postgres, applies the schema and connects", async () => {
      await waitConnected(40_000);
      const st = await (await fetch(`http://127.0.0.1:${statusPort}/status.json`)).json();
      assert.equal(st.database, "ok");
      assert.equal(st.serverReachable, true);
    });

    let alice = "", bob = "";
    let sa: Socket | null = null, sb: Socket | null = null;
    await step("register + login + bootstrap travel through the bridge", async () => {
      const a = await api("/auth", { method: "POST", body: { action: "register", username: "alice", password: "password1" } });
      assert.equal(a.status, 201);
      alice = a.json.sessionToken;
      const b = await api("/auth", { method: "POST", body: { action: "register", username: "bob", password: "password1" } });
      bob = b.json.sessionToken;
      const login = await api("/auth", { method: "POST", body: { action: "login", username: "alice", password: "password1" } });
      assert.equal(login.status, 200);
      const boot = await api("/bootstrap", { token: alice });
      assert.equal(boot.status, 200);
      assert.equal(boot.json.user.username, "alice");
      assert.ok(boot.json.items.length >= 30, "catalog seeded through the bridge");
    });

    await step("social pushes work through the bridge (unfriend seen instantly)", async () => {
      sa = await connect(alice);
      sb = await connect(bob);
      await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      await api("/friends", { method: "POST", token: bob, body: { action: "accept", from: "alice" } });
      const got = next(sb!, "social:update");
      await api("/friends", { method: "POST", token: alice, body: { action: "remove", friend: "bob" } });
      assert.equal((await got).kind, "remove");
    });

    let gameId = "";
    await step("a published world round-trips through the bridge (dates, bytea, arrays intact)", async () => {
      const studioState = { objects: Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, position: { x: i, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 } })), worldSettings: { gravity: -35 } };
      const r = await api("/games", { method: "POST", token: alice, body: { name: "Bridge World", max_players: 5, studioState } });
      assert.equal(r.status, 201);
      gameId = r.json.id;
      assert.deepEqual(r.json.studioState, studioState);
      const one = await api(`/games?id=${gameId}`);
      assert.deepEqual(one.json.studioState, studioState);
      assert.equal(typeof one.json.created, "string");
      assert.ok(!Number.isNaN(Date.parse(one.json.created)), "timestamps come back as ISO strings");
    });

    await step("a room join works and rooms never touch the database", async () => {
      const j = await api("/instances/join", { method: "POST", token: alice, body: { gameId } });
      assert.equal(j.status, 200);
      const joined = next(sa!, "room:joined");
      sa!.emit("room:join", { roomId: j.json.roomId });
      assert.equal((await joined).isAuthority, true);
      sa!.emit("room:leave");
    });

    await step("files (backup) are written on the computer", async () => {
      const r = await api("/admin/backup", { method: "POST", token: alice, body: {} });
      assert.equal(r.status, 403, "only admins may trigger backups");
      // promote alice directly through the job path, then retry
      await app!.services.db.query("UPDATE users SET admin_role = 'admin' WHERE username = 'alice'");
      app!.services.cache.clear();
      const ok = await api("/admin/backup", { method: "POST", token: alice, body: {} });
      assert.equal(ok.status, 200);
      assert.ok(fs.existsSync(path.join(laptopEnv.STORAGE_DIR, ...ok.json.file.split("/"))), "backup file exists on the computer");
    });

    await step("wrong INTERNAL_TOKEN is rejected", async () => {
      const r = await fetch(`${base}/__bridge/poll`, { headers: { "x-internal-token": "wrong" } });
      assert.equal(r.status, 401);
    });

    await step("when the computer goes offline, reads that are not cached fail clearly; health stays up; recovery is automatic", async () => {
      laptop!.kill();
      let h: any = null;
      for (let i = 0; i < 20; i++) {
        await sleep(1_000);
        h = await (await fetch(`${base}/health`)).json();
        if (h.bridge.connected === false) break;
      }
      assert.equal(h.status, "ok", "health never depends on the computer");
      assert.equal(h.bridge.connected, false, `the computer is reported offline shortly after it stops (laptop exit ${laptop!.exitCode}/${laptop!.signalCode}, bridge ${JSON.stringify(h.bridge)})`);
      const r = await api("/auth", { method: "POST", body: { action: "register", username: "carol", password: "password1" } });
      assert.equal(r.status, 503);
      assert.equal(r.json.code, "bridge_offline");
      laptop = startLaptop();
      await waitConnected(40_000);
      const again = await api("/auth", { method: "POST", body: { action: "register", username: "carol", password: "password1" } });
      assert.equal(again.status, 201);
      const list = await api("/games");
      assert.equal(list.json.length, 1, "games are back after the computer returns");
      const gone = await api(`/games?id=${gameId}`);
      assert.equal(gone.status, 200);
    });

    sa?.disconnect();
    sb?.disconnect();
  } finally {
    laptop?.kill();
    await app?.close();
    await sleep(500);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  if (failed) console.log("--- laptop log ---\n" + laptopLog.join(""));
  console.log(`\n${results.length - failed}/${results.length} bridge e2e steps passed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
