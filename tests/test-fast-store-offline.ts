// WeildBuild, fast store OFFLINE test: the laptop leaves with writes pending
//
// Found by the 1.2.5 clean-room check: the laptop bridge went away while the
// journal still held unflushed entries. From then on every write on such a
// table first sat out the fast store's full 30 s barrier ("wait for the
// journal to drain") and only THEN failed - nothing can drain while the
// laptop is away, so the page simply hung for 30 s: the "stuck on loading"
// the players saw. The barrier is now skipped while the laptop is away: the
// direct path answers "bridge offline" at once, and raw SQL fails at once
// with the reason. The journal keeps its entries and flushes when the
// laptop polls again.
//
// Drives the real store with a laptop that takes the flush but never
// answers it, and checks the timings:
//   1. connected: a write is acknowledged (journaled) and flushAll still
//      waits (times out) - the barrier is intact while the laptop is there
//   2. laptop gone: a write on the same table fails within a second with
//      the offline message, a read fails fast, flushAll fails at once
//
// Usage: npx tsx tests/test-fast-store-offline.ts

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WB_FASTSTORE = "1";
process.env.WB_FASTSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fs-offline-"));
process.env.BRIDGE_READ_GRACE_MS = "100";

const OFFLINE = "bridge offline - laptop not connected (fast-fail)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row { username: string; [k: string]: unknown }
const full = (username: string, webuy: number): Row => ({
  username, webuy, language: "en", description: username,
  password: "pw", salt: "s", hashVersion: 1, userKey: `k-${username}`, avatar: {}, profileVisible: true,
  itemsOwned: [], friends: [], friendRequests: [], sentRequests: [], blockedUsers: [], adminRole: "none",
  banned: { is_banned: false, reason: "" }, warnings: 0, isGuest: false, notifyFriends: true, notifyPurchases: true,
  notifyGames: true, notifyToasts: true, notifications: [], visualSettings: {}, created: new Date(0), lastLogin: new Date(0),
  email: "", unreadMessages: 0, userId: 0, messages: {}, inventory: [],
});
const clone = (r: Row) => JSON.parse(JSON.stringify(r));
const matching = (r: Row, where: any) => !where || Object.entries(where).every(([f, c]) => r[f] === c);
const applyData = (r: Row, data: Record<string, any>) => { for (const [f, v] of Object.entries(data)) { if (v && typeof v === "object" && "increment" in v) r[f] = Number(r[f]) + v.increment; else if (v && typeof v === "object" && "set" in v) r[f] = v.set; else r[f] = v; } };

async function main() {
  const { initFastStore, fastStoreHandle, fastStoreStatus, flushAll } = await import("../src/bridge/fast-store");
  // The double behaves like the real render-bridge: away -> every job rejects
  // at once (fast-fail); connected -> reads are answered from `table`,
  // flushes (db.tx) are applied but - while `txAnswers` is false - never answered.
  const state = { connected: true, txAnswers: true, txTaken: 0 };
  const table = new Map<string, Row>([["alice", full("alice", 10)], ["bob", full("bob", 20)]]);
  const enqueue = (job: any): Promise<unknown> => {
    if (!state.connected) return Promise.reject(new Error(OFFLINE));
    if (job.type === "db.tx") {
      state.txFake();
      for (const op of job.ops || []) { const a = op.args || {}; if (op.op === "update") { const r = table.get(a.where.username); if (r) applyData(r, a.data); } }
      const readback = (job.verify || []).map((v: any) => ({ model: v.model, key: v.key, row: clone(table.get(v.key)!) }));
      return state.txAnswers ? Promise.resolve({ readback }) : new Promise(() => {});
    }
    const a = job.args || {};
    const rows = [...table.values()];
    if (job.op === "findMany") return Promise.resolve(clone(rows.filter((r) => matching(r, a.where))));
    if (job.op === "findUnique" || job.op === "findFirst") { const r = rows.find((x) => matching(x, a.where)); return Promise.resolve(r ? clone(r) : null); }
    return Promise.reject(new Error(`unexpected op ${job.op}`));
  };
  state.txFake = () => { state.taken++; };
  initFastStore({ enqueue, isConnected: () => state.connected, caps: () => new Set(["tx", "verify"]) });
  const read = (op: string, args: unknown) => fastStoreHandle("user", op, args)!;
  const timed = async (p: Promise<unknown>) => { const t0 = Date.now(); try { await p; return { ms: Date.now() - t0, err: "" }; } catch (e: any) { return { ms: Date.now() - t0, err: String(e?.message || e) }; } };

  // Load the model (as the warm-up does) so the rows are in the view.
  await read("findMany", {});
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fastStoreStatus().pending, 0);

  // 1. connected: a write is acknowledged at once (journaled) and flushed
  const w = await timed(read("update", { where: { username: "alice" }, data: { description: "x" } }));
  assert.equal(w.err, "", `connected write must be acknowledged: ${w.err}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fastStoreStatus().pending, 0, "flushed while the laptop answered");
  // a flush the laptop takes but never answers leaves a pending entry behind
  state.txAnswers = false;
  const w2 = await timed(read("update", { where: { username: "alice" }, data: { description: "stuck" } }));
  assert.equal(w2.err, "");
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(fastStoreStatus().pending >= 1, "an unflushed entry is pending");
  const f1 = await timed(flushAll(300));
  assert.ok(f1.ms >= 280 && /still waiting/.test(f1.err), `while the laptop is connected the barrier must still wait: ${JSON.stringify(f1)}`);

  // 2. the laptop is gone
  state.connected = false;
  // the same key that has the pending entry (what a repeated register from the
  // same address does to its rate-limit row): this is the write that hung 30 s
  const w3 = await timed(read("update", { where: { username: "alice" }, data: { description: "y" } }));
  assert.ok(w3.ms < 1500, `write on a key with a pending entry must fail fast with the laptop away, took ${w3.ms} ms`);
  assert.match(w3.err, /bridge offline|not connected/i);
  const r2 = await timed(read("findUnique", { where: { username: "alice" } }));
  assert.ok(r2.ms < 1500, `read with the laptop away must fail fast, took ${r2.ms} ms`);
  const f2 = await timed(flushAll(30_000));
  assert.ok(f2.ms < 500, `flushAll must fail at once while the laptop is away, took ${f2.ms} ms`);
  assert.match(f2.err, /waiting for a laptop that is not connected/);
  assert.ok(fastStoreStatus().pending >= 1, "the journal keeps its entries");

  // 3. back again: the barrier waits again (nothing was lost)
  state.connected = true;
  const f3 = await timed(flushAll(300));
  assert.ok(f3.ms >= 280, "connected again: the barrier waits for the laptop again");

  console.log(`  write while away:   ${w3.ms} ms (${w3.err.slice(0, 60)})`);
  console.log(`  read while away:    ${r2.ms} ms`);
  console.log(`  flushAll while away: ${f2.ms} ms (${f2.err})`);
  fs.rmSync(process.env.WB_FASTSTORE_DIR!, { recursive: true, force: true });
  console.log("fast store offline: ALL PASS");
}

main().then(() => process.exit(0), (e) => { console.error("FAIL:", e.message); process.exit(1); });
