// WeildBuild server, feature: game rooms (the "mini servers").
// A room is ONE running session of one game for up to maxPlayers players. Rooms live in
// memory only: nothing about a running room is ever written to the database, so joining
// or leaving can never hide a game or block anybody else's reads. Rooms are disposed
// `emptyGraceMs` after the last player leaves; a join during the grace period lands in
// the same room again.
//
// The room manager is pure (no sockets, no timers it does not own), so it is fully unit
// tested. The socket layer (socket.ts) feeds it players and relays its events.

import crypto from "crypto";
import { MAX_PLAYERS_PER_ROOM, ROOM_EMPTY_GRACE_MS } from "../../shared/constants";
import { errors } from "../../core/errors";

export interface RoomPlayer {
  /** Socket id; the key inside a room. */
  id: string;
  username: string;
  avatar: unknown;
  /** True for the ONE player whose client simulates dynamic parts and scripted world changes. */
  isAuthority: boolean;
  joinedAt: number;
}

export interface Room {
  id: string;
  gameId: string;
  maxPlayers: number;
  createdAt: number;
  /** null while players are inside; set when the room becomes empty. */
  emptySince: number | null;
  players: Map<string, RoomPlayer>;
}

export type RoomEvent =
  | { type: "playerJoined"; room: Room; player: RoomPlayer }
  | { type: "playerLeft"; room: Room; player: RoomPlayer; reason: "leave" | "disconnect" }
  | { type: "authorityChanged"; room: Room; player: RoomPlayer }
  | { type: "roomClosed"; room: Room; reason: "empty" | "gameDeleted" | "shutdown" };

export type RoomEventListener = (event: RoomEvent) => void;

export interface RoomStats {
  rooms: number;
  players: number;
  byGame: Record<string, number>;
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  /** socket id -> room id, so a socket is in at most one room and lookups are O(1). */
  private socketRoom = new Map<string, string>();
  private listeners = new Set<RoomEventListener>();
  private sweeper: NodeJS.Timeout | null = null;
  private emptyGraceMs: number;

  constructor(opts: { emptyGraceMs?: number } = {}) {
    this.emptyGraceMs = opts.emptyGraceMs ?? ROOM_EMPTY_GRACE_MS;
  }

