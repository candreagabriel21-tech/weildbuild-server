// WeildBuild, fast store FLUSH test: a counter write must not make its row vanish
//
// Every join of a game bumps its play counter (prisma.game.update with
// plays: { increment: 1 }). The fast store journals that write, applies it to
// its in-memory view, flushes it to the laptop and checks the laptop's
// read-back against what it expects. The expectation was built from the
// update's raw data - the object { increment: 1 } - so it could never match
// the stored number: every counter write "failed verification", the row's
// cell was set to unknown in a view still marked complete (so every list
// silently skipped it) and its key was never released (so the fresh laptop
// row was never cached again). A game that was merely joined disappeared
// from the server until a restart.
//
// This drives the real store with a small laptop that applies transactions
// and reads the rows back, and checks:
//   1. a journaled counter write verifies, and the row stays visible;
//   2. a write whose read-back really differs (another writer got there
//      first) is reported, and the row still stays visible - with the
//      laptop's values - and the key is released;
//   3. after that, lists and keyed reads agree with the laptop.
//
// Usage: npx tsx tests/test-fast-store-flush.ts

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WB_FASTSTORE = "1";
process.env.WB_FASTSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fs-flush-"));
process.env.BRIDGE_READ_GRACE_MS = "200";

interface Job { type: string; model?: string; op?: string; args?: any; ops?: any[]; verify?: Array<{ model: string; pk: string; key: string }> }
interface Row { username: string; [k: string]: unknown }

