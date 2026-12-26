// ═══════════════════════════════════════════════════════════
// WeildBuild REALTIME SERVER
// ═══════════════════════════════════════════════════════════
//
// Presence, friend events, DM push and fallback in-browser
// multiplayer rooms. Ported 1:1 from the original
// socket-server/server.js, same event names, same payload
// shapes (the client depends on them), plus two additions:
//
//   NEW • JWT handshake auth: clients connect with
//         io(url, { auth: { token: "<jwt>" } }). The ticket is
//         verified locally against the shared AUTH_SECRET (no
//         round-trip to Main). The verified username is stored
//         in socket.data.username and is the ONLY trusted
//         identity, usernames inside payloads are ignored
//         (anti-spoofing).
//   NEW • dm:new, push "you have a new DM" to a recipient.
//
// Events (identical wire format to the old server):
//   • user:online      , client emits { username } on connect
//   • friend:request   , routed to a specific user by username
//   • friend:accepted  , routed to a specific user by username
//   • game:invite      , multiplayer invite push, routed by username (NEW)
//   • game:join        , join a game room, broadcast player list
//   • game:move        , broadcast position/rotation to the room
//   • game:chat        , broadcast a chat message to the room
//   • game:leave       , leave the game room
//   • disconnect       , cleanup username index + all game rooms

import { isGuestName, cleanText, floodLimiter, smallJson } from "../shared/safety";
import { sessionStillValid, mayContact } from "../shared/main-client";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { Server, Socket } from "socket.io";
import { config, assertSecrets, SERVER_VERSION } from "../shared/config";
import { isAllowedOrigin } from "../shared/http";
import { verifyTicket } from "../shared/jwt";

// dotenv is loaded by the shared config import (config.ts calls
// dotenv.config() for local dev; Render injects env vars directly).
assertSecrets("realtime"); // warns if AUTH_SECRET is missing, tickets then fail closed

const PORT = config.realtimePort;

// ─── In-memory state (same shape as the old server) ───
// username -> socket.id (routing friend requests / DM push)
const usernameToSocketId = new Map<string, string>();
// socket.id -> username (cleanup on disconnect)
const socketIdToUsername = new Map<string, string>();

interface PlayerState {
  socketId: string;
  username: string;
  avatar: unknown; // AvatarData from the client, opaque to this relay
  position: number[];
  rotation: number[];
}
// gameId -> Map<socketId, PlayerState>
const gameRooms = new Map<string, Map<string, PlayerState>>();

// ─── Wire payload types (permissive: the client may omit fields) ───
interface UserOnlinePayload { username?: string }
interface FriendRequestPayload { from?: string; to?: string }
interface FriendAcceptedPayload { username?: string; friend?: string }
interface DmNewPayload { from?: string; to?: string }
interface GameInvitePayload { from?: string; to?: string; gameId?: string; gameName?: string; instanceId?: string }
interface GameJoinPayload { gameId?: string; username?: string; avatar?: unknown }
interface GameMovePayload { gameId?: string; position?: number[]; rotation?: number[] }
interface GameChatPayload { gameId?: string; username?: string; message?: string }
interface GameLeavePayload { gameId?: string }

/** Verified identity from the handshake JWT, payload usernames are NEVER trusted. */
function verifiedUsername(socket: Socket): string | undefined {
  const u: string | undefined = socket.data?.username;
  return u;
}

// ─── Helpers ───
function getPlayersInGame(gameId: string): PlayerState[] {
  const room = gameRooms.get(gameId);
  if (!room) return [];
  return Array.from(room.values()).map((p) => ({
    socketId: p.socketId,
    username: p.username,
    avatar: p.avatar,
    position: p.position,
    rotation: p.rotation,
  }));
}

function broadcastPlayerList(gameId: string): void {
  const players = getPlayersInGame(gameId);
  io.to(`game:${gameId}`).emit("game:players", players);
}

/**
 * Remove a socket from a game room and notify the room
 * (game:playerLeft + game:playerList). Returns the removed
 * player, or undefined if the socket wasn't in the room.
 */
