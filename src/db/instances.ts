// WeildBuild Main, game host registry + room placement
//
// Classic-style orchestration, rebuilt on the in-memory ROOM REGISTRY
// (see room-registry.ts):
//   • Each game can have multiple running rooms ("mini servers").
//   • A room fills up to maxPlayers (default 10), then new joiners get a
//     FRESH room of the same game.
//   • Server 1 runs rooms until it is full; Server 2 takes the overflow
//     (priority ordering).
//   • Empty rooms are closed by their host and disappear from the next
//     heartbeat; Main forgets them.
//
//   • Client: POST /instances/join {gameId} -> {instanceId, socketUrl}
//       fill the fullest existing room with room left, else create one on
//       the best host, Server 1 first, Server 2 as overflow.
//   • Game hosts: POST /internal/hosts/register + /heartbeat.
//   • Public: GET /instances?gameId= (live server browser data).
//
// NO ROOM QUERY TOUCHES THE DATABASE. The only database access in this file
// is the game row (fast store) for max_players, and the best-effort host
// registration mirror, which never blocks or fails a request.

import { roomRegistry, mirrorHostRegistration, type HostRecord } from "./room-registry";
import { prisma } from "./client";
import { HOST_STALE_MS, DEFAULT_MAX_PLAYERS_PER_INSTANCE } from "../shared/constants";

export type { HeartbeatRoom as HeartbeatInstance } from "./room-registry";

export interface PlacementResult {
  instanceId: string;
  socketUrl: string;
  created: boolean;
}

// Host registry (heartbeat-driven)

export async function registerHost(input: { id: string; label: string; url: string; priority: number; maxInstances: number }) {
  const host = roomRegistry.registerHost(input);
  mirrorHostRegistration(host); // fire-and-forget, see room-registry.ts
  return host;
}

export async function hostHeartbeat(hostId: string, instances: import("./room-registry").HeartbeatRoom[], uptimeSeconds?: number) {
  return roomRegistry.heartbeat(hostId, instances, uptimeSeconds);
}

/** Forget hosts whose heartbeats stopped (Render restart/crash) and close their rooms. */
export async function sweepStale() {
  roomRegistry.sweepStale();
}

// Placement (join a game)

/**
 * Join a SPECIFIC room - the one the friend who invited you is in.
 * Returns { result } when that room exists, is running, lives on an alive
 * host AND still has room; otherwise { result: undefined } so the caller
 * falls back to findOrCreateInstance.
 */
export async function joinSpecificInstance(
  instanceId: string,
): Promise<{ result?: PlacementResult; error?: string }> {
  roomRegistry.sweepStale();
  const alive = roomRegistry.aliveHosts();
  if (alive.length === 0) return { error: "No game servers are currently online" };
  const aliveIds = new Set(alive.map((h) => h.id));

  const room = roomRegistry.getRoom(instanceId);
  if (!room || room.status !== "running" || !aliveIds.has(room.hostId)) return { result: undefined };

  let maxPlayers = DEFAULT_MAX_PLAYERS_PER_INSTANCE;
  if (!room.gameId.startsWith("preadded-")) {
    const game = await prisma.game.findUnique({ where: { id: room.gameId } });
    if (game) maxPlayers = ((game.extraData as any)?.max_players as number) || maxPlayers;
  }
  if (room.playerCount >= maxPlayers) return { result: undefined }; // room full -> fallback

  const host = roomRegistry.getHost(room.hostId)!;
  return { result: { instanceId: room.id, socketUrl: host.url, created: false } };
}

/** The per-game room cap for games that have no database row (bundled with the client). */
const PREADDED_MAX_PLAYERS: Record<string, number> = {
  "preadded-build-to-survive": 4, // 4 claimable plots = 4 players
};

/**
 * Find or create a room for a player joining a game.
 *  1. Prefer an EXISTING room of this game with room left (fullest first,
 *     Server 1's rooms before Server 2's).
 *  2. Otherwise create a new room on the best available host: alive, under
 *     its room cap, lowest priority number first (Server 1 = 1, Server 2 = 2).
 *
 * When no host is freshly alive (free-tier hosts sleep after ~15 minutes
 * without traffic and stop heartbeating), the LAST KNOWN registrations are
 * tried in priority order instead: the create request itself wakes the
 * host, and it re-registers and heartbeats again.
 */
