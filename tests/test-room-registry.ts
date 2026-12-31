// WeildBuild, room registry test (no database needed)
// Rooms and hosts live in memory on Main. This pins the placement rules and
// the isolation guarantee: nothing here touches the games database.
//
// Usage: npx tsx tests/test-room-registry.ts

import assert from "node:assert";
import { RoomRegistry, type HeartbeatRoom } from "../src/db/room-registry";

const HOST_STALE_MS = 60_000;

function hb(id: string, gameId: string, players: number, status = "running", playerNames: string[] = []): HeartbeatRoom {
  return { id, gameId, players, status, playerNames };
}

async function main() {
  const r = new RoomRegistry();
  const t0 = new Date("2027-01-01T00:00:00Z");

  // --- hosts -------------------------------------------------------------------
  const h1 = r.registerHost({ id: "s1", label: "Server 1", url: "https://s1", priority: 1, maxInstances: 6 }, t0);
  r.registerHost({ id: "s2", label: "Server 2", url: "https://s2", priority: 2, maxInstances: 6 }, t0);
  assert.equal(r.census().registered, 2);
  assert.equal(r.census().online, 2);
  assert.equal(r.aliveHosts(t0).length, 2, "both hosts alive right after registering");
  console.log("✓ hosts register and are alive");

  // Unknown host heartbeat asks for re-registration.
  assert.deepEqual(r.heartbeat("ghost", [], undefined, t0), { reRegister: true, instances: 0, players: 0 });
  console.log("✓ an unknown host's heartbeat answers reRegister: true");

  // --- heartbeat replaces the host's room list (source of truth = host memory) ---
  r.heartbeat("s1", [hb("a", "g1", 3, "running", ["x", "y", "z"]), hb("b", "g2", 1)], 120, t0);
  assert.equal(r.getHost("s1")!.currentInstances, 2);
  assert.equal(r.getHost("s1")!.currentPlayers, 4);
  assert.equal(r.getHost("s1")!.uptimeSeconds, 120);
  assert.deepEqual(r.getRoom("a")!.playerNames, ["x", "y", "z"]);
  console.log("✓ heartbeat mirrors the reported rooms and host counters");

  // A room the host no longer reports is closed (crash safety)...
  r.heartbeat("s1", [hb("a", "g1", 0)], undefined, t0);
  assert.equal(r.getRoom("b")!.status, "closed");
  assert.equal(r.getRoom("b")!.closedAt, t0);
  // ...a "closed" report for a room we never knew is a harmless no-op...
  r.heartbeat("s1", [hb("a", "g1", 0), hb("c", "g1", 0, "closed")], undefined, t0);
  assert.equal(r.getRoom("c"), undefined, "nothing to close for an unknown room");
  // ...and a known room reported closed is closed.
  r.addRoom({ id: "c", gameId: "g1", hostId: "s1", maxPlayers: 10 }, t0);
  r.heartbeat("s1", [hb("a", "g1", 0), hb("c", "g1", 0, "closed")], undefined, t0);
  assert.equal(r.getRoom("c")!.status, "closed");
  // ...and a closed room that is reported running again reopens.
  r.heartbeat("s1", [hb("a", "g1", 2), hb("b", "g2", 0)], undefined, t0);
  assert.equal(r.getRoom("b")!.status, "running");
  console.log("✓ unreported / closed / reopened rooms follow the host's report");

  // --- stale sweep ---------------------------------------------------------------
  const later = new Date(t0.getTime() + HOST_STALE_MS + 1000);
  r.heartbeat("s1", [hb("a", "g1", 2), hb("b", "g2", 0)], undefined, later); // s1 stays fresh
  r.sweepStale(later); // s2 never heartbeated -> offline
  assert.equal(r.getHost("s2")!.status, "offline");
  assert.equal(r.getHost("s1")!.status, "online");
  assert.equal(r.aliveHosts(later).length, 1);
  assert.equal(r.getRoom("a")!.status, "running", "rooms of a live host survive the sweep");
  console.log("✓ a host that stops heartbeating goes offline");

  // --- placement -----------------------------------------------------------------
  // Fullest room with room left wins; rooms on offline hosts never do.
  r.addRoom({ id: "d", gameId: "g1", hostId: "s1", maxPlayers: 10 }, later);
  r.getRoom("d")!.playerCount = 9;
  r.addRoom({ id: "e", gameId: "g1", hostId: "s2", maxPlayers: 10 }, later); // s2 is offline
  assert.equal(r.findJoinableRoom("g1", 10, ["s1"])!.id, "d", "fullest joinable room first");
  assert.equal(r.findJoinableRoom("g1", 2, ["s1"]), undefined, "no room when every room is full at this cap");
  assert.equal(r.findJoinableRoom("g9", 10, ["s1"]), undefined, "no room for an unknown game");
  console.log("✓ placement picks the fullest room with room left on an alive host");

  // --- admin / browser helpers -----------------------------------------------------
  r.heartbeat("s1", [hb("a", "g1", 2, "running", ["x", "y", "z"]), hb("d", "g1", 9)], undefined, later);
  const g1Rooms = r.listRooms("g1").map((x) => x.id);
  assert.deepEqual(new Set(g1Rooms), new Set(["d", "e", "a"]), "running rooms of g1 (the closed one is left out)");
  assert.equal(g1Rooms[g1Rooms.length - 1], "a", "newest first");
  assert.equal(r.listRoomsDetailed()[0].id, "d", "detailed list sorted by players");
  assert.equal(r.getRoom("d")!.maxPlayers, 10, "maxPlayers remembered from placement");
  assert.equal(r.removePlayerName("z"), 1, "a deleted user is dropped from live rosters");
  assert.equal(r.getRoom("a")!.playerNames.includes("z"), false);
  assert.equal(r.forgetRoomsOfGame("g2"), 1, "deleting a game forgets its rooms without a database");
  assert.equal(r.getRoom("b"), undefined);
  assert.equal(r.snapshotRooms().length, 4, "backup snapshot lists a, c, d, e");
  assert.equal(r.snapshotHosts().length, 2);
  console.log("✓ lists, roster cleanup, game delete and backup snapshots work in memory");

  // --- closed rooms are bounded and expire -------------------------------------------
  const muchLater = new Date(t0.getTime() + 11 * 60_000);
  r.sweepStale(muchLater);
  assert.equal(r.getRoom("c"), undefined, "a closed room older than the retention window is forgotten");
  console.log("✓ closed rooms expire");

  r.clear();
  assert.equal(r.census().registered, 0);
  console.log("\n✓ room registry: ALL PASS");
}

main().catch((e) => {
  console.error("✗ room registry test failed:", e);
  process.exit(1);
});