function leaveGameRoom(socket: Socket, gameId: string): PlayerState | undefined {
  const room = gameRooms.get(gameId);
  if (!room || !room.has(socket.id)) return undefined;
  const player = room.get(socket.id);
  room.delete(socket.id);
  socket.leave(`game:${gameId}`);
  io.to(`game:${gameId}`).emit("game:playerLeft", {
    socketId: socket.id,
    username: player ? player.username : undefined,
  });
  broadcastPlayerList(gameId);
  if (room.size === 0) gameRooms.delete(gameId);
  return player;
}

// ─── HTTP server with health check ───
const realtimeStartedAt = Date.now();
const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
  // Render pings this endpoint to check if the service is alive.
  // v1.3: allow any origin so the WB Admin CTRL desktop app can
  // poll uptime too (plain GET, no credentials, safe for *).
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      service: "weildbuild-realtime",
      version: SERVER_VERSION,
      connectedUsers: usernameToSocketId.size,
      activeGames: gameRooms.size,
      uptimeSeconds: Math.floor((Date.now() - realtimeStartedAt) / 1000),
      timestamp: new Date().toISOString(),
    }));
    return;
  }

  // ─── v1.4.7: Main → Realtime moderation push ───
  // The Main Server calls this the INSTANT an admin warns/bans a player,
  // so the pop-up lands on the player's screen with zero polling delay.
  // Auth: the shared INTERNAL_TOKEN header (same scheme Main ↔ game hosts
  // already use, never exposed to clients).
  if (req.url === "/internal/moderation" && req.method === "POST") {
    const token = req.headers["x-internal-token"];
    if (!config.internalToken || token !== config.internalToken) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      let delivered = false;
      try {
        const { action, username, message, reason, from } = JSON.parse(body || "{}");
        if (typeof username === "string" && username) {
          if (action === "warn") {
            const sid = usernameToSocketId.get(username);
            if (sid) {
              io.to(sid).emit("moderation:warning", {
                message: typeof message === "string" ? message : "You have received a warning from the WeildBuild team.",
                from: typeof from === "string" ? from : "WeildBuild Team",
              });
              delivered = true;
              console.log(`[moderation] warning pushed to ${username}`);
            }
          } else if (action === "ban") {
            // Deliver the ban event to EVERY socket of that user (multiple
            // tabs), then force-disconnect them all, a banned player is
            // off the platform immediately.
            const targets: string[] = [];
            for (const [sid, name] of socketIdToUsername.entries()) {
              if (name === username) targets.push(sid);
            }
            for (const sid of targets) {
              io.to(sid).emit("moderation:banned", {
                reason: typeof reason === "string" && reason ? reason : "No reason given",
              });
            }
            delivered = targets.length > 0;
            if (delivered) console.log(`[moderation] ban pushed to ${username} (${targets.length} socket(s))`);
            // Disconnect after a beat so the event flushes through the
            // websocket before the door closes.
            setTimeout(() => {
              for (const sid of targets) {
                const s = io.sockets.sockets.get(sid);
                if (s) s.disconnect(true);
              }
            }, 500);
          }
          // "unban": the player was disconnected at ban time and their
          // sessions are gone, there is nobody online to notify. Their
          // next login simply works again. Nothing to do here.
        }
      } catch {
        // Malformed body, answer 400 below.
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad request" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, delivered }));
    });
    return;
  }

  // ─── v1.9.0: Main → Realtime announcement push ───
  // The top admin sends a "WeildBuild Update" letter via Main; Main saves
  // the inbox copies and then calls this so ONLINE players get the small
  // toast (and the clickable letter) instantly. Auth: the shared
  // INTERNAL_TOKEN header, exactly like /internal/moderation.
  if (req.url === "/internal/announcement" && req.method === "POST") {
    const token = req.headers["x-internal-token"];
    if (!config.internalToken || token !== config.internalToken) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk; if (body.length > 100_000) req.destroy(); });
    req.on("end", () => {
      let delivered = 0;
      try {
        const { usernames, title, message, from, category } = JSON.parse(body || "{}");
        const letterTitle = typeof title === "string" && title ? title : "WeildBuild Update";
        const letterMessage = typeof message === "string" ? message : "";
        const letterFrom = typeof from === "string" && from ? from : "WeildBuild Team";
        // v1.9.3: the announcement category (WeildBuild Update, Notice,
        // custom text, ...). Forwarded so the client letter shows the
        // right heading. Falls back to the classic label.
        const letterCategory = typeof category === "string" && category ? category : "WeildBuild Update";
        if (letterMessage && (usernames === "all" || Array.isArray(usernames))) {
          const payload = { title: letterTitle, message: letterMessage, from: letterFrom, category: letterCategory };
          if (usernames === "all") {
            // Every connected socket (io.emit reaches all authenticated clients)
            delivered = io.sockets.sockets.size;
            io.emit("announcement:new", payload);
          } else {
            // Every socket of the listed usernames (a user may have several tabs)
            const wanted = new Set(usernames as string[]);
            for (const [sid, name] of socketIdToUsername.entries()) {
              if (wanted.has(name)) {
                io.to(sid).emit("announcement:new", payload);
                delivered++;
              }
            }
          }
          console.log(`[announcement] "${letterTitle}" pushed to ${delivered} socket(s)` +
            (usernames === "all" ? " (broadcast)" : ""));
        }
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad request" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, delivered }));
    });
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

// ─── Socket.IO server ───
// CORS: configured origins AND any Render URL (preview/prod).
// Requests with no Origin header (desktop app, curl) are allowed.
// same policy as the Main Server.
function originAllowed(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void
): void {
  if (!origin) return callback(null, true);
  if (isAllowedOrigin(origin)) return callback(null, true); // v1.3.2: shared checker (localhost any port + tauri + configured + onrender)
  return callback(null, false);
}

const io = new Server(httpServer, {
  cors: {
    origin: originAllowed,
    methods: ["GET", "POST"],
    credentials: true,
  },
  // Long ping intervals because Render's load balancer might otherwise
  // think the connection is dead and close it (same as old server).
  pingTimeout: 60000,
  pingInterval: 25000,
  // Allow large payloads (avatar data can be chunky)
  maxHttpBufferSize: 1e6,
});

// ─── JWT handshake auth (NEW) ───
// Client connects with io(url, { auth: { token: "<jwt>" } }).
// Invalid/missing ticket → connection REJECTED.
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || token.length === 0) {
      return next(new Error("Invalid session ticket"));
    }
    const ticket = await verifyTicket(token);
    if (!ticket || !ticket.username) {
      return next(new Error("Invalid session ticket"));
    }
    // Verified identity for the lifetime of this socket
    if (!(await sessionStillValid(token))) return next(new Error("Invalid session ticket"));
    socket.data.username = ticket.username;
    next();
  } catch {
    next(new Error("Invalid session ticket")); // fail closed
  }
});

