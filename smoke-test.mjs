// WeildBuild end-to-end smoke test against the locally running stack
// (main :8765, realtime :8766, gamehost :8767). Run: node smoke-test.mjs
// Covers: auth (register/guest/dup names), friends flow, invites (persisted
// ids!), join by session id, public instance list, votes 404, chat filter.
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

console.log("== votes removed, chat filtered ==");
const votes = await api("/votes");
ok("GET /votes is gone (404)", votes.status === 404, `status ${votes.status}`);
const dm = await api("/friends", { method: "POST", token: tokenA, body: { action: "send_message", from: A, to: B, content: "call me at 555 123 4567 or see https://spam.example" } });
ok("friend DM sent", dm.status === 200, `status ${dm.status} ${JSON.stringify(dm.data).slice(0,150)}`);
ok("DM text hides phone/link", JSON.stringify(dm.data?.message || "").includes("[hidden]") || dm.data?.message?.message?.includes("[hidden]"), JSON.stringify(dm.data).slice(0,200));
const dmStranger = await api("/friends", { method: "POST", token: tokenA, body: { action: "send_message", from: A, to: "WeildBuildAdmin", content: "hi" } });
ok("DM to non-friend rejected", dmStranger.status === 403, `status ${dmStranger.status}`);

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
