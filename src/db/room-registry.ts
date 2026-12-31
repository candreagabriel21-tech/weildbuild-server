// WeildBuild Main, ROOM REGISTRY - the ONE place game rooms live.
//
// WHY THIS EXISTS (replaces the game_instances / server_hosts tables)
// Rooms ("mini servers") are EPHEMERAL runtime state. The game hosts own
// them in memory and report the full list in every heartbeat. The old code
// mirrored that list into two Postgres tables on the GAMES database, which
// meant every join paid 3-6 laptop round trips, every heartbeat paid
// R + C + 3 of them (and the host re-reported every room it had ever
// closed, so that grew to ~53 per heartbeat forever), and a slow database
// made joins fail even though the game row was perfectly fine.
//
// WHAT THIS DOES
//   • Hosts and rooms are plain Maps on Main. Reads and writes are
//     synchronous and cannot fail because of a database.
//   • The game host stays the source of truth for WHO is in a room; this
//     registry only decides PLACEMENT (which room a joiner lands in) and
//     feeds the server browser + the admin overview.
//   • Nothing room-related is ever written to the games database. The
//     only durable trace is a best-effort mirror of HOST REGISTRATIONS
//     (not rooms) so a Main restart can still wake a sleeping host by URL;
//     that mirror can fail freely and never blocks a request.
//
// ISOLATION GUARANTEE
//   A game can be listed, fetched, published, played and deleted with the
//   database bridge down. Placement needs the registry only; the registry
//   needs nothing but heartbeats.

import { prisma } from "./client";
import { HOST_STALE_MS, DEFAULT_MAX_PLAYERS_PER_INSTANCE } from "../shared/constants";

export interface HostInput {
  id: string;
  label: string;
  url: string;
  priority: number;
  maxInstances: number;
}

/** One game-host service as Main knows it (shape kept compatible with the old server_hosts row). */
export interface HostRecord {
  id: string;
  label: string;
  url: string;
  priority: number;
  maxInstances: number;
  currentInstances: number;
  currentPlayers: number;
  uptimeSeconds: number;
  status: "online" | "offline";
  lastHeartbeat: Date;
  createdAt: Date;
}

/** One running room as reported by its host (shape kept compatible with the old game_instances row). */
export interface RoomRecord {
  id: string;
  gameId: string;
  hostId: string;
  status: "running" | "closed";
  playerCount: number;
  playerNames: string[];
  maxPlayers: number;
  createdAt: Date;
  lastHeartbeat: Date;
  closedAt: Date | null;
}

/** A room entry as the game host reports it in a heartbeat. */
export interface HeartbeatRoom {
  id: string;
  gameId: string;
  players: number;
  status: string; // running | closed
  playerNames?: string[];
}

/** How long a closed room stays listed (admin / server browser history). */
const CLOSED_RETENTION_MS = 10 * 60 * 1000;
/** Upper bound on remembered closed rooms; oldest go first. */
const CLOSED_MAX = 500;
const PLAYER_NAMES_MAX = 50;

export class RoomRegistry {
  private hosts = new Map<string, HostRecord>();
  private rooms = new Map<string, RoomRecord>();
  private closedOrder: string[] = [];

  // ---- hosts -----------------------------------------------------------------

  registerHost(input: HostInput, now = new Date()): HostRecord {
    const existing = this.hosts.get(input.id);
    const host: HostRecord = {
      id: input.id,
      label: input.label,
      url: input.url,
      priority: input.priority,
      maxInstances: input.maxInstances,
      currentInstances: existing?.currentInstances ?? 0,
      currentPlayers: existing?.currentPlayers ?? 0,
      uptimeSeconds: existing?.uptimeSeconds ?? 0,
      status: "online",
      lastHeartbeat: now,
      createdAt: existing?.createdAt ?? now,
    };
    this.hosts.set(input.id, host);
    this.pruneClosed(now);
    return host;
  }