// Drop players who were banned or signed out after connecting.
setInterval(async () => {
  for (const socket of io.sockets.sockets.values()) {
    if (!(await sessionStillValid(socket.handshake.auth.token))) socket.disconnect(true);
  }
}, 60_000).unref();

const chatFlood = floodLimiter(5, 5000);
const pingFlood = floodLimiter(10, 10_000);

// ─── Connection handler ───
io.on("connection", (socket: Socket) => {
  console.log(`[connect] ${verifiedUsername(socket) || socket.id} (${socket.id})`);

  // ─── User presence ───
  socket.on("user:online", (_payload: UserOnlinePayload) => {
    // Anti-spoof: username comes from the verified JWT, never the payload.
    const username = verifiedUsername(socket);
    if (!username) return;
    console.log(`[user:online] ${username} (${socket.id})`);
    socketIdToUsername.set(socket.id, username);
    usernameToSocketId.set(username, socket.id);
  });

  // ─── Friend request routing ───
  // Client emits: socket.emit("friend:request", { from, to })
  // Server routes to the target user's socket by username.
  socket.on("friend:request", async (payload: FriendRequestPayload) => {
    const { from, to } = payload;
    if (!from || !to) return;
    if (from !== verifiedUsername(socket)) return; // anti-spoof
    if (!pingFlood(from) || !(await mayContact(from, to, "request"))) return;
    const targetSocketId = usernameToSocketId.get(to);
    if (targetSocketId) {
      io.to(targetSocketId).emit("friend:request", { from, to });
      console.log(`[friend:request] ${from} → ${to}`);
    } else {
      // Target user is offline, they'll see the request on next login
      // (the HTTP API persists it to the database)
      console.log(`[friend:request] ${from} → ${to} (offline, not relayed)`);
    }
  });

  socket.on("friend:accepted", async (payload: FriendAcceptedPayload) => {
    // 'username' accepted 'friend's request, notify 'friend'
    const { username, friend } = payload;
    if (!username || !friend) return;
    if (username !== verifiedUsername(socket)) return; // anti-spoof
    if (!pingFlood(username) || !(await mayContact(username, friend, "friend"))) return;
    const targetSocketId = usernameToSocketId.get(friend);
    if (targetSocketId) {
      io.to(targetSocketId).emit("friend:accepted", { username, friend });
      console.log(`[friend:accepted] ${username} accepted ${friend}'s request`);
    }
  });

  // ─── DM push (NEW) ───
  // The sender's client emits this AFTER the HTTP DM send succeeds;
  // the recipient then refreshes their chat.
  socket.on("dm:new", async (payload: DmNewPayload) => {
    const { from, to } = payload;
    if (!from || !to) return;
    if (from !== verifiedUsername(socket)) return; // anti-spoof
    if (!pingFlood(from) || !(await mayContact(from, to, "friend"))) return;
    const targetSocketId = usernameToSocketId.get(to);
    if (targetSocketId) {
      io.to(targetSocketId).emit("dm:new", { from, to });
      console.log(`[dm:new] ${from} → ${to}`);
    } else {
      // Recipient offline, they'll fetch the DM on next login
      console.log(`[dm:new] ${from} → ${to} (offline, not relayed)`);
    }
  });

  // ─── Game invite push (NEW, user request) ───
  // "Invite friend" inside a multiplayer game: the sender emits
  // { to, gameId, gameName }. The recipient gets an instant notification
  // pop-up (same delivery style as announcements). Sender identity comes
  // from the verified session (payload 'from' is ignored) - anti-spoof.
  // The HTTP /friends game_invite call PERSISTS the invite to the
  // recipient's inbox, so this push is only the instant-delivery path.
  socket.on("game:invite", async (payload: GameInvitePayload) => {
    const from = verifiedUsername(socket);
    const { to, gameId, gameName, instanceId } = payload;
    if (!from || !to || !gameId) return;
    if (!pingFlood(from) || !(await mayContact(from, to, "friend"))) return;
    const targetSocketId = usernameToSocketId.get(to);
    if (targetSocketId) {
      // (user request) pass the inviter's instanceId so the recipient can
      // join the SAME session via /instances/join { gameId, instanceId }.
      const safeName = cleanText(String(gameName || "a game").slice(0, 50));
      io.to(targetSocketId).emit("game:invite", { from, to, gameId: String(gameId).slice(0, 64), gameName: safeName, instanceId: String(instanceId || "").slice(0, 64) || undefined });
      console.log(`[game:invite] ${from} → ${to} (${gameName || gameId})`);
    } else {
      console.log(`[game:invite] ${from} → ${to} (offline, not relayed)`);
    }
  });

  // ─── Multiplayer game events ───
  socket.on("game:join", (payload: GameJoinPayload) => {
    const { gameId, avatar } = payload;
    // Anti-spoof: the stored/broadcast username is the verified identity.
    const username = verifiedUsername(socket);
    if (!gameId || !username) return;
    console.log(`[game:join] ${username} → game ${gameId}`);

    // Leave any previous game room first
    for (const [gid] of gameRooms.entries()) {
      leaveGameRoom(socket, gid);
    }

    // Join the new game room
    socket.join(`game:${gameId}`);
    let room = gameRooms.get(gameId);
    if (!room) {
      room = new Map();
      gameRooms.set(gameId, room);
    }
    room.set(socket.id, {
      socketId: socket.id,
      username, // verified username (anti-spoof)
      avatar: smallJson(avatar) ? avatar || null : null,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
    });

    // Send current player list to the joining user
    socket.emit("game:players", getPlayersInGame(gameId));
    // Notify everyone else in the room
    socket.to(`game:${gameId}`).emit("game:playerJoined", {
      socketId: socket.id,
      username,
      avatar: smallJson(avatar) ? avatar || null : null,
    });
    broadcastPlayerList(gameId);
  });

  socket.on("game:move", (payload: GameMovePayload) => {
    const { gameId, position, rotation } = payload;
    if (!gameId) return;
    const room = gameRooms.get(gameId);
    if (!room) return;
    const player = room.get(socket.id);
    if (!player) return;
    if (!Array.isArray(position) || !Array.isArray(rotation)) return;
    player.position = position;
    player.rotation = rotation;
    // Broadcast to everyone else in the room (not the sender, they
    // already moved locally)
    socket.to(`game:${gameId}`).emit("game:playerMoved", {
      socketId: socket.id,
      username: player.username,
      position,
      rotation,
    });
  });

  socket.on("game:chat", (payload: GameChatPayload) => {
    const { gameId, message } = payload;
    // Anti-spoof: the broadcast username is the verified identity.
    const username = verifiedUsername(socket);
    if (!gameId || !username || !message || typeof message !== "string") return;
    // v1.2.1 security fix: the sender must actually be IN the game room
    // (game:move already enforced this; chat did not, so any authenticated
    // socket could spam any game by id), and messages are capped (the
    // client caps at 200 chars; the socket limit alone was 1 MB).
    const room = gameRooms.get(gameId);
    if (!room || !room.has(socket.id)) return;
    const text = cleanText(message.slice(0, 200).trim());
    if (!text || isGuestName(username) || !chatFlood(username)) return;
    // Broadcast chat to everyone in the room (including sender for
    // echo confirmation)
    io.to(`game:${gameId}`).emit("game:chat", {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      username,
      message: text,
      timestamp: Date.now(),
    });
  });

  socket.on("game:leave", (payload: GameLeavePayload) => {
    const { gameId } = payload;
    if (!gameId) return;
    const player = leaveGameRoom(socket, gameId);
    if (player) {
      console.log(`[game:leave] ${player.username} left game ${gameId}`);
    }
  });

  // ─── Disconnect cleanup ───
  socket.on("disconnect", () => {
    const username = socketIdToUsername.get(socket.id);
    console.log(`[disconnect] ${username || socket.id}`);

    // Remove from username index, with stale-connection guard:
    // only delete if this socket.id is the CURRENT one for the username
    // (prevents a stale reconnect from wiping a fresh connection).
    if (username) {
      if (usernameToSocketId.get(username) === socket.id) {
        usernameToSocketId.delete(username);
      }
      socketIdToUsername.delete(socket.id);
    }

    // Remove from all game rooms
    for (const [gameId] of gameRooms.entries()) {
      leaveGameRoom(socket, gameId);
    }
  });

  socket.on("error", (err: unknown) => {
    console.error(`[error] ${socket.id}:`, err);
  });
});

// ─── Start ───
httpServer.listen(PORT, () => {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log(`║  WeildBuild REALTIME SERVER listening on port ${String(PORT).padEnd(6)} ║`);
  console.log(`║  Allowed origins: ${JSON.stringify(config.allowedOrigins).slice(0, 35).padEnd(35)}║`);
  console.log("║  + any https://*.onrender.com origin                 ║");
  console.log("╚══════════════════════════════════════════════════════╝");
});

// ─── Graceful shutdown ───
function shutdown(signal: string): void {
  console.log(`Received ${signal}, shutting down...`);
  io.close(() => {
    httpServer.close(() => process.exit(0));
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
