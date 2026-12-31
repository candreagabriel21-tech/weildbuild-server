import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomManager } from "../../src/features/gamehost/rooms";

const player = (id: string, username = id) => ({ id, username, avatar: null });

test("a new game gets a fresh room; a second player lands in the same room", () => {
  const m = new RoomManager();
  const r1 = m.findOrCreate("game-a", 4);
  m.join(r1.id, player("s1", "alice"));
  const r2 = m.findOrCreate("game-a", 4);
  assert.equal(r2.id, r1.id);
  m.join(r2.id, player("s2", "bob"));
  assert.equal(r1.players.size, 2);
});

test("a full room is never handed out twice; a new one is created instead", () => {
  const m = new RoomManager();
  const r1 = m.findOrCreate("game-a", 1);
  m.join(r1.id, player("s1"));
  const r2 = m.findOrCreate("game-a", 1);
  assert.notEqual(r2.id, r1.id);
});

test("joining a full room fails with room_full", () => {
  const m = new RoomManager();
  const r = m.findOrCreate("g", 1);
  m.join(r.id, player("s1"));
  assert.throws(() => m.join(r.id, player("s2")), /full/);
});

test("leaving and re-joining during the grace period keeps the same room id", () => {
  const m = new RoomManager({ emptyGraceMs: 10_000 });
  const r = m.findOrCreate("g", 4);
  m.join(r.id, player("s1"));
  m.leave("s1", "leave");
  assert.equal(r.emptySince !== null, true);
  const again = m.findOrCreate("g", 4);
  assert.equal(again.id, r.id);
  assert.equal(again.emptySince, null);
});

test("an empty room is disposed after the grace period and a new one gets a new id", () => {
  const m = new RoomManager({ emptyGraceMs: 1_000 });
  const r = m.findOrCreate("g", 4);
  m.join(r.id, player("s1"));
  m.leave("s1", "leave");
  assert.equal(m.sweep(Date.now() + 500), 0);
  assert.equal(m.sweep(Date.now() + 5_000), 1);
  assert.equal(m.get(r.id), undefined);
  assert.notEqual(m.findOrCreate("g", 4).id, r.id);
});

test("the first player owns the simulation; ownership moves to the oldest remaining player", () => {
  const m = new RoomManager();
  const events: string[] = [];
  m.on((e) => events.push(e.type));
  const r = m.findOrCreate("g", 4);
  m.join(r.id, player("s1", "alice"));
  m.join(r.id, player("s2", "bob"));
  m.join(r.id, player("s3", "carol"));
  assert.equal(r.players.get("s1")!.isAuthority, true);
  m.leave("s1", "disconnect");
  assert.equal(r.players.get("s2")!.isAuthority, true);
  assert.equal(r.players.get("s3")!.isAuthority, false);
  assert.equal(events.filter((e) => e === "authorityChanged").length, 2);
});

test("a socket is in at most one room: joining another leaves the first", () => {
  const m = new RoomManager();
  const a = m.findOrCreate("a", 4);
  const b = m.findOrCreate("b", 4);
  m.join(a.id, player("s1"));
  m.join(b.id, player("s1"));
  assert.equal(a.players.size, 0);
  assert.equal(b.players.size, 1);
  assert.equal(m.roomOfSocket("s1")!.id, b.id);
});

test("closeGame disposes every room of that game and nothing else", () => {
  const m = new RoomManager();
  const a1 = m.findOrCreate("a", 2);
  m.join(a1.id, player("s1"));
  m.join(a1.id, player("s2"));
  // a1 is full now, so the next room of "a" is a separate one
  const a2 = m.findOrCreate("a", 2);
  assert.notEqual(a2.id, a1.id);
  m.join(a2.id, player("s3"));
  const b = m.findOrCreate("b", 4);
  m.join(b.id, player("s4"));
  const closed: string[] = [];
  m.on((e) => { if (e.type === "roomClosed") closed.push(e.room.gameId); });
  assert.equal(m.closeGame("a"), 2);
  assert.deepEqual(closed.sort(), ["a", "a"]);
  assert.equal(m.get(b.id)!.players.size, 1);
  assert.equal(m.roomOfSocket("s1"), undefined);
});

test("isJoinable reflects existence, capacity and grace state", () => {
  const m = new RoomManager({ emptyGraceMs: 60_000 });
  const r = m.findOrCreate("g", 1);
  assert.equal(m.isJoinable(r.id), true);
  m.join(r.id, player("s1"));
  assert.equal(m.isJoinable(r.id), false);
  m.leave("s1", "leave");
  assert.equal(m.isJoinable(r.id), false);
  assert.equal(m.isJoinable("nope"), false);
});

test("invalid game ids are rejected", () => {
  const m = new RoomManager();
  assert.throws(() => m.findOrCreate(""));
  assert.throws(() => m.findOrCreate("x".repeat(65)));
});
