// WeildBuild, room membership test: one account, one body per room
//
// The reported bug: "joining a game and leaving it makes it so it never
// loads". Leaving abruptly (navigate away, close the tab, sleep, network
// switch) sends no game:leave, and the host used to treat the still-listed
// old socket as "actively playing in another window" for five seconds, so a
// quick re-join was kicked with duplicate_session and the client gave up.
//
// The guard now ASKS the old session whether it is alive before deciding:
//   1. Two LIVE sessions, same account  -> the newcomer is rejected.
//   2. The old session cannot answer (frozen / dead transport) -> it is
//      evicted and the newcomer is accepted AT ONCE (the regression).
//   3. A fully closed old session        -> the newcomer is accepted at once.
//   4. takeover: true against a live session -> the old one is kicked with a
//      notice and the newcomer plays.
//
// Usage: npx tsx tests/test-duplicate-session.ts

import assert from "node:assert";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { io, Socket } from "socket.io-client";

let signSessionToken: (u: string) => Promise<string>;

const GAMEHOST_PORT = 3906;
const STUB_MAIN_PORT = 3907;
const AUTH_SECRET = "test-secret-duplicate-session";
const INTERNAL_TOKEN = "test-internal-token";
const GAME_ID = "dupgame1";

const studioState = {
  objects: [
    { id: 'base', name: 'Baseplate', type: 'Block',
      position: { x: 0, y: -0.5, z: 0 }, rotation: { x: 0, y: 0, z: 0 },
      size: { x: 200, y: 1, z: 200 }, color: '#3d6666', material: 'Plastic',
      transparency: 0, reflectance: 0, anchored: true, canCollide: true,
      friction: 0.5, elasticity: 0.2, density: 1, isBaseplate: true,
      children: [], parentId: null, bodyMovers: [], effects: [], rules: [] },
    { id: 'spawn', name: 'Spawn', type: 'Spawn',
      position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 },
      size: { x: 1, y: 1, z: 1 }, color: '#4a90d9', material: 'Plastic',
      transparency: 0, reflectance: 0, anchored: true, canCollide: false,
      friction: 0.5, elasticity: 0.2, density: 1,
      isSpawnPoint: true, isCharacterPart: false,
      children: [], parentId: null, bodyMovers: [], effects: [], rules: [] },
  ],
  joints: [], treeInstances: [], waterBodies: [], terrainLayers: [],
  globalTimers: [], globalVariables: {}, avatar: {},
  worldSettings: { maxPlayers: 10, gravity: -35 },
  physicsSettings: { gravity: -35 },
};

process.env.AUTH_SECRET = process.env.AUTH_SECRET || AUTH_SECRET;

function waitEvent<T = any>(emitter: any, event: string, predicate: (m: any) => boolean = () => true, timeoutMs = 20000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    const handler = (m: any) => {
      if (predicate(m)) { clearTimeout(timer); emitter.off(event, handler); resolve(m); }
    };
    emitter.on(event, handler);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pre-attached disconnect promise (game:error and the disconnect arrive in one frame). */
function recordDisconnect(s: Socket): Promise<void> {
  return new Promise((resolve) => { s.once('disconnect', () => resolve()); });
}
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms))]);
}

/** A client that behaves like the real one: it answers the host's liveness probe. */
function openSession(answerProbes = true): Socket {
  const s: Socket = io(`http://localhost:${GAMEHOST_PORT}`, {
    transports: ['websocket'], auth: { token: signSessionTokenSync('Alice') }, reconnection: false,
  });
  if (answerProbes) {
    s.on('game:probe', (p: any) => { s.emit('game:probeAck', { probeId: p?.probeId }); });
  }
  return s;
}
// signSessionToken is async (scrypt-free HMAC); cache one token per process.
let cachedToken = "";
function signSessionTokenSync(_u: string): string {
  if (!cachedToken) throw new Error("token not prepared");
  return cachedToken;
}

