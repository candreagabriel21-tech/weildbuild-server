// WeildBuild end-to-end smoke test against the locally running stack
// (main :8765, realtime :8766, gamehost :8767). Run: node smoke-test.mjs
// Covers: auth (register/guest/dup names), friends flow, invites (persisted
// ids!), join by session id, friend requests while in a game, public
// instance list, votes 404, friend chat gone.
const MAIN = "http://localhost:8765";
const REALTIME = "http://localhost:8766";
const { io } = await import("socket.io-client");

let passed = 0, failed = 0;
function ok(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${extra}`); }
}

async function api(path, { method = "GET", body, token } = {}) {
  const res = await fetch(`${MAIN}/api${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Origin": "http://localhost:3000",
      ...(token ? { "X-Session-Token": token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

const stamp = Date.now().toString().slice(-6);
const A = `SmokeA${stamp}`;
const B = `SmokeB${stamp}`;
const C = `SmokeC${stamp}`;

console.log(`== accounts (${A} / ${B}) ==`);
const regA = await api("/auth", { method: "POST", body: { action: "register", username: A, password: "testpass123" } });
ok("register A", regA.status === 200 && regA.data?.success, JSON.stringify(regA.data));
const tokenA = regA.data?.sessionToken;
const regB = await api("/auth", { method: "POST", body: { action: "register", username: B, password: "testpass123" } });
ok("register B", regB.status === 200 && regB.data?.success);
const tokenB = regB.data?.sessionToken;

const dup = await api("/auth", { method: "POST", body: { action: "register", username: A.toLowerCase(), password: "testpass123" } });
ok("case-insensitive duplicate rejected", dup.status === 400 || dup.status === 409, `status ${dup.status} ${JSON.stringify(dup.data)}`);
const reserved = await api("/auth", { method: "POST", body: { action: "register", username: `admin${stamp}x`, password: "testpass123" } });
const reserved2 = await api("/auth", { method: "POST", body: { action: "register", username: "moderator", password: "testpass123" } });
ok("reserved name rejected", reserved2.status === 400, `status ${reserved2.status}`);

console.log("== guest session (no DB rows) ==");
const g = await api("/auth", { method: "POST", body: { action: "guest" } });
ok("guest login", g.status === 200 && /^Guest-\d+$/.test(g.data?.user?.username || ""), JSON.stringify(g.data?.user?.username));
const guestToken = g.data?.sessionToken;
const guestName = g.data?.user?.username;
ok("guest has no user_key (no row)", g.data?.user?.user_key == null);
const guestAuth = await api("/auth", { headers: { token: guestToken }, token: guestToken });
ok("guest session verifies", guestAuth.status === 200 && guestAuth.data?.authenticated === true, JSON.stringify(guestAuth.data));
const guestPublish = await api("/games", { method: "POST", token: guestToken, body: { name: "x", description: "y", world_b64: "AAAA" } });
ok("guest cannot publish", guestPublish.status === 403 || guestPublish.status === 401 || guestPublish.data?.error, `status ${guestPublish.status}`);

console.log("== friends flow ==");
// A sends B a request. NOTE: the realtime push is filtered by mayContact
// (request kind), the HTTP request is what actually creates it.
const fr = await api("/friends", { method: "POST", token: tokenA, body: { action: "request", from: A, to: B } });
ok("friend request A -> B", fr.status === 200 && fr.data?.success !== false, `status ${fr.status} ${JSON.stringify(fr.data)}`);
const badFr = await api("/friends", { method: "POST", token: tokenA, body: { action: "request", from: B, to: A } });
// spoof check: "from" must equal session user
ok("spoofed request rejected", badFr.status === 403, `status ${badFr.status}`);
const acc = await api("/friends", { method: "POST", token: tokenB, body: { action: "accept", username: B, friend: A } });
ok("B accepts A", acc.status === 200, `status ${acc.status} ${JSON.stringify(acc.data)}`);
const listB = await api("/friends?username=" + B, { token: tokenB });
const bFriends = listB.data?.friends || listB.data?.user?.friends || [];
ok("B lists A as friend", (Array.isArray(bFriends) ? bFriends : []).includes(A), JSON.stringify(listB.data).slice(0, 200));

console.log("== invites (the fix: persisted ids) ==");
const inv = await api("/friends", { method: "POST", token: tokenA, body: { action: "game_invite", to: B, gameId: "preadded-build-to-survive", gameName: "Build to Survive", instanceId: "inst-smoke-1", link: "http://x" } });
ok("A invites B (friends only)", inv.status === 200, `status ${inv.status} ${JSON.stringify(inv.data)}`);
const notifB = await api("/notifications?username=" + B, { token: tokenB });
const inviteRow = (notifB.data || []).find((n) => n.type === "game_invite");
ok("invite notification persisted", !!inviteRow, JSON.stringify(notifB.data || []).slice(0, 150));
ok("invite row carries gameId", inviteRow?.gameId === "preadded-build-to-survive", `gameId=${inviteRow?.gameId}`);
ok("invite row carries instanceId", inviteRow?.instanceId === "inst-smoke-1", `instanceId=${inviteRow?.instanceId}`);
const invGuest = await api("/friends", { method: "POST", token: tokenA, body: { action: "game_invite", to: guestName, gameId: "preadded-build-to-survive" } });
ok("inviting a guest rejected", invGuest.status === 403, `status ${invGuest.status}`);
// C exists but is nobody's friend: the friend check (403) fires.
const regC = await api("/auth", { method: "POST", body: { action: "register", username: C, password: "testpass123" } });
ok("register C (non-friend)", regC.status === 200);
const invStranger = await api("/friends", { method: "POST", token: tokenA, body: { action: "game_invite", to: C, gameId: "preadded-build-to-survive" } });
ok("inviting a non-friend rejected", invStranger.status === 403, `status ${invStranger.status} ${JSON.stringify(invStranger.data)}`);
const invBadGame = await api("/friends", { method: "POST", token: tokenA, body: { action: "game_invite", to: B, gameId: "no-such-game-xyz" } });
ok("invite with unknown game rejected", invBadGame.status === 404, `status ${invBadGame.status}`);

console.log("== realtime (mayContact gate + invite push) ==");
{
  await new Promise(async (resolveOuter) => {
    const sB = io(REALTIME, { transports: ["websocket"], auth: { token: tokenB } });
    const sA = io(REALTIME, { transports: ["websocket"], auth: { token: tokenA } });
    let gotInvite = false;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; sB.disconnect(); sA.disconnect(); resolveOuter(); } };
    sB.on("connect", () => { sB.emit("user:online", { username: B }); });
    sA.on("connect", () => { sA.emit("user:online", { username: A }); });
    sB.on("game:invite", (p) => { if (p?.from === A) gotInvite = true; });
    await new Promise((r) => setTimeout(r, 1500));
    sA.emit("game:invite", { to: B, gameId: "preadded-build-to-survive", gameName: "Build to Survive", instanceId: "inst-smoke-1" });
    await new Promise((r) => setTimeout(r, 3000));
    ok("realtime game:invite delivered", gotInvite);
    finish();
  });
}

console.log("== instances + join by session id ==");
const placed = await api("/instances/join", { method: "POST", token: tokenA, body: { gameId: "preadded-build-to-survive" } });
ok("join places an instance", placed.status === 200 && !!placed.data?.instanceId, `status ${placed.status} ${JSON.stringify(placed.data).slice(0,200)}`);
const instanceId = placed.data?.instanceId;
const list = await api("/instances");
const found = (list.data?.instances || []).find((i) => i.id === instanceId);
ok("public instance list shows the session", !!found && found.gameId === "preadded-build-to-survive", JSON.stringify(list.data).slice(0, 200));
if (instanceId) {
  const join2 = await api("/instances/join", { method: "POST", token: tokenB, body: { gameId: "whatever", instanceId } });
  ok("join by session id lands in the same room", join2.status === 200 && join2.data?.instanceId === instanceId, `status ${join2.status} ${JSON.stringify(join2.data).slice(0,200)}`);
}

console.log("== realtime gate is configured ==");
{
  const h = await (await fetch(`${REALTIME}/health`)).json();
  ok("realtime /health reports mainGate ok", h?.mainGate?.status === "ok", JSON.stringify(h?.mainGate));
}

console.log("== friend requests while a player is inside a game ==");
{
  // The browser keeps its realtime socket on while it plays (the game socket
  // is a second connection to the game host). Reproduce both sides of the
  // report "requests are not sent when anyone is in a game": the recipient
  // in a game, then the sender in a game.
  const D = `SmokeD${stamp}`;
  const tokenC = regC.data?.sessionToken;
  const regD = await api("/auth", { method: "POST", body: { action: "register", username: D, password: "testpass123" } });
  const tokenD = regD.data?.sessionToken;
  const placedD = await api("/instances/join", { method: "POST", token: tokenD, body: { gameId: "preadded-build-to-survive" } });
  ok("player joins a game (placement)", placedD.status === 200 && !!placedD.data?.socketUrl, `status ${placedD.status} ${JSON.stringify(placedD.data).slice(0,120)}`);

  const rtD = io(REALTIME, { transports: ["websocket"], auth: { token: tokenD } });
  const rtC = io(REALTIME, { transports: ["websocket"], auth: { token: tokenC } });
  const rtA = io(REALTIME, { transports: ["websocket"], auth: { token: tokenA } });
  await Promise.all([rtD, rtC, rtA].map((s) => new Promise((r) => { s.on("connect", r); setTimeout(r, 4000); })));
  rtD.emit("user:online", { username: D }); rtC.emit("user:online", { username: C }); rtA.emit("user:online", { username: A });

  let game = null;
  if (placedD.data?.socketUrl) {
    game = io(placedD.data.socketUrl, { transports: ["websocket"], auth: { token: placedD.data.token } });
    await new Promise((r) => { game.on("connect", () => { game.emit("game:join", { instanceId: placedD.data.instanceId }); r(); }); setTimeout(r, 4000); });
  }
  ok("player is connected to the game host", !!game?.connected);
  await new Promise((r) => setTimeout(r, 500));

  const waitEvent = (socket, event, ms) => new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    socket.once(event, (p) => { clearTimeout(t); resolve(p); });
  });

  // (1) the RECIPIENT is in the game
  const gotByD = waitEvent(rtD, "friend:request", 4000);
  const req1 = await api("/friends", { method: "POST", token: tokenC, body: { action: "request", from: C, to: D } });
  rtC.emit("friend:request", { from: C, to: D });
  const ev1 = await gotByD;
  ok("request to a player in a game: API succeeds", req1.status === 200 && req1.data?.success, `status ${req1.status} ${JSON.stringify(req1.data).slice(0,120)}`);
  ok("request to a player in a game: realtime push arrives", !!ev1 && ev1.from === C, JSON.stringify(ev1));
  const inboxD = await api(`/notifications?username=${D}`, { token: tokenD });
  ok("request to a player in a game: inbox row exists", Array.isArray(inboxD.data) && inboxD.data.some((n) => n.type === "friend_request" && n.from === C), `status ${inboxD.status}`);

  // (2) the SENDER is in the game
  const gotByA = waitEvent(rtA, "friend:request", 4000);
  const req2 = await api("/friends", { method: "POST", token: tokenD, body: { action: "request", from: D, to: A } });
  rtD.emit("friend:request", { from: D, to: A });
  const ev2 = await gotByA;
  ok("request from a player in a game: API succeeds", req2.status === 200 && req2.data?.success, `status ${req2.status} ${JSON.stringify(req2.data).slice(0,120)}`);
  ok("request from a player in a game: realtime push arrives", !!ev2 && ev2.from === D, JSON.stringify(ev2));

  game?.disconnect(); rtD.disconnect(); rtC.disconnect(); rtA.disconnect();
}

console.log("== votes removed, friend chat removed ==");
const votes = await api("/votes");
ok("GET /votes is gone (404)", votes.status === 404, `status ${votes.status}`);
const dmGone = await api("/friends", { method: "POST", token: tokenA, body: { action: "send_message", from: A, to: B, content: "hi" } });
ok("DM sending is gone (rejected)", dmGone.status === 400 || dmGone.status === 404, `status ${dmGone.status} ${JSON.stringify(dmGone.data).slice(0,120)}`);

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
