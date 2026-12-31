// WeildBuild server, feature: realtime (Socket.IO).
// One namespace serves three jobs, all authenticated by the session ticket:
//   presence   - who is online; friends see each other come and go instantly
//   pushes     - social updates, invites, letters, moderation (the Pusher used by features)
//   game rooms - join/leave, player transforms, chat, and the sim owner's world updates
// The server only relays and validates; it never runs game logic or physics.

import type { Server as HttpServer } from "http";
import { Server, type Socket } from "socket.io";
import { loadConfig } from "../../core/config";
import { createLogger } from "../../core/logger";
import { isAllowedOrigin } from "../../core/http";
import { floodLimiter, cleanText, smallJson } from "../../shared/safety";
import { CHAT_MESSAGE_MAX } from "../../shared/constants";
import type { Services, Pusher } from "../../services";
import type { Room, RoomPlayer } from "../gamehost/rooms";

const log = createLogger("realtime");
const MAX_VECTOR = 100_000;
const MAX_PARTS_PER_MESSAGE = 400;
const MAX_OP_BYTES = 32_000;

export interface RealtimeHandle {
  pusher: Pusher;
  /** Number of connected sockets. */
  size(): number;
  close(): Promise<void>;
}

interface PlayerState {
  x: number; y: number; z: number; yaw: number;
  walking: boolean; jumping: boolean; sprint: boolean;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_VECTOR ? v : null;
}

/** Validate a player transform; null when malformed. */
export function validPlayerState(p: unknown): PlayerState | null {
  if (!p || typeof p !== "object") return null;
  const o = p as Record<string, unknown>;
  const x = num(o.x), y = num(o.y), z = num(o.z), yaw = num(o.yaw);
  if (x === null || y === null || z === null || yaw === null) return null;
  return { x, y, z, yaw, walking: o.walking === true, jumping: o.jumping === true, sprint: o.sprint === true };
}

/** Validate a world-parts batch from the sim owner; null when malformed. */
export function validPartsBatch(parts: unknown): Array<{ id: string; p: [number, number, number]; r: [number, number, number] }> | null {
  if (!Array.isArray(parts) || parts.length > MAX_PARTS_PER_MESSAGE) return null;
  const out: Array<{ id: string; p: [number, number, number]; r: [number, number, number] }> = [];
  for (const raw of parts) {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const [px, py, pz] = Array.isArray(o.p) ? o.p : [];
    const [rx, ry, rz] = Array.isArray(o.r) ? o.r : [];
    const x = num(px), y = num(py), z = num(pz), a = num(rx), b = num(ry), c = num(rz);
    if (typeof o.id !== "string" || o.id.length === 0 || o.id.length > 64 || x === null || y === null || z === null || a === null || b === null || c === null) return null;
    out.push({ id: o.id, p: [x, y, z], r: [a, b, c] });
  }
  return out;
}