  /** Apply one heartbeat: refresh the host and replace its room list with what it reports. */
  heartbeat(
    hostId: string,
    reported: HeartbeatRoom[],
    uptimeSeconds: number | undefined,
    now = new Date(),
  ): { reRegister: boolean; instances: number; players: number } {
    const host = this.hosts.get(hostId);
    if (!host) return { reRegister: true, instances: 0, players: 0 };

    const running = reported.filter((r) => r.status === "running");
    const players = running.reduce((sum, r) => sum + r.players, 0);
    host.status = "online";
    host.lastHeartbeat = now;
    host.currentInstances = running.length;
    host.currentPlayers = players;
    if (typeof uptimeSeconds === "number" && Number.isFinite(uptimeSeconds)) {
      host.uptimeSeconds = Math.max(0, Math.floor(uptimeSeconds));
    }

    // The host's report is the truth for ITS rooms: anything of this host
    // that is not in the report has ended (crash safety).
    const reportedIds = new Set<string>();
    for (const r of reported) {
      if (!r || typeof r.id !== "string" || !r.id) continue;
      reportedIds.add(r.id);
      if (r.status === "running") {
        const existing = this.rooms.get(r.id);
        const room: RoomRecord = {
          id: r.id,
          gameId: String(r.gameId ?? existing?.gameId ?? ""),
          hostId,
          status: "running",
          playerCount: Math.max(0, Math.floor(Number(r.players) || 0)),
          playerNames: Array.isArray(r.playerNames) ? r.playerNames.slice(0, PLAYER_NAMES_MAX).map(String) : [],
          maxPlayers: existing?.maxPlayers ?? DEFAULT_MAX_PLAYERS_PER_INSTANCE,
          createdAt: existing?.createdAt ?? now,
          lastHeartbeat: now,
          closedAt: null,
        };
        this.rooms.set(r.id, room);
        const ci = this.closedOrder.indexOf(r.id);
        if (ci >= 0) this.closedOrder.splice(ci, 1);
      } else {
        this.closeRoom(r.id, now, hostId);
      }
    }
    for (const room of Array.from(this.rooms.values())) {
      if (room.hostId === hostId && room.status === "running" && !reportedIds.has(room.id)) {
        this.closeRoom(room.id, now, hostId);
      }
    }
    this.pruneClosed(now);
    return { reRegister: false, instances: running.length, players };
  }

  /** Mark hosts whose heartbeats stopped as offline and close their rooms. */
  sweepStale(now = new Date()): void {
    const staleBefore = now.getTime() - HOST_STALE_MS;
    for (const host of this.hosts.values()) {
      if (host.status === "online" && host.lastHeartbeat.getTime() < staleBefore) {
        host.status = "offline";
        host.currentInstances = 0;
        host.currentPlayers = 0;
        for (const room of this.rooms.values()) {
          if (room.hostId === host.id && room.status === "running") this.closeRoom(room.id, now, host.id);
        }
      }
    }
    this.pruneClosed(now);
  }

  getHost(id: string): HostRecord | undefined {
    return this.hosts.get(id);
  }

  listHosts(): HostRecord[] {
    return Array.from(this.hosts.values());
  }

  aliveHosts(now = new Date()): HostRecord[] {
    const since = now.getTime() - HOST_STALE_MS;
    return this.listHosts().filter((h) => h.status === "online" && h.lastHeartbeat.getTime() >= since);
  }

  /** A sleeping host answered a create request: it is clearly awake. */
  markHostOnline(id: string, now = new Date()): void {
    const host = this.hosts.get(id);
    if (!host) return;
    host.status = "online";
    host.lastHeartbeat = now;
  }

  /** { online, registered } for /health. */
  census(): { online: number; registered: number } {
    let online = 0;
    for (const h of this.hosts.values()) if (h.status === "online") online++;
    return { online, registered: this.hosts.size };
  }

  // ---- rooms -----------------------------------------------------------------

  getRoom(id: string): RoomRecord | undefined {
    return this.rooms.get(id);
  }

  /** A joinable room of `gameId` on one of `aliveHostIds`: the fullest first, oldest first.
   *  `maxPlayers` is the game's CURRENT cap (a creator lowering it must be
   *  respected even for rooms that were opened under the old value). */
  findJoinableRoom(gameId: string, maxPlayers: number, aliveHostIds: string[]): RoomRecord | undefined {
    const allowed = new Set(aliveHostIds);
    let best: RoomRecord | null = null;
    for (const room of this.rooms.values()) {
      if (room.gameId !== gameId || room.status !== "running" || !allowed.has(room.hostId)) continue;
      if (room.playerCount >= maxPlayers) continue;
      if (!best || room.playerCount > best.playerCount || (room.playerCount === best.playerCount && room.createdAt < best.createdAt)) {
        best = room;
      }
    }
    return best ?? undefined;
  }

  /** Main just asked a host to create a room; remember it before the first heartbeat lands. */
  addRoom(input: { id: string; gameId: string; hostId: string; maxPlayers: number }, now = new Date()): RoomRecord {
    const room: RoomRecord = {
      id: input.id,
      gameId: input.gameId,
      hostId: input.hostId,
      status: "running",
      playerCount: 0,
      playerNames: [],
      maxPlayers: input.maxPlayers,
      createdAt: now,
      lastHeartbeat: now,
      closedAt: null,
    };
    this.rooms.set(room.id, room);
    const ci = this.closedOrder.indexOf(room.id);
    if (ci >= 0) this.closedOrder.splice(ci, 1);
    return room;
  }