async function main() {
  const { initFastStore, fastStoreHandle, fastStoreStatus, flushAll } = await import("../src/bridge/fast-store");

  const table = new Map<string, Row>();
  const full = (username: string, webuy: number): Row => ({
    username, webuy, language: "en", description: username,
    password: "pw", salt: "s", hashVersion: 1, userKey: `k-${username}`, avatar: {}, profileVisible: true,
    itemsOwned: [], friends: [], friendRequests: [], sentRequests: [], blockedUsers: [], adminRole: "none",
    banned: { is_banned: false, reason: "" }, warnings: 0, isGuest: false, notifyFriends: true, notifyPurchases: true,
    notifyGames: true, notifyToasts: true, notifications: [], visualSettings: {}, created: new Date(0), lastLogin: new Date(0),
    email: "", unreadMessages: 0, userId: 0, messages: {}, inventory: [],
  });
  table.set("alice", full("alice", 10));
  table.set("bob", full("bob", 20));
  /** Lets a test make the laptop's row differ from what the store expects. */
  let beforeReadback: ((key: string) => void) | null = null;
  let txs = 0;
  const matching = (r: Row, where: any): boolean => !where || Object.entries(where).every(([f, c]) => (c && typeof c === "object" ? r[f] === c.equals : r[f] === c));
  const applyData = (r: Row, data: Record<string, any>) => {
    for (const [f, v] of Object.entries(data)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        if ("increment" in v) r[f] = Number(r[f]) + v.increment;
        else if ("decrement" in v) r[f] = Number(r[f]) - v.decrement;
        else if ("set" in v) r[f] = v.set;
        else throw new Error(`unsupported atomic op ${JSON.stringify(v)}`);
      } else r[f] = v;
    }
  };
  const enqueue = (job: Job): Promise<unknown> => {
    if (job.type === "db.tx") {
      txs++;
      return (async () => {
        for (const op of job.ops || []) {
          const a = op.args || {};
          if (op.op === "update") { const r = table.get(a.where.username); if (r) applyData(r, a.data); }
          else if (op.op === "create") { const r = full(a.data.username, 0); applyData(r, a.data); table.set(r.username, r); }
          else if (op.op === "delete") { table.delete(a.where.username); }
          else throw new Error(`unsupported tx op ${op.op}`);
        }
        const readback = (job.verify || []).map((v) => { if (beforeReadback) beforeReadback(v.key); return { model: v.model, key: v.key, row: table.get(v.key) ? JSON.parse(JSON.stringify(table.get(v.key))) : null }; });
        return { readback };
      })();
    }
    assert.equal(job.type, "db");
    const a = job.args || {};
    const rows = [...table.values()];
    switch (job.op) {
      case "findMany": return Promise.resolve(JSON.parse(JSON.stringify(rows.filter((r) => matching(r, a.where)))));
      case "findUnique": case "findFirst": { const r = rows.find((x) => matching(x, a.where)); return Promise.resolve(r ? JSON.parse(JSON.stringify(r)) : null); }
      default: return Promise.reject(new Error(`unexpected op ${job.op}`));
    }
  };
  initFastStore({ enqueue, isConnected: () => true, caps: () => new Set(["tx", "verify"]) });
  const read = (op: string, args: unknown) => fastStoreHandle("user", op, args)!;
  const write = (op: string, args: unknown) => fastStoreHandle("user", op, args)!;
  const names = (rows: Row[]) => rows.map((r) => r.username).sort();

  // Load the model (as the warm-up does) so the rows are in the view.
  await read("findMany", {});
  await new Promise((r) => setTimeout(r, 100));
  const base = fastStoreStatus();
  assert.equal(base.verifyFailures, 0, "nothing has failed before the test starts");

  // 1. A counter write - the play counter of every joined game.
  const bumped = await write("update", { where: { username: "alice" }, data: { webuy: { increment: 5 } } }) as Row;
  assert.equal(bumped.webuy, 15, "the view answers with the incremented value at once");
  await flushAll(10_000);
  let st = fastStoreStatus();
  assert.equal(st.pending, 0, "the counter write was flushed");
  assert.equal(st.verifyFailures, 0, `a counter write verifies against the laptop's read-back (failures: ${st.verifyFailures})`);
  assert.equal(table.get("alice")!.webuy, 15, "the laptop applied the increment once");
  const alice1 = await read("findUnique", { where: { username: "alice" } }) as Row;
  assert.equal(alice1?.webuy, 15, "the row is still there after the flush");
  assert.deepEqual(names(await read("findMany", {}) as Row[]), ["alice", "bob"], "the list still has the row");
  console.log("✓ a journaled counter write (increment) verifies, and its row stays visible");

  // 2. The read-back really differs (someone else wrote the row first).
  beforeReadback = (key) => { if (key === "alice") table.get("alice")!.webuy = 777; };
  await write("update", { where: { username: "alice" }, data: { webuy: { increment: 1 } } });
  await flushAll(10_000).catch(() => undefined); // the store reports the failed verification
  beforeReadback = null;
  st = fastStoreStatus();
  assert.equal(st.verifyFailures, 1, `the differing read-back is reported (failures: ${st.verifyFailures})`);
  const alice2 = await read("findUnique", { where: { username: "alice" } }) as Row;
  assert.ok(alice2, "the row is still there for a keyed read");
  assert.equal(alice2.webuy, 777, "with the laptop's value (the durable truth)");
  const list2 = await read("findMany", {}) as Row[];
  assert.deepEqual(names(list2), ["alice", "bob"], `the list still has the row - got ${names(list2)}`);
  console.log("✓ a failed verification keeps the row visible, with the laptop's values");

  // 3. Reads agree with the laptop afterwards, and a later write works normally.
  await write("update", { where: { username: "alice" }, data: { webuy: { increment: 1 } } });
  await flushAll(10_000);
  st = fastStoreStatus();
  assert.equal(st.verifyFailures, 1, "the next counter write verifies again");
  assert.equal((await read("findUnique", { where: { username: "alice" } }) as Row).webuy, 778, "the view follows the laptop");
  assert.equal(table.get("alice")!.webuy, 778, "and so does the laptop");
  console.log("✓ reads agree with the laptop afterwards and the next counter write verifies");

  console.log(`\n✓ fast store flush: ALL PASS (${txs} transactions)`);
  process.exit(0);
}

main().catch((e) => {
  console.error("✗ fast store flush test failed:", e);
  process.exit(1);
});
