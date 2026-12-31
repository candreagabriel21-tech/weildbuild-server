import { test } from "node:test";
import assert from "node:assert/strict";
import { rateLimit, rateLimitReset, rateLimitClearAll } from "../../src/core/rateLimit";
import { withLock, lockSize } from "../../src/core/lock";
import { EventBus } from "../../src/core/events";
import { TaggedCache } from "../../src/db/cache";
import { isAppError } from "../../src/core/errors";

test("rate limit allows max hits per window, then returns 429 with a retry hint", () => {
  rateLimitClearAll();
  for (let i = 0; i < 5; i++) rateLimit("register", "ip1");
  assert.throws(() => rateLimit("register", "ip1"), (e: unknown) => isAppError(e) && e.status === 429 && typeof e.extra.retryAfter === "number");
  // a different identifier is unaffected
  assert.doesNotThrow(() => rateLimit("register", "ip2"));
  // reset lifts the block
  rateLimitReset("register", "ip1");
  assert.doesNotThrow(() => rateLimit("register", "ip1"));
});

test("unknown limit kinds are a programming error", () => {
  assert.throws(() => rateLimit("nope", "x"), /Unknown rate limit/);
});

test("withLock serialises same-key tasks and keeps different keys parallel", async () => {
  const order: string[] = [];
  const slow = withLock(["a"], async () => { order.push("a1-start"); await new Promise((r) => setTimeout(r, 30)); order.push("a1-end"); return "a1"; });
  const fast = withLock(["a"], async () => { order.push("a2"); return "a2"; });
  const other = withLock(["b"], async () => { order.push("b"); return "b"; });
  assert.deepEqual(await Promise.all([slow, fast, other]), ["a1", "a2", "b"]);
  assert.deepEqual(order, ["a1-start", "b", "a1-end", "a2"]);
  assert.equal(lockSize(), 0);
});

test("a failing locked task does not block the next one", async () => {
  await assert.rejects(withLock(["k"], async () => { throw new Error("boom"); }));
  assert.equal(await withLock(["k"], async () => "ok"), "ok");
});

test("event bus isolates failing listeners and supports unsubscribe", async () => {
  const bus = new EventBus(() => undefined);
  const seen: string[] = [];
  const off = bus.on("social:changed", () => { seen.push("one"); });
  bus.on("social:changed", () => { throw new Error("listener bug"); });
  bus.on("social:changed", (p) => { seen.push(`two:${p.kind}`); });
  await bus.emit("social:changed", { a: "x", b: "y", kind: "remove" });
  assert.deepEqual(seen, ["one", "two:remove"]);
  off();
  seen.length = 0;
  await bus.emit("social:changed", { a: "x", b: "y", kind: "accept" });
  assert.deepEqual(seen, ["two:accept"]);
  assert.equal(bus.listenerCount("social:changed"), 2);
});

test("tagged cache: wrap caches, tags invalidate, prefix and clear work", async () => {
  const c = new TaggedCache();
  let loads = 0;
  const load = async () => { loads += 1; return { v: loads }; };
  assert.deepEqual(await c.wrap("users:alice", ["users:alice"], load), { v: 1 });
  assert.deepEqual(await c.wrap("users:alice", ["users:alice"], load), { v: 1 });
  assert.equal(loads, 1);
  c.invalidate("users:bob");
  assert.deepEqual(await c.wrap("users:alice", ["users:alice"], load), { v: 1 });
  c.invalidate("users:alice");
  assert.deepEqual(await c.wrap("users:alice", ["users:alice"], load), { v: 2 });
  await c.wrap("games:list", ["games:list"], async () => "list");
  c.invalidateByPrefix("games:");
  assert.equal(c.stats().entries, 1);
  c.clear();
  assert.equal(c.stats().entries, 0);
});

test("a failing loader caches nothing", async () => {
  const c = new TaggedCache();
  await assert.rejects(c.wrap("k", ["k"], async () => { throw new Error("db down"); }));
  assert.equal(await c.wrap("k", ["k"], async () => "recovered"), "recovered");
});