function joinAndAwaitRoster(s: Socket, extra: Record<string, unknown> = {}): Promise<any> {
  const roster = waitEvent(s, 'game:players', (m: any) => Array.isArray(m) && m.some((p: any) => p.username === 'Alice'), 10000);
  s.emit('game:join', { instanceId: currentInstanceId, gameId: GAME_ID, username: 'Alice', avatar: {}, ...extra });
  return roster;
}
let currentInstanceId = "";

/** Freeze a client connection: the host sees it as connected but it can neither
 *  read the probe nor send anything - a backgrounded tab, a sleeping laptop,
 *  a phone that switched from Wi-Fi to cellular. */
function freeze(s: Socket): boolean {
  const ws: any = (s.io as any).engine?.transport?.ws;
  const raw = ws && ws._socket;
  if (!raw) return false;
  raw.pause();
  return true;
}

async function main() {
  ({ signSessionToken } = await import("../src/shared/jwt"));
  cachedToken = await signSessionToken('Alice');

  const gameRow = { id: GAME_ID, name: 'Room Membership Test', description: '', creator: 'e2e', plays: 0, max_players: 10, multiplayer: true, studioState };
  const stubMain = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${STUB_MAIN_PORT}`);
    if (url.pathname === '/api/games' && url.searchParams.get('id')) {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(gameRow)); return;
    }
    if (url.pathname === '/internal/hosts/register' || url.pathname === '/internal/hosts/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => stubMain.listen(STUB_MAIN_PORT, r));
  console.log(`✓ stub Main listening on :${STUB_MAIN_PORT}`);

  const gamehost = spawn('node', [join(__dirname, '..', 'dist', 'gamehost', 'index.js')], {
    env: { ...process.env, PORT: String(GAMEHOST_PORT), AUTH_SECRET, INTERNAL_TOKEN,
      MAIN_SERVER_URL: `http://localhost:${STUB_MAIN_PORT}`, HOST_ID: 'dup-host', HOST_LABEL: 'Dup Host', MAX_INSTANCES: '4' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hostLog = '';
  gamehost.stdout!.on('data', (d) => { hostLog += d.toString(); });
  gamehost.stderr!.on('data', (d) => { hostLog += d.toString(); });

  const { createConnection } = await import('node:net');
  const canConnect = () => new Promise<boolean>((r) => {
    const sock = createConnection({ port: GAMEHOST_PORT, host: '127.0.0.1' });
    sock.once('connect', () => { sock.destroy(); r(true); });
    sock.once('error', () => { sock.destroy(); r(false); });
  });
  let hostUp = false;
  for (let i = 0; i < 60 && !hostUp; i++) { await sleep(500); hostUp = await canConnect(); }
  assert.ok(hostUp, `gamehost did not start. Log:\n${hostLog}`);
  console.log(`✓ gamehost listening on :${GAMEHOST_PORT}`);

  try {
    const createRes = await fetch(`http://localhost:${GAMEHOST_PORT}/internal/instances`, {
      method: 'POST', headers: { 'x-internal-token': INTERNAL_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ gameId: GAME_ID, maxPlayers: 10 }),
    });
    assert.ok(createRes.status === 200 || createRes.status === 201, 'instance creation accepted');
    currentInstanceId = ((await createRes.json()) as { instanceId: string }).instanceId;
    console.log(`✓ instance created: ${currentInstanceId}`);

    // 1. A live session answers the probe: a second live session is rejected.
    const alice1 = openSession();
    const alice1Errors: any[] = [];
    alice1.on('game:error', (e: any) => alice1Errors.push(e));
    const roster1 = await joinAndAwaitRoster(alice1);
    assert.equal(roster1.length, 1, 'exactly one Alice after the first join');
    console.log('✓ first Alice joined');

    const alice2 = openSession();
    const alice2Gone = recordDisconnect(alice2);
    alice2.emit('game:join', { instanceId: currentInstanceId, gameId: GAME_ID, username: 'Alice', avatar: {} });
    const dupErr: any = await waitEvent(alice2, 'game:error', (m: any) => m?.code === 'duplicate_session', 10000);
    assert.ok(typeof dupErr.message === 'string' && dupErr.message.length > 0, 'the duplicate warning carries a readable message');
    assert.ok(!/[—–]/.test(dupErr.message), `no dashes in UI text (got "${dupErr.message}")`);
    await withTimeout(alice2Gone, 8000, 'disconnect');
    console.log(`✓ live duplicate REJECTED + kicked: "${dupErr.message}"`);

    const stillPlaying: any = await waitEvent(alice1, 'game:state', (m: any) => Array.isArray(m.players) && m.players.some((p: any) => p.username === 'Alice'), 10000);
    assert.ok(stillPlaying, 'the first session still receives snapshots');
    assert.equal(alice1Errors.length, 0, 'the surviving session got no error');
    console.log('✓ the original session is untouched');

    // 2. THE REGRESSION: the old session freezes (no game:leave, no close
    //    frame, no probe answer). A re-join a moment later must be ACCEPTED.
    assert.ok(freeze(alice1), 'froze the old session (transport paused)');
    console.log('✓ old session frozen (backgrounded tab / network switched)');
    const t0 = Date.now();
    const alice3 = openSession();
    const alice3Errors: any[] = [];
    alice3.on('game:error', (e: any) => alice3Errors.push(e));
    const roster3 = await joinAndAwaitRoster(alice3);
    const took = Date.now() - t0;
    assert.equal(roster3.length, 1, 'still exactly one Alice in the room');
    assert.equal(alice3Errors.length, 0, 'the re-joining session got no error');
    assert.ok(took < 4000, `re-join after an abrupt leave is fast (took ${took} ms)`);
    console.log(`✓ re-join after an abrupt leave ACCEPTED in ${took} ms (the "never loads" case)`);
    assert.ok(/dead session evicted/.test(hostLog), 'the host logged the eviction');
    const snap3: any = await waitEvent(alice3, 'game:state', (m: any) => Array.isArray(m.players) && m.players.some((p: any) => p.username === 'Alice'), 15000);
    assert.ok(snap3, 'the re-joined session gets snapshots');
    console.log('✓ the re-joined session is in the game');

    // 3. Refresh race: the socket is fully closed. The next join is accepted at once.
    alice3.disconnect();
    await sleep(600);
    const alice4 = openSession();
    const roster4 = await joinAndAwaitRoster(alice4);
    assert.equal(roster4.length, 1, 'still exactly one Alice in the room');
    console.log('✓ refresh race handled: closed sessions never lock the account out');

    // 4. takeover: true against a LIVE session: the old one is kicked with a notice.
    // (Pre-attach BOTH waiters before the join lands: the host evicts the old
    // session while answering the new one, so the events arrive during the
    // roster await.)
    const alice4Gone = recordDisconnect(alice4);
    const alice4Notice = waitEvent(alice4, 'game:error', (m: any) => m?.code === 'duplicate_session', 10000);
    const alice5 = openSession();
    const alice5Errors: any[] = [];
    alice5.on('game:error', (e: any) => alice5Errors.push(e));
    const roster5 = await joinAndAwaitRoster(alice5, { takeover: true });
    const takeoverErr: any = await alice4Notice;
    assert.ok(!/[—–]/.test(takeoverErr.message), `no dashes in UI text (got "${takeoverErr.message}")`);
    await withTimeout(alice4Gone, 8000, 'disconnect');
    assert.equal(roster5.length, 1, 'exactly one Alice after the takeover');
    assert.equal(alice5Errors.length, 0, 'the takeover session got no error');
    console.log(`✓ takeover: the live session was kicked with a notice ("${takeoverErr.message}") and the newcomer plays`);

    alice5.disconnect();
    alice2.disconnect();
    try { (alice1.io as any).engine?.transport?.ws?._socket?.destroy(); } catch {}
    alice1.disconnect();

    console.log('\n✓ room membership (probe guard): ALL PASS');
  } finally {
    gamehost.kill('SIGTERM');
    await sleep(300);
    if (!gamehost.killed) gamehost.kill('SIGKILL');
    stubMain.close();
  }
}

main().catch((e) => {
  console.error('✗ room membership test failed:', e);
  process.exit(1);
});
