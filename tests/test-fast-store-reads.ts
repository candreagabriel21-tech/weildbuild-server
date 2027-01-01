// WeildBuild, fast store READ test: a slow laptop must not hide or corrupt lists
//
// The fast store acknowledges writes on the server (a journal) and flushes
// them to the laptop in the background. While the flush is still pending, a
// list read goes to the laptop and the journal's view is laid over the
// answer. This test keeps the laptop from ever flushing and checks that
//   • the read answers within the read grace (not the 30 s write barrier),
//   • a pending create shows up in the lists it belongs to - and ONLY those,
//   • a pending update replaces the laptop's stale row, and removes the row
//     from lists it no longer belongs to,
//   • a pending delete removes the row,
//   • ordering and take are applied to the merged list,
//   • a keyed read of a pending row returns the pending version.
//
// Usage: npx tsx tests/test-fast-store-reads.ts

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.WB_FASTSTORE = "1";
process.env.WB_FASTSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fs-read-"));
process.env.BRIDGE_READ_GRACE_MS = "200";

interface Job { type: string; model?: string; op?: string; args?: any; ops?: unknown[] }
interface Row { username: string; [k: string]: unknown }

async function main() {
  const { initFastStore, fastStoreHandle } = await import("../src/bridge/fast-store");

  // --- the laptop: a tiny table of users. Flushes (db.tx) never complete.
  // Rows carry every column, as Prisma's do (the store only caches complete rows).
  const table = new Map<string, Row>();
  const full = (username: string, language: string, webuy: number, description: string): Row => ({
    username, language, webuy, description,
    password: `pw-${username}`, salt: "s", hashVersion: 1, userKey: `k-${username}`, avatar: {}, profileVisible: true,
    itemsOwned: [], friends: [], friendRequests: [], sentRequests: [], blockedUsers: [], adminRole: "none",
    banned: { is_banned: false, reason: "" }, warnings: 0, isGuest: false, notifyFriends: true, notifyPurchases: true,
    notifyGames: true, notifyToasts: true, notifications: [], visualSettings: {}, created: new Date(0), lastLogin: new Date(0),
    email: "", unreadMessages: 0, userId: 0, messages: {}, inventory: [],
  });
  const put = (r: Row) => table.set(r.username, { ...r });
  put(full("alice", "en", 10, "a"));
  put(full("bob", "fr", 20, "b"));
  put(full("carol", "en", 30, "c"));
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === "string" && x.startsWith("\u0000DATE:") ? new Date(x.slice(6)) : x)); // keep Dates
  const matching = (r: Row, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([f, c]) => {
      if (c && typeof c === "object" && !Array.isArray(c)) {
        return Object.entries(c as object).every(([o, arg]) => o === "in" ? (arg as unknown[]).includes(r[f]) : (o === "equals" ? r[f] === arg : false));
      }
      return r[f] === c;
    });
  };
  let flushes = 0;
  const enqueue = (job: Job): Promise<unknown> => {
    if (job.type === "db.tx") { flushes++; return new Promise(() => {}); } // the laptop never gets to it
    assert.equal(job.type, "db");
    const a = job.args || {};
    const rows = [...table.values()];
    switch (job.op) {
      case "findMany": return Promise.resolve(clone(rows.filter((r) => matching(r, a.where))));
      case "findUnique": case "findFirst": return Promise.resolve(clone(rows.find((r) => matching(r, a.where)) ?? null));
      default: return Promise.reject(new Error(`unexpected op ${job.op}`));
    }
  };
  initFastStore({ enqueue, isConnected: () => true, caps: () => new Set(["tx"]) });
  const write = (op: string, args: unknown) => fastStoreHandle("user", op, args)!;
  const read = (op: string, args: unknown) => fastStoreHandle("user", op, args)!;
  const names = (rows: Row[]) => rows.map((r) => r.username);

  // The store journals a change only to a row it already holds (an update
  // to an unknown row goes straight to the laptop instead) - load the two
  // rows that are about to change, as the app would have done.
  assert.equal((await read("findUnique", { where: { username: "carol" } }) as Row).language, "en");
  assert.equal((await read("findUnique", { where: { username: "bob" } }) as Row).language, "fr");
  // Pending writes the laptop has not seen.
  await write("create", { data: { username: "dave", language: "en", webuy: 40, description: "d" } });
  await write("update", { where: { username: "carol" }, data: { language: "de" } });
  await write("delete", { where: { username: "bob" } });
  await new Promise((r) => setTimeout(r, 150)); // let the flush attempt start (and stall)
  assert.ok(flushes >= 1, "the store tried to flush to the laptop");

  // 1. A list answers within the read grace, not the write barrier.
  let t0 = Date.now();
  const en = await read("findMany", { where: { language: "en" } }) as Row[];
  const elapsed = Date.now() - t0;
  assert.deepEqual(names(en), ["alice", "dave"], `english speakers: alice (laptop) + dave (pending create); carol moved to de (pending update) - got ${names(en)}`);
  assert.ok(elapsed < 2000, `the read waited ${elapsed} ms (the grace is 200 ms, the old barrier was 30 s)`);
  console.log(`✓ a list with pending writes answers in ${elapsed} ms and respects the where clause (${names(en).join(", ")})`);

  // 2. The pending create appears only in the lists it belongs to.
  const fr = await read("findMany", { where: { language: "fr" } }) as Row[];
  assert.deepEqual(names(fr), [], `bob is deleted in the journal, dave is not french - got ${names(fr)}`);
  const de = await read("findMany", { where: { language: "de" } }) as Row[];
  assert.deepEqual(names(de), ["carol"], `carol's pending update shows in the de list - got ${names(de)}`);
  const some = await read("findMany", { where: { username: { in: ["alice", "carol", "dave", "bob"] } } }) as Row[];
  assert.deepEqual(names(some), ["alice", "carol", "dave"], `an IN list gets pending rows and loses deleted ones - got ${names(some)}`);
  console.log("✓ pending rows join only the lists they match; a pending update moves its row; a pending delete removes it");

  // 3. The whole table: the pending version replaces the stale laptop row.
  const all = await read("findMany", {}) as Row[];
  assert.deepEqual(names(all), ["alice", "carol", "dave"], `everyone but deleted bob - got ${names(all)}`);
  assert.equal(all.find((r) => r.username === "carol")!.language, "de", "carol comes back with her pending change");
  console.log("✓ the whole-table list carries the pending versions");

  // 4. Ordering and take apply to the merged list.
  const top = await read("findMany", { orderBy: { webuy: "desc" }, take: 2 }) as Row[];
  assert.deepEqual(names(top), ["dave", "carol"], `the two richest including pending dave - got ${names(top)}`);
  console.log("✓ ordering and take apply to the merged list");

  // 5. Keyed reads of pending rows return the pending version / the deletion.
  const dave = await read("findUnique", { where: { username: "dave" } }) as Row | null;
  assert.equal(dave?.username, "dave", "a pending create is visible to a keyed read");
  const carol = await read("findFirst", { where: { username: "carol" } }) as Row | null;
  assert.equal(carol?.language, "de", "a keyed read returns the pending update");
  const bob = await read("findUnique", { where: { username: "bob" } }) as Row | null;
  assert.equal(bob, null, "a pending delete hides the row from a keyed read");
  console.log("✓ keyed reads see pending creates, updates and deletes");

  // 6. A selected read keeps its shape.
  const picked = await read("findMany", { where: { language: "en" }, select: { username: true } }) as Row[];
  assert.deepEqual(names(picked).sort(), ["alice", "dave"], `only the selected field, pending row included - got ${JSON.stringify(picked)}`); // unsorted query: order is not part of the contract
  assert.deepEqual(Object.keys(picked[1]), ["username"], "a selected row has only the selected field");
  console.log("✓ a selected list stays selected with pending rows included");

  console.log("\n✓ fast store reads: ALL PASS");
  process.exit(0); // the stalled flush and the warm-up timer keep the loop alive
}

main().catch((e) => {
  console.error("✗ fast store read test failed:", e);
  process.exit(1);
});