export async function findOrCreateInstance(
  gameId: string,
  createOnHost: (hostUrl: string, gameId: string, maxPlayers: number) => Promise<string | null>,
): Promise<{ result?: PlacementResult; error?: string }> {
  roomRegistry.sweepStale();

  const isPreadded = gameId.startsWith("preadded-");
  let maxPlayers: number;
  if (isPreadded) {
    maxPlayers = PREADDED_MAX_PLAYERS[gameId] || DEFAULT_MAX_PLAYERS_PER_INSTANCE;
  } else {
    const game = await prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return { error: "Game not found" };
    maxPlayers = ((game.extraData as any)?.max_players as number) || DEFAULT_MAX_PLAYERS_PER_INSTANCE;
  }

  // 1. An existing room with room left, on an alive host.
  const alive = roomRegistry.aliveHosts();
  const joinable = roomRegistry.findJoinableRoom(gameId, maxPlayers, alive.map((h) => h.id));
  if (joinable) {
    const host = roomRegistry.getHost(joinable.hostId);
    if (host) return { result: { instanceId: joinable.id, socketUrl: host.url, created: false } };
  }

  // 2. Create a new room on the best host.
  let candidates: Array<HostRecord & { alive: boolean }>;
  if (alive.length > 0) {
    candidates = alive.map((h) => ({ ...h, alive: true }));
  } else {
    const all = roomRegistry.listHosts();
    if (all.length === 0) {
      // An EMPTY registry is a CONFIG problem, not a sleep problem: the game
      // hosts' MAIN_SERVER_URL points somewhere else, so their registration
      // never lands in THIS server. Name the fix right in the error.
      const thisMain = process.env.MAIN_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "your-main-server-url";
      return {
        error:
          `No game hosts are registered with this server. ` +
          `On each game host service, set MAIN_SERVER_URL to THIS server (${thisMain}) ` +
          `and INTERNAL_TOKEN to the same value as this server, then restart it.`,
      };
    }
    candidates = all.map((h) => ({ ...h, alive: false, currentInstances: 0 }));
    console.log(`[instances] no alive hosts, waking ${all.length} registered host(s) from sleep`);
  }

  // priority asc (Server 1 first), then least loaded.
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority || a.currentInstances - b.currentInstances);

  for (const host of sorted) {
    if (host.alive && host.currentInstances >= host.maxInstances) continue; // full (awake hosts only)
    const instanceId = await createOnHost(host.url, gameId, maxPlayers);
    if (instanceId) {
      roomRegistry.addRoom({ id: instanceId, gameId, hostId: host.id, maxPlayers });
      if (!host.alive) roomRegistry.markHostOnline(host.id);
      return { result: { instanceId, socketUrl: host.url, created: true } };
    }
  }

  if (sorted.length === 0) return { error: "No game servers are currently online" };
  return { error: "All game servers are full or asleep right now. Try again in a minute!" };
}

export async function listInstances(gameId?: string) {
  const hosts = roomRegistry.aliveHosts();
  const labelById = new Map(hosts.map((h) => [h.id, h.label || h.id]));
  return roomRegistry.listRooms(gameId).slice(0, 50).map((r) => ({
    id: r.id,
    gameId: r.gameId,
    host: labelById.get(r.hostId) || r.hostId,
    players: r.playerCount,
    maxPlayers: r.maxPlayers,
    created: r.createdAt.toISOString(),
  }));
}

/** Detailed room list for the admin overview, including player NAMES. */
export async function listInstancesDetailed() {
  const hostById = new Map(roomRegistry.listHosts().map((h) => [h.id, h]));
  return roomRegistry.listRoomsDetailed().slice(0, 100).map((r) => ({
    id: r.id,
    gameId: r.gameId,
    host: hostById.get(r.hostId)?.label || r.hostId,
    hostId: r.hostId,
    players: r.playerCount,
    playerNames: [...r.playerNames],
    maxPlayers: r.maxPlayers,
    created: r.createdAt.toISOString(),
  }));
}