export function attachRealtime(httpServer: HttpServer, services: Services): RealtimeHandle {
  const io = new Server(httpServer, {
    cors: { origin: (origin, cb) => cb(null, isAllowedOrigin(origin)), methods: ["GET", "POST"], credentials: true },
    pingTimeout: 60_000,
    pingInterval: 25_000,
    maxHttpBufferSize: 1_000_000,
    serveClient: false,
  });

  // username -> socket ids (several tabs = several sockets)
  const online = new Map<string, Set<string>>();
  const usernameOf = new Map<string, string>();

  const pusher: Pusher = {
    toUser(username, event, payload) {
      const ids = online.get(username);
      if (!ids) return 0;
      let n = 0;
      for (const id of ids) {
        io.to(id).emit(event, payload);
        n += 1;
      }
      return n;
    },
    toAll(event, payload) {
      const n = io.sockets.sockets.size;
      io.emit(event, payload);
      return n;
    },
    isOnline: (username) => online.has(username),
    socketCount: () => io.sockets.sockets.size,
    disconnectUser(username) {
      const ids = online.get(username);
      if (!ids) return 0;
      let n = 0;
      for (const id of ids) {
        const s = io.sockets.sockets.get(id);
        if (s) s.disconnect(true);
        n += 1;
      }
      return n;
    },
  };

  const setOnline = (socket: Socket): void => {
    const username = socket.data.username as string;
    usernameOf.set(socket.id, username);
    let set = online.get(username);
    const wasOffline = !set;
    if (!set) {
      set = new Set();
      online.set(username, set);
    }
    set.add(socket.id);
    if (wasOffline) announcePresence(username, true);
  };

  const setOffline = (socket: Socket): void => {
    const username = usernameOf.get(socket.id);
    if (!username) return;
    usernameOf.delete(socket.id);
    const set = online.get(username);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      online.delete(username);
      announcePresence(username, false);
    }
  };

  /** Tell the user's friends (the ones online) that this user is now online/offline. */
  const announcePresence = (username: string, isOnline: boolean): void => {
    void services.users
      .get(username)
      .then((user) => {
        for (const friend of user?.friends || []) pusher.toUser(friend, "presence", { username, online: isOnline });
      })
      .catch(() => undefined);
  };

  // ---- authentication -------------------------------------------------------------------------
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== "string" || token.length === 0) return next(new Error("Invalid session ticket"));
      const username = await services.sessions.verify(token);
      if (!username) return next(new Error("Invalid session ticket"));
      socket.data.username = username;
      socket.data.token = token;
      return next();
    } catch {
      return next(new Error("Invalid session ticket"));
    }
  });

  // ---- connection --------------------------------------------------------------------------------
  const stateFlood = floodLimiter(90, 2_000);
  const chatFlood = floodLimiter(5, 5_000);
  const partsFlood = floodLimiter(30, 1_000);
  const msgFlood = floodLimiter(400, 10_000);

  io.on("connection", (socket: Socket) => {
    const username = socket.data.username as string;
    setOnline(socket);
    socket.emit("ready", { username, serverVersion: loadConfig().version });
    log.debug("socket connected", { username });

    const roomOf = (): Room | undefined => services.rooms.roomOfSocket(socket.id);
    const inRoom = (roomId: unknown): Room | undefined => {
      const room = roomOf();
      if (!room || (typeof roomId === "string" && roomId !== room.id)) {
        socket.emit("room:error", { code: "not_in_room", message: "You are not in a game session." });
        return undefined;
      }
      return room;
    };

    socket.on("room:join", (payload: { roomId?: string; gameId?: string; maxPlayers?: number; avatar?: unknown }) => {
      if (!msgFlood(username)) return;
      try {
        const avatar = smallJson(payload?.avatar, 8_000) ? payload.avatar : null;
        let room: Room;
        if (typeof payload?.roomId === "string" && payload.roomId.length > 0) {
          room = services.rooms.join(payload.roomId, { id: socket.id, username, avatar });
        } else if (typeof payload?.gameId === "string") {
          room = services.rooms.findOrCreate(payload.gameId, typeof payload.maxPlayers === "number" ? payload.maxPlayers : undefined);
          room = services.rooms.join(room.id, { id: socket.id, username, avatar });
        } else {
          socket.emit("room:error", { code: "bad_request", message: "roomId or gameId is required." });
          return;
        }
        socket.join(`room:${room.id}`);
        const me = room.players.get(socket.id)!;
        socket.emit("room:joined", {
          roomId: room.id,
          gameId: room.gameId,
          isAuthority: me.isAuthority,
          players: Array.from(room.players.values()).map(publicPlayer),
        });
        socket.to(`room:${room.id}`).emit("room:playerJoined", publicPlayer(me));
        log.debug("player joined room", { username, room: room.id, gameId: room.gameId });
      } catch (e) {
        const err = e as { code?: string; message?: string };
        socket.emit("room:error", { code: err.code || "join_failed", message: err.message || "Could not join the session." });
      }
    });

    socket.on("room:leave", () => {
      services.rooms.leave(socket.id, "leave"); // the room manager's playerLeft event notifies the others
      for (const r of socket.rooms) if (r.startsWith("room:")) socket.leave(r);
      socket.emit("room:left", {});
    });

    socket.on("room:state", (payload: { roomId?: string } & Record<string, unknown>) => {
      if (!stateFlood(username)) return;
      const room = inRoom(payload?.roomId);
      if (!room) return;
      const state = validPlayerState(payload);
      if (!state) return;
      socket.to(`room:${room.id}`).emit("room:playerState", { id: socket.id, username, ...state });
    });

    socket.on("room:parts", (payload: { roomId?: string; seq?: number; parts?: unknown }) => {
      if (!partsFlood(username)) return;
      const room = inRoom(payload?.roomId);
      if (!room) return;
      const me = room.players.get(socket.id);
      if (!me?.isAuthority) return;
      const parts = validPartsBatch(payload.parts);
      if (!parts) return;
      socket.to(`room:${room.id}`).emit("room:parts", { seq: typeof payload.seq === "number" ? payload.seq : 0, parts });
    });

    socket.on("room:op", (payload: { roomId?: string; op?: unknown }) => {
      if (!msgFlood(username)) return;
      const room = inRoom(payload?.roomId);
      if (!room) return;
      const me = room.players.get(socket.id);
      if (!me?.isAuthority) return;
      if (!Array.isArray(payload.op) || payload.op.length === 0 || JSON.stringify(payload.op).length > MAX_OP_BYTES) return;
      socket.to(`room:${room.id}`).emit("room:op", { op: payload.op });
    });

    socket.on("room:chat", (payload: { roomId?: string; message?: unknown }) => {
      if (!chatFlood(username)) return;
      const room = inRoom(payload?.roomId);
      if (!room) return;
      const text = cleanText(payload.message, CHAT_MESSAGE_MAX);
      if (!text) return;
      io.to(`room:${room.id}`).emit("room:chat", { id: `${Date.now()}-${socket.id.slice(0, 6)}`, username, message: text, timestamp: Date.now() });
    });

    socket.on("disconnect", () => {
      services.rooms.leave(socket.id, "disconnect"); // playerLeft is broadcast by the manager subscription below
      setOffline(socket);
      log.debug("socket disconnected", { username });
    });

    socket.on("error", (err: unknown) => {
      log.warn("socket error", { username, error: err instanceof Error ? err : new Error(String(err)) });
    });
  });

  // Room manager events that need a broadcast: one place for every "who left / who owns the sim / room gone".
  // The socket leaves the Socket.IO room BEFORE this fires on a manual leave, so the ex-player never gets it;
  // on a disconnect Socket.IO has already removed it. Either way the message reaches exactly the others.
  services.rooms.on((event) => {
    if (event.type === "playerLeft") {
      io.to(`room:${event.room.id}`).emit("room:playerLeft", { id: event.player.id, username: event.player.username, reason: event.reason });
    } else if (event.type === "authorityChanged") {
      io.to(`room:${event.room.id}`).emit("room:authority", { id: event.player.id, username: event.player.username });
    } else if (event.type === "roomClosed" && event.reason === "gameDeleted") {
      io.to(`room:${event.room.id}`).emit("room:closed", { reason: "gameDeleted", message: "This game was removed by its creator." });
    }
  });

  // Cross-feature pushes.
  services.events.on("auth:revoked", ({ username }) => {
    pusher.toUser(username, "auth:revoked", { username });
    pusher.disconnectUser(username);
  });
  services.events.on("moderation", (m) => {
    if (m.action === "warn") pusher.toUser(m.username, "moderation:warning", { message: m.message || "You have received a warning from the WeildBuild team.", from: "WeildBuild Team" });
    if (m.action === "ban") {
      pusher.toUser(m.username, "moderation:banned", { reason: m.reason || "No reason given", until: m.until });
      setTimeout(() => pusher.disconnectUser(m.username), 300);
    }
  });
  services.events.on("announcement", (a) => {
    const payload = { title: a.title, message: a.message, from: a.from, category: a.category };
    if (a.usernames === "all") pusher.toAll("announcement:new", payload);
    else for (const u of a.usernames) pusher.toUser(u, "announcement:new", payload);
  });
  services.events.on("notification:created", ({ username }) => {
    void services.notifications.listFor(username, 50).then((list) => pusher.toUser(username, "notifications:changed", { unread: list.filter((n) => !n.read).length }));
  });

  return {
    pusher,
    size: () => io.sockets.sockets.size,
    close: () => new Promise<void>((resolve) => io.close(() => resolve())),
  };
}

export function publicPlayer(p: RoomPlayer): { id: string; username: string; avatar: unknown; isAuthority: boolean } {
  return { id: p.id, username: p.username, avatar: p.avatar, isAuthority: p.isAuthority };
}
