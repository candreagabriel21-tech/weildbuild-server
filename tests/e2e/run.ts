// End-to-end test: a real Postgres + the real server, driven over HTTP and Socket.IO.
// Run: npm run test:e2e

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { io, type Socket } from "socket.io-client";
import { createApp, type App } from "../../src/main";
import { restoreBackup } from "../../bridge/laptop/backup.mjs";

const PG_PORT = 54399;
const results: Array<{ name: string; ok: boolean; error?: string }> = [];

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e instanceof Error ? e.message : String(e) });
    console.log(`  FAIL ${name}: ${e instanceof Error ? e.stack : e}`);
  }
}

let base = "";
async function api(p: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api${p}`, {
    method: opts.method || "GET",
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.token ? { "x-session-token": opts.token } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function connect(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ["websocket"], forceNew: true, reconnection: false });
    s.on("ready", () => resolve(s));
    s.on("connect_error", (e) => reject(e));
    setTimeout(() => reject(new Error("socket connect timeout")), 10_000);
  });
}

function next(s: Socket, event: string, timeoutMs = 5_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    s.once(event, (p) => {
      clearTimeout(t);
      resolve(p);
    });
  });
}

async function main(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-"));
  const eps = new EmbeddedPostgres({ databaseDir: path.join(tmp, "pg"), port: PG_PORT, user: "postgres", password: "pw", persistent: false, initdbFlags: [], postgresFlags: ["-c", "listen_addresses=127.0.0.1"], onLog: () => {}, onError: () => {} });
  await eps.initialise();
  await eps.start();
  await eps.createDatabase("weildbuild");

  process.env.WB_ENV = "test";
  process.env.AUTH_SECRET = "e2e-secret-e2e-secret-e2e-secret-e2e-secret";
  process.env.DATABASE_URL = `postgresql://postgres:pw@127.0.0.1:${PG_PORT}/weildbuild`;
  process.env.ADMIN_USERNAME = "ops";
  process.env.ADMIN_PASSWORD = "ops-password-1";
  process.env.WB_STORAGE_DIR = path.join(tmp, "storage");
  delete process.env.USE_BRIDGE;
  delete process.env.INTERNAL_TOKEN;

  let app: App | null = null;
  try {
    app = await createApp();
    await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
    const port = (app.server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
    await new Promise((r) => setTimeout(r, 300)); // let boot seeding finish

    let alice = "", bob = "", ops = "";
    let aliceUser: any, bobUser: any;
    let aliceSocket: Socket | null = null, bobSocket: Socket | null = null, opsSocket: Socket | null = null;

    await step("health + version report the service", async () => {
      const h = await (await fetch(`${base}/health`)).json();
      assert.equal(h.status, "ok");
      assert.equal(h.db, "direct");
      const v = await (await fetch(`${base}/version`)).json();
      assert.equal(v.service, "weildbuild");
      assert.equal(v.env, "test");
    });

    await step("register alice and bob; admin account was seeded at boot", async () => {
      const a = await api("/auth", { method: "POST", body: { action: "register", username: "alice", password: "password1" } });
      assert.equal(a.status, 201);
      alice = a.json.sessionToken;
      aliceUser = a.json.user;
      assert.equal(aliceUser.password, undefined, "password hash never leaves the server");
      assert.ok(aliceUser.items_owned.length >= 20, "starter wardrobe granted");
      const b = await api("/auth", { method: "POST", body: { action: "register", username: "bob", password: "password1" } });
      assert.equal(b.status, 201);
      bob = b.json.sessionToken;
      bobUser = b.json.user;
      const o = await api("/auth", { method: "POST", body: { action: "login", username: "ops", password: "ops-password-1" } });
      assert.equal(o.status, 200);
      ops = o.json.sessionToken;
      assert.equal(o.json.user.admin_role, "top_admin");
    });

    await step("auth rules: duplicates, wrong password, weak input", async () => {
      const dup = await api("/auth", { method: "POST", body: { action: "register", username: "ALICE", password: "password1" } });
      assert.equal(dup.status, 409);
      assert.equal(dup.json.code, "username_taken");
      const wrong = await api("/auth", { method: "POST", body: { action: "login", username: "alice", password: "nope" } });
      assert.equal(wrong.status, 401);
      const weak = await api("/auth", { method: "POST", body: { action: "register", username: "x", password: "123" } });
      assert.equal(weak.status, 400);
      assert.equal(weak.json.code, "invalid_body");
      const reserved = await api("/auth", { method: "POST", body: { action: "register", username: "admin", password: "password1" } });
      assert.equal(reserved.json.code, "reserved_username");
    });

    await step("guest sessions work without an account and may not publish", async () => {
      const g = await api("/auth", { method: "POST", body: { action: "guest", number: "424242" } });
      assert.equal(g.status, 200);
      assert.equal(g.json.user.username, "Guest-424242");
      assert.equal(g.json.user.is_guest, true);
      const pub = await api("/games", { method: "POST", token: g.json.sessionToken, body: { name: "g" } });
      assert.equal(pub.status, 403);
      assert.equal(pub.json.code, "guest_restricted");
    });

    await step("bootstrap returns version gate, user, games, items, inbox in one call", async () => {
      const r = await api("/bootstrap", { token: alice });
      assert.equal(r.status, 200);
      assert.equal(r.json.authenticated, true);
      assert.equal(r.json.user.username, "alice");
      assert.ok(Array.isArray(r.json.games));
      assert.ok(r.json.items.length >= 30, "item catalog seeded");
      assert.equal(r.json.versionGate.latest.length > 0, true);
    });

    await step("profile update: allowed fields stick, forbidden fields are dropped", async () => {
      const r = await api("/users", { method: "PUT", token: alice, body: { description: "builder <b>of</b> things", admin_role: "top_admin", webuy: 99999 } });
      assert.equal(r.status, 200);
      assert.equal(r.json.user.description, "builder of things");
      assert.equal(r.json.user.admin_role, "none");
      assert.equal(r.json.user.webuy, 20);
      const me = await api("/users?username=alice", { token: alice });
      assert.equal(me.json.description, "builder of things");
      assert.equal(me.json.password, undefined);
    });

    await step("GET /users without a username returns the signed-in user's own profile (client boot)", async () => {
      const own = await api("/users", { token: alice });
      assert.equal(own.status, 200);
      assert.equal(own.json.username, "alice");
      const guest = await api("/auth", { method: "POST", body: { action: "guest", number: "424243" } });
      const guestOwn = await api("/users", { token: guest.json.sessionToken });
      assert.equal(guestOwn.status, 200);
      assert.equal(guestOwn.json.username, guest.json.user.username);
      assert.equal(guestOwn.json.is_guest, true);
      const anon = await api("/users");
      assert.equal(anon.status, 401);
    });

    await step("friend request is pushed to bob's open socket instantly", async () => {
      bobSocket = await connect(bob);
      const got = next(bobSocket, "social:update");
      const r = await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      assert.equal(r.status, 200);
      const ev = await got;
      assert.equal(ev.kind, "request");
      assert.equal(ev.other, "alice");
      assert.deepEqual(ev.relationship.friend_requests, ["alice"]);
    });

    await step("accept is pushed back to alice instantly", async () => {
      aliceSocket = await connect(alice);
      const got = next(aliceSocket, "social:update");
      const r = await api("/friends", { method: "POST", token: bob, body: { action: "accept", from: "alice" } });
      assert.equal(r.status, 200);
      const ev = await got;
      assert.equal(ev.kind, "accept");
      assert.deepEqual(ev.relationship.friends, ["bob"]);
      assert.deepEqual((await api("/friends?username=bob", { token: bob })).json.friends, ["alice"]);
    });

    await step("UNFRIEND is seen by the other person instantly (the reported bug)", async () => {
      const got = next(bobSocket!, "social:update");
      const r = await api("/friends", { method: "POST", token: alice, body: { action: "remove", friend: "bob" } });
      assert.equal(r.status, 200);
      const ev = await got;
      assert.equal(ev.kind, "remove");
      assert.equal(ev.other, "alice");
      assert.deepEqual(ev.relationship.friends, []);
      assert.deepEqual((await api("/friends?username=bob", { token: bob })).json.friends, []);
    });

    await step("decline, cancel and block are pushed as well", async () => {
      await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      let got = next(aliceSocket!, "social:update");
      await api("/friends", { method: "POST", token: bob, body: { action: "decline", from: "alice" } });
      assert.equal((await got).kind, "decline");
      await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      got = next(bobSocket!, "social:update");
      await api("/friends", { method: "POST", token: alice, body: { action: "cancel", to: "bob" } });
      assert.equal((await got).kind, "cancel");
      got = next(aliceSocket!, "social:update");
      await api("/friends", { method: "POST", token: bob, body: { action: "block", target: "alice" } });
      assert.equal((await got).kind, "block");
      const blocked = await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      assert.equal(blocked.status, 403);
      await api("/friends", { method: "POST", token: bob, body: { action: "unblock", target: "alice" } });
    });

    await step("publishing a game stores the world compressed and returns it intact", async () => {
      const studioState = { schemaVersion: 1, objects: Array.from({ length: 300 }, (_, i) => ({ id: `p${i}`, type: "Block", position: { x: i, y: 1, z: 0 }, size: { x: 2, y: 1, z: 2 }, color: "#ff0000", anchored: true })), worldSettings: { gravity: -35, maxPlayers: 8 } };
      const r = await api("/games", { method: "POST", token: alice, body: { name: "My World", description: "first", max_players: 8, studioState, thumbnail: "data:image/jpeg;base64,/9j/" } });
      assert.equal(r.status, 201);
      assert.equal(r.json.creator, "alice");
      assert.equal(r.json.max_players, 8);
      assert.deepEqual(r.json.studioState, studioState);
      const one = await api(`/games?id=${r.json.id}`);
      assert.deepEqual(one.json.studioState, studioState);
      const list = await api("/games");
      assert.equal(list.json[0].studioState, undefined, "list views never carry the world");
      assert.equal(list.json[0].name, "My World");
      // stored compressed on the database side
      const w = await app!.services.db.query("SELECT bytes_len, length(world) AS n, encode(substring(world from 1 for 5), 'escape') AS magic FROM game_worlds WHERE game_id = $1", [r.json.id]);
      assert.equal(w.rows[0].magic, "WBGZ1");
      assert.ok(Number(w.rows[0].n) < JSON.stringify(studioState).length / 2);
    });

    let gameId = "";
    await step("ownership: only the creator (or an admin) may change or delete a game", async () => {
      gameId = (await api("/games")).json[0].id;
      const asBob = await api("/games", { method: "PUT", token: bob, body: { id: gameId, name: "hacked" } });
      assert.equal(asBob.status, 403);
      const anon = await api("/games", { method: "DELETE", body: {} });
      assert.equal(anon.status, 401);
      const asAlice = await api("/games", { method: "PUT", token: alice, body: { id: gameId, name: "My World 2", description: "second" } });
      assert.equal(asAlice.status, 200);
      assert.equal(asAlice.json.name, "My World 2");
      assert.deepEqual(asAlice.json.studioState.objects.length, 300, "metadata-only update keeps the world");
    });

    await step("invalid worlds are refused with a clear code", async () => {
      const bad = await api("/games", { method: "POST", token: alice, body: { name: "x", studioState: [1, 2, 3] } });
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, "invalid_world");
    });

    await step("joining a game places players in the same room; they see each other; leaving migrates authority", async () => {
      const j1 = await api("/instances/join", { method: "POST", token: alice, body: { gameId } });
      const j2 = await api("/instances/join", { method: "POST", token: bob, body: { gameId } });
      assert.equal(j1.status, 200);
      assert.equal(j2.json.roomId, j1.json.roomId);
      assert.equal(j1.json.created, true);
      assert.equal(j2.json.created, false);

      const joinedBob = next(bobSocket!, "room:joined");
      const seenByAlice = next(aliceSocket!, "room:playerJoined");
      aliceSocket!.emit("room:join", { roomId: j1.json.roomId, avatar: { face: "FACE-1" } });
      const aliceJoined = await next(aliceSocket!, "room:joined");
      assert.equal(aliceJoined.isAuthority, true);
      bobSocket!.emit("room:join", { roomId: j1.json.roomId, avatar: {} });
      const bobJoined = await joinedBob;
      assert.equal(bobJoined.isAuthority, false);
      assert.equal(bobJoined.players.length, 2);
      assert.equal((await seenByAlice).username, "bob");

      // transforms are relayed to the other player only
      const moved = next(bobSocket!, "room:playerState");
      aliceSocket!.emit("room:state", { roomId: j1.json.roomId, x: 1, y: 2, z: 3, yaw: 0.5, walking: true });
      const m = await moved;
      assert.equal(m.username, "alice");
      assert.equal(m.x, 1);

      // chat reaches both
      const chat = next(aliceSocket!, "room:chat");
      bobSocket!.emit("room:chat", { roomId: j1.json.roomId, message: "<b>hello</b> there" });
      assert.equal((await chat).message, "hello there", "chat is sanitised");

      // the sim owner's parts batch is relayed; a non-owner's is dropped
      const parts = next(bobSocket!, "room:parts");
      aliceSocket!.emit("room:parts", { roomId: j1.json.roomId, seq: 1, parts: [{ id: "p1", p: [1, 2, 3], r: [0, 0, 0] }] });
      assert.equal((await parts).parts[0].id, "p1");
      let leaked = false;
      bobSocket!.once("room:parts", () => { leaked = true; });
      bobSocket!.emit("room:parts", { roomId: j1.json.roomId, seq: 2, parts: [{ id: "p1", p: [0, 0, 0], r: [0, 0, 0] }] });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(leaked, false, "non-authority parts must not be relayed");

      // alice leaves: bob becomes the authority and is told
      const authority = next(bobSocket!, "room:authority");
      const left = next(bobSocket!, "room:playerLeft");
      aliceSocket!.emit("room:leave");
      assert.equal((await left).username, "alice");
      assert.equal((await authority).username, "bob");
      assert.equal(app!.services.rooms.get(j1.json.roomId)!.players.get(bobSocket!.id)!.isAuthority, true);
    });

    await step("after everyone leaves the room is gone; the game list is untouched", async () => {
      bobSocket!.emit("room:leave");
      await new Promise((r) => setTimeout(r, 50));
      const room = app!.services.rooms.get(app!.services.rooms.list()[0]?.id || "");
      assert.equal(app!.services.rooms.stats().rooms <= 1, true);
      void room;
      app!.services.rooms.sweep(Date.now() + 60_000);
      assert.equal(app!.services.rooms.stats().rooms, 0);
      const list = await api("/games");
      assert.equal(list.json.length, 1, "joining/leaving never hides a game");
      assert.equal(list.json[0].plays, 2);
    });

    await step("invites land in the inbox and as a push", async () => {
      await api("/friends", { method: "POST", token: alice, body: { action: "request", to: "bob" } });
      await api("/friends", { method: "POST", token: bob, body: { action: "accept", from: "alice" } });
      const got = next(bobSocket!, "game:invite");
      const r = await api("/friends", { method: "POST", token: alice, body: { action: "game_invite", to: "bob", gameId, instanceId: "abc" } });
      assert.equal(r.status, 200);
      assert.equal((await got).gameId, gameId);
      const inbox = await api("/notifications", { token: bob });
      assert.ok(inbox.json.notifications.some((n: any) => n.type === "game_invite"));
      assert.ok(inbox.json.unread >= 1);
      await api("/notifications", { method: "POST", token: bob, body: { action: "markRead" } });
      assert.equal((await api("/notifications", { token: bob })).json.unread, 0);
    });

    await step("moderation: warnings are pushed instantly; a ban disconnects the player", async () => {
      const got = next(bobSocket!, "moderation:warning");
      const w = await api("/admin/moderate", { method: "POST", token: ops, body: { action: "warn", username: "bob", message: "Be nice" } });
      assert.equal(w.status, 200);
      assert.equal((await got).message, "Be nice");
      const disconnected = new Promise<void>((resolve) => bobSocket!.on("disconnect", () => resolve()));
      const banned = next(bobSocket!, "moderation:banned");
      await api("/admin/moderate", { method: "POST", token: ops, body: { action: "ban", username: "bob", reason: "spam", durationMinutes: 60 } });
      assert.equal((await banned).reason, "spam");
      await disconnected;
      const login = await api("/auth", { method: "POST", body: { action: "login", username: "bob", password: "password1" } });
      assert.equal(login.status, 403);
      assert.equal(login.json.banned, true);
      await api("/admin/moderate", { method: "POST", token: ops, body: { action: "unban", username: "bob" } });
      bobSocket = await connect(bob);
      assert.equal((await api("/auth", { method: "POST", body: { action: "login", username: "bob", password: "password1" } })).status, 200);
    });

    await step("non-admins may not call admin routes", async () => {
      const r = await api("/admin/users", { token: alice });
      assert.equal(r.status, 403);
      const noAuth = await api("/admin/users");
      assert.equal(noAuth.status, 401);
    });

    await step("announcements reach every online player instantly and persist to inboxes", async () => {
      opsSocket = await connect(ops);
      const a = next(aliceSocket!, "announcement:new");
      const b = next(bobSocket!, "announcement:new");
      const r = await api("/admin/announce", { method: "POST", token: ops, body: { title: "Update 1.0", message: "Welcome to the alpha", usernames: "all" } });
      assert.equal(r.status, 200);
      assert.equal((await a).title, "Update 1.0");
      assert.equal((await b).title, "Update 1.0");
      const inbox = await api("/notifications", { token: alice });
      assert.ok(inbox.json.notifications.some((n: any) => n.type === "announcement" && n.title === "Update 1.0"));
    });

    await step("password change revokes the old ticket", async () => {
      const r = await api("/auth", { method: "POST", token: alice, body: { action: "changePassword", oldPassword: "password1", newPassword: "NewPassword9", endOtherSessions: true } });
      assert.equal(r.status, 200);
      const newToken = r.json.sessionToken;
      assert.equal((await api("/auth", { token: alice })).json.authenticated, false, "old ticket revoked");
      assert.equal((await api("/auth", { token: newToken })).json.authenticated, true);
      const old = await api("/auth", { method: "POST", body: { action: "login", username: "alice", password: "password1" } });
      assert.equal(old.status, 401);
      await api("/auth", { method: "POST", token: newToken, body: { action: "logout" } });
      assert.equal((await api("/auth", { token: newToken })).json.authenticated, false);
    });

    await step("errors have a stable JSON shape", async () => {
      const nf = await fetch(`${base}/api/nothing`);
      assert.equal(nf.status, 404);
      assert.equal((await nf.json()).code, "not_found");
      const bad = await fetch(`${base}/api/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).code, "body_unreadable");
    });

    await step("backup writes a file; restoring it reproduces the data", async () => {
      const r = await api("/admin/backup", { method: "POST", token: ops, body: {} });
      assert.equal(r.status, 200);
      assert.ok(r.json.file.endsWith(".json.gz"));
      assert.ok(r.json.counts.users >= 3);
      const before = (await api("/games")).json.length;
      // damage the data, then restore
      await app!.services.db.query("DELETE FROM games");
      app!.services.cache.clear(); // raw SQL bypasses the cache; the console's view/reset does the same
      assert.equal((await api("/games")).json.length, 0);
      const { default: pg } = await import("pg");
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      await restoreBackup(pool, path.join(process.env.WB_STORAGE_DIR!, ...r.json.file.split("/")));
      await pool.end();
      app!.services.cache.clear();
      assert.equal((await api("/games")).json.length, before);
    });

    await step("deleting an account removes its sessions, inbox and games", async () => {
      const c = await api("/auth", { method: "POST", body: { action: "register", username: "carol", password: "password1" } });
      const carol = c.json.sessionToken;
      await api("/games", { method: "POST", token: carol, body: { name: "Carol's", studioState: { objects: [] } } });
      const noConfirm = await api("/admin/delete-user", { method: "POST", token: ops, body: { username: "carol", confirm: "no" } });
      assert.equal(noConfirm.status, 400);
      const r = await api("/admin/delete-user", { method: "POST", token: ops, body: { username: "carol", confirm: "YES" } });
      assert.equal(r.status, 200);
      assert.equal(r.json.gamesRemoved, 1);
      assert.equal((await api("/auth", { token: carol })).json.authenticated, false);
      assert.equal((await api("/games")).json.some((g: any) => g.creator === "carol"), false);
    });

    await step("votes: players vote anonymously, admins create and close ideas", async () => {
      const created = await api("/votes/admin", { method: "POST", token: ops, body: { action: "create", title: "New hats?", message: "Add hats" } });
      assert.equal(created.status, 201);
      const id = created.json.id;
      assert.equal((await api("/votes", { method: "POST", token: alice && (await api("/auth", { method: "POST", body: { action: "login", username: "alice", password: "NewPassword9" } })).json.sessionToken, body: { ideaId: id, value: 1 } })).status, 200);
      const list = await api("/votes");
      const idea = list.json.find((i: any) => i.id === id);
      assert.deepEqual(idea.votes, { yes: 1, no: 0 });
      assert.equal(JSON.stringify(idea).includes("alice"), false, "votes are anonymous");
      await api("/votes/admin", { method: "POST", token: ops, body: { action: "close", id } });
      assert.equal((await api("/votes")).json.find((i: any) => i.id === id).closed, true);
    });

    await step("rate limits answer 429 with Retry-After", async () => {
      let last: any;
      for (let i = 0; i < 7; i++) last = await api("/auth", { method: "POST", body: { action: "register", username: `rl_${i}`, password: "password1" } });
      assert.equal(last.status, 429);
      assert.equal(last.json.code, "rate_limited");
      assert.ok(last.json.retryAfter > 0);
    });

    for (const s of [aliceSocket, bobSocket, opsSocket]) s?.disconnect();
  } finally {
    await app?.close();
    await eps.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} e2e steps passed`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