  listRooms(gameId?: string): RoomRecord[] {
    const out: RoomRecord[] = [];
    for (const r of this.rooms.values()) if (r.status === "running" && (!gameId || r.gameId === gameId)) out.push(r);
    return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  listRoomsDetailed(): RoomRecord[] {
    return this.listRooms().sort((a, b) => b.playerCount - a.playerCount);
  }

  /** A game was deleted: its rooms are gone from the browser / admin lists at once. */
  forgetRoomsOfGame(gameId: string): number {
    let n = 0;
    for (const [id, room] of Array.from(this.rooms)) {
      if (room.gameId === gameId) { this.rooms.delete(id); n++; }
    }
    return n;
  }

  /** A user was deleted: drop the name from every live roster. */
  removePlayerName(username: string): number {
    let n = 0;
    for (const room of this.rooms.values()) {
      const i = room.playerNames.indexOf(username);
      if (i >= 0) {
        room.playerNames.splice(i, 1);
        room.playerCount = Math.max(0, room.playerCount - 1);
        n++;
      }
    }
    return n;
  }

  /** Plain rows for the admin backup (JSON-safe). */
  snapshotHosts(): Array<Record<string, unknown>> {
    return this.listHosts().map((h) => ({ ...h }));
  }

  snapshotRooms(): Array<Record<string, unknown>> {
    return Array.from(this.rooms.values()).map((r) => ({ ...r, playerNames: [...r.playerNames] }));
  }

  /** Forget everything (tests). */
  clear(): void {
    this.hosts.clear();
    this.rooms.clear();
    this.closedOrder = [];
  }

  // ---- internals -------------------------------------------------------------

  private closeRoom(id: string, now: Date, hostId?: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    if (hostId !== undefined && room.hostId !== hostId) return;
    if (room.status === "running") {
      room.status = "closed";
      room.playerCount = 0;
      room.playerNames = [];
      room.closedAt = now;
      room.lastHeartbeat = now;
      this.closedOrder.push(id);
    }
  }

  private pruneClosed(now: Date): void {
    const cutoff = now.getTime() - CLOSED_RETENTION_MS;
    while (this.closedOrder.length > 0) {
      const oldestId = this.closedOrder[0];
      const oldest = this.rooms.get(oldestId);
      if (!oldest || oldest.status !== "closed") { this.closedOrder.shift(); continue; }
      if (this.closedOrder.length <= CLOSED_MAX && (oldest.closedAt?.getTime() ?? 0) >= cutoff) break;
      this.closedOrder.shift();
      this.rooms.delete(oldestId);
    }
  }
}

/** The process-wide registry. Main is a single instance (the fast store's journal is local disk). */
export const roomRegistry = new RoomRegistry();

// ---- best-effort persistence of HOST REGISTRATIONS (never rooms) ---------------
//
// A Main restart empties the Maps. Hosts re-register on their own within one
// heartbeat (15 s) because heartbeat() answers reRegister=true for an unknown
// host. To avoid a cold "no game servers" window for the FIRST join after a
// restart, registrations are mirrored to server_hosts and loaded at boot as
// offline seeds. Every database call here is fire-and-forget: a down or slow
// database must never delay or fail a registration.

export function mirrorHostRegistration(host: HostRecord): void {
  void prisma.serverHost
    .upsert({
      where: { id: host.id },
      create: {
        id: host.id, label: host.label, url: host.url, priority: host.priority,
        maxInstances: host.maxInstances, status: "online", lastHeartbeat: host.lastHeartbeat,
      },
      update: {
        label: host.label, url: host.url, priority: host.priority,
        maxInstances: host.maxInstances, status: "online", lastHeartbeat: host.lastHeartbeat,
      },
    })
    .catch((e: unknown) => {
      console.warn(`[rooms] host mirror skipped (${e instanceof Error ? e.message : String(e)}) - the in-memory registry is unaffected`);
    });
}

/** Load last known hosts as OFFLINE seeds so a sleeping host can still be woken by URL. */
export async function seedHostsFromDatabase(): Promise<number> {
  try {
    const rows = await prisma.serverHost.findMany({});
    const now = new Date(0); // never alive: lastHeartbeat=epoch fails every alive check
    for (const r of rows) {
      if (roomRegistry.getHost(r.id)) continue;
      roomRegistry.registerHost(
        { id: r.id, label: r.label, url: r.url, priority: r.priority, maxInstances: r.maxInstances },
        now,
      );
      const h = roomRegistry.getHost(r.id)!;
      h.status = "offline";
      h.lastHeartbeat = now;
      h.createdAt = r.createdAt;
    }
    if (rows.length > 0) console.log(`[rooms] seeded ${rows.length} host registration(s) from the database (offline until they heartbeat)`);
    return rows.length;
  } catch (e: unknown) {
    console.warn(`[rooms] host seed skipped (${e instanceof Error ? e.message : String(e)}) - hosts will register on their next heartbeat`);
    return 0;
  }
}