  on(listener: RoomEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RoomEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // a listener must never break the room
      }
    }
  }

  /** Start the background sweep (call once when the server is ready). */
  start(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 2_000);
    this.sweeper.unref();
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** Find a joinable room for a game or create one. Never throws except for invalid input. */
  findOrCreate(gameId: string, maxPlayers?: number): Room {
    return this.findOrCreateWithStatus(gameId, maxPlayers).room;
  }

  /** Like findOrCreate, but also says whether the room was created by this call. */
  findOrCreateWithStatus(gameId: string, maxPlayers?: number): { room: Room; created: boolean } {
    if (typeof gameId !== "string" || gameId.length === 0 || gameId.length > 64) throw errors.badRequest("Invalid game id");
    for (const room of this.rooms.values()) {
      if (room.gameId === gameId && room.players.size < room.maxPlayers && room.emptySince === null) return { room, created: false };
    }
    // Reuse a room in its empty grace period so a quick re-join keeps the same room id.
    for (const room of this.rooms.values()) {
      if (room.gameId === gameId && room.players.size === 0) {
        room.emptySince = null;
        return { room, created: false };
      }
    }
    const id = crypto.randomBytes(8).toString("hex");
    const room: Room = {
      id,
      gameId,
      maxPlayers: Math.min(Math.max(maxPlayers || MAX_PLAYERS_PER_ROOM, 1), 50),
      createdAt: Date.now(),
      emptySince: null,
      players: new Map(),
    };
    this.rooms.set(id, room);
    return { room, created: true };
  }

  get(id: string): Room | undefined {
    return this.rooms.get(id);
  }

  roomOfSocket(socketId: string): Room | undefined {
    const rid = this.socketRoom.get(socketId);
    return rid ? this.rooms.get(rid) : undefined;
  }

  /** True when the room exists, is not full and is not waiting to be disposed. */
  isJoinable(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return !!room && room.players.size < room.maxPlayers && room.emptySince === null;
  }

  /** Join a specific room (invite). Throws when the room is gone or full. */
  join(roomId: string, player: Omit<RoomPlayer, "isAuthority" | "joinedAt">): Room {
    const room = this.rooms.get(roomId);
    if (!room || room.gameId === undefined) throw errors.notFound("That session has ended.");
    if (room.players.size >= room.maxPlayers) throw errors.conflict("That session is full.", "room_full");
    return this.add(room, player);
  }

  private add(room: Room, player: Omit<RoomPlayer, "isAuthority" | "joinedAt">): Room {
    if (this.socketRoom.has(player.id)) this.leave(player.id, "leave");
    const first = room.players.size === 0;
    const entry: RoomPlayer = { ...player, isAuthority: first, joinedAt: Date.now() };
    room.players.set(player.id, entry);
    room.emptySince = null;
    this.socketRoom.set(player.id, room.id);
    this.emit({ type: "playerJoined", room, player: entry });
    if (first) this.emit({ type: "authorityChanged", room, player: entry });
    return room;
  }

  /** Remove a socket from whatever room it is in. Returns the room and player, or null. */
  leave(socketId: string, reason: "leave" | "disconnect"): { room: Room; player: RoomPlayer } | null {
    const room = this.roomOfSocket(socketId);
    if (!room) return null;
    const player = room.players.get(socketId);
    if (!player) return null;
    room.players.delete(socketId);
    this.socketRoom.delete(socketId);
    const wasAuthority = player.isAuthority;
    player.isAuthority = false;
    if (room.players.size === 0) {
      room.emptySince = Date.now();
    } else if (wasAuthority) {
      // Ownership of the world simulation moves to the player who has been in the room longest.
      const next = Array.from(room.players.values()).sort((a, b) => a.joinedAt - b.joinedAt)[0];
      next.isAuthority = true;
      this.emit({ type: "authorityChanged", room, player: next });
    }
    this.emit({ type: "playerLeft", room, player, reason });
    return { room, player };
  }

  /** Every room of a game is closed immediately (the game was deleted). */
  closeGame(gameId: string): number {
    let n = 0;
    for (const room of Array.from(this.rooms.values())) {
      if (room.gameId !== gameId) continue;
      this.dispose(room, "gameDeleted");
      n += 1;
    }
    return n;
  }

  private dispose(room: Room, reason: "empty" | "gameDeleted" | "shutdown"): void {
    for (const id of Array.from(room.players.keys())) {
      room.players.delete(id);
      this.socketRoom.delete(id);
    }
    this.rooms.delete(room.id);
    this.emit({ type: "roomClosed", room, reason });
  }

  /** Dispose rooms that have been empty for longer than the grace period. */
  sweep(now = Date.now()): number {
    let n = 0;
    for (const room of Array.from(this.rooms.values())) {
      if (room.players.size === 0 && room.emptySince !== null && now - room.emptySince > this.emptyGraceMs) {
        this.dispose(room, "empty");
        n += 1;
      }
    }
    return n;
  }

  /** Close everything (server shutdown). */
  shutdown(): void {
    for (const room of Array.from(this.rooms.values())) this.dispose(room, "shutdown");
    this.stop();
  }

  list(): Array<{ id: string; gameId: string; players: number; maxPlayers: number; playerNames: string[]; created: number }> {
    return Array.from(this.rooms.values()).map((r) => ({
      id: r.id,
      gameId: r.gameId,
      players: r.players.size,
      maxPlayers: r.maxPlayers,
      playerNames: Array.from(r.players.values()).map((p) => p.username),
      created: r.createdAt,
    }));
  }

  stats(): RoomStats {
    const byGame: Record<string, number> = {};
    let players = 0;
    for (const r of this.rooms.values()) {
      players += r.players.size;
      byGame[r.gameId] = (byGame[r.gameId] || 0) + 1;
    }
    return { rooms: this.rooms.size, players, byGame };
  }
}
