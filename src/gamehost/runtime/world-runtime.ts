// WeildBuild, world runtime (v1.3, ROBLOX-STYLE PLAYERS)
// Runs INSIDE A WORKER THREAD, one per game instance, on the gamehost.
//
// WHAT THE SERVER SIMULATES (the authority):
//   • PhysicsWorld (cannon-es): every unanchored part, terrain, trees,
//     joints, body movers - simulated for EVERYONE, once.
//   • The WeildCode rules engine: triggers, timers, actions - the single
//     authority. Its sound actions are relayed to the players' browsers
//     (see sounds.ts setSoundSink); its screen messages ride snapshots.
//   • Player LIFE state: hp, the death animation timer, respawn
//     positions, rule teleports, void deaths.
//
// WHAT IT DOES *NOT* SIMULATE ANYMORE (v6.2.6, user's "better plan"):
//   • CHARACTER MOVEMENT. The legacy server-side character simulation
//     (game:input -> pill physics per player) is SAVED at
//     world-runtime.legacy-player-sim.v625.ts.bak and DISABLED.
//     Instead - exactly like Roblox's network ownership - each client
//     simulates its OWN character locally (the full singleplayer feel:
//     instant input, local walls, local jumps) and REPORTS its state to
//     this worker every 0.25 s (PLAYER_REPORT_HZ, message 'pstate').
//     The server keeps the last ACCEPTED report as that player's
//     position (interest management, when_touched('player'), rule
//     proximity, the roster other clients interpolate from).
//
// LIGHT CHECKS (anti-cheat-lite, user-accepted: "nobody cares"):
//   A report is REJECTED (previous position kept) when it contains
//   non-finite numbers or moves the player more than
//   PLAYER_LIGHT_CHECK_STUDS from the last accepted position in one
//   0.25 s period (user's example: 500 studs). Reports are also ignored
//   while dying (the authority owns the transform then). This is a
//   sanity rail, not anti-cheat.
//
// FORCED POSITIONS (the authority still moves players sometimes):
//   Spawn slots, respawns and teleport_player rules set a pending tp;
//   the next snapshot carries the new position flagged `tp: 1` so the
//   OWNER teleports its local body and everyone else snaps (never
//   glides) across the map.
//
// WHY A WORKER: the platform modules are module-level singletons (one
// zustand store, one engine instance). A worker per instance gives every
// game its own module registry - true isolation, parallel simulation,
// and a crash in one world can never take down the host process.
//
// PROTOCOL (parentPort messages):
//   →  { t: 'init', studioState, maxPlayers }
//     { t: 'playerJoin', socketId, username }
//     { t: 'playerLeave', socketId }
//     { t: 'pstate', socketId, x, y, z, yaw, walking, jumping, sprint, vx?, vy?, vz? }
//         (v6.2.6: the 0.25 s client state report - replaces 'input')
//     { t: 'input', socketId, ... }   (LEGACY - accepted + ignored)
//     { t: 'click', socketId, partId }
//     { t: 'chat', username, message }
//     { t: 'getWorldState', reqId }   (v6.2.7: full-state sync for joiners)
//     { t: 'stop' }
//   ←  { t: 'ready' }
//     { t: 'snapshot', seq, players, parts, partUpdates, fx, messages }
//     { t: 'worldState', reqId, objects, joints, globalVariables }
//
// This file is NOT compiled by the server's tsc - scripts/build-world-
// runtime.mjs bundles it (and the engine/ sources it imports) with esbuild
// into dist/gamehost/world-runtime.bundle.js. The engine/ folder is a copy
// of platform/src/lib kept in sync by the build script when the monorepo
// sibling exists, so STANDALONE deploys (server folder alone) still build.

import { parentPort } from 'node:worker_threads';
import { measureReportSpeed, proxyVelocity, readReportVelocity } from './player-proxy';

// Browser-API polyfills (BEFORE the platform imports)
// The WeildCode engine drives itself with requestAnimationFrame; in a
// worker we map that onto a ~30 Hz timer so its timers/waits/fades tick
// (v6.2.2: was 16ms/60Hz - the engine's per-frame objects.forEach scans
// were the worker's biggest CONSTANT cost, halving them is free latency).
// IDLE PAUSE: while the instance has NO players the callback is HELD
// instead of scheduled - the rules engine (timers, waits, fades) fully
// freezes. The sim tick resumes it the moment anyone joins.
let enginePaused = false;
let heldRafCb: ((t: number) => void) | null = null;
if (typeof (globalThis as any).requestAnimationFrame !== 'function') {
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void): number => {
    if (enginePaused) { heldRafCb = cb; return 1; }
    return setTimeout(() => cb(Date.now()), 33) as unknown as number;
  };
  (globalThis as any).cancelAnimationFrame = (id: number) => clearTimeout(id);
}

interface RuntimePlayer {
  socketId: string;
  username: string;
  // v6.2.6: REPORTED state (the owning client simulates the character)
  /** Feet position from the last ACCEPTED 0.25 s report (or forced tp). */
  x: number;
  y: number;
  z: number;
  /** Body yaw (radians) from the last accepted report. */
  yaw: number;
  /** Anim flags exactly as the owner reported them (relayed verbatim -
   * the owner's jump latch produces exactly one edge per hop). */
  walking: boolean;
  jumping: boolean;
  sprint: boolean;
  /** Authority-owned life state. */
  hp: number;
  /** > 0 while the death animation plays; respawn fires when it expires. */
  dyingTimer: number;
  /** Forced position waiting to ride the next snapshot (spawn slot /
   * respawn / teleport rule). Consumed when broadcast. */
  pendingTp: { x: number; y: number; z: number } | null;
  /** simClock time until which below-voidY reports are treated as stale
   * leftovers of the death that just ended (see RESPAWN_VOID_GRACE_SECONDS). */
  respawnGraceUntil: number;
  /** Consecutive rejected reports (light-check strikes - diagnostics). */
  strikes: number;
  /** simClock time of the last accepted report, and the player's speed
   *  measured between the last two (player-proxy.ts: how the proxy follows
   *  the player without ramming each new report position). */
  reportAt: number;
  reportSpeed: number;
  hasReportSpeed: boolean;
  /** The proxy was pushing a part that did not move (it is blocked - a
   *  crate against a wall): the push stays off until the part moves again. */
  pushBlocked: boolean;
  /** The proxy was in contact with a free part on the last step: the first
   *  contact step never counts as blocked (the part reacts one step later). */
  pushContact: boolean;
  /** Horizontal velocity the proxy was driven at last step (studs/s): the
   *  reference for "is the pushed part keeping up". */
  proxyVx: number;
  proxyVz: number;
  /** Velocity from the last accepted report (studs/s; hasReportVel is false
   *  for clients that do not send one): vx/vz is the horizontal velocity the
   *  player TRIES to move at (a pushing player's actual velocity is zero),
   *  vy their vertical velocity. */
  vx: number;
  vy: number;
  vz: number;
  hasReportVel: boolean;
  /** Part ids currently touched (when_touched re-arm). */
  touched: Set<string>;
  // v7: rule-driven per-player state
  /** Walk speed set by set_player_speed rules (studs/s; CHAR_WALK_SPEED
   * until a rule changes it). Relayed to the owner via the snapshot's
   * `spd` field - the owner's local sim is the authority for movement,
   * so IT has to know the new speed. */
  speed: number;
  /** Custom respawn position from set_spawn_point rules (undefined = the
   * world spawn). Used by respawn() and the respawn_player effect. */
  spawn?: { x: number; y: number; z: number };
}

const SIM_HZ = 30;
/** Largest horizontal speed of a player proxy (studs/s). */
const PROXY_MAX_STUDS_PER_S = 30;
// Parts + player entries stream in DELTA snapshots at 30 Hz. Player
// entries only actually change when a client report lands (v1.3: up to
// 20 Hz per player - reports fire on movement, capped at one per 0.05 s,
// with a slow 2 Hz keepalive while standing still), so the wire cost
// stays reasonable while parts keep the dense stream client-side
// interpolation runs on.
const SNAPSHOT_HZ = 30;
// v6.2.1: aligned with the client's DEATH_DURATION (StudioPlayViewport
// startDeath) - the local and remote death animations now end together with
// the server-side respawn, so the body reappears exactly at the spawn point
// instead of 0.45s of dead air.
const DEATH_ANIMATION_SECONDS = 1.35;
// v6.2.6: Roblox-style report cadence + light checks
/** v7 (user request: "the client sends its data every 0.025 seconds"): the
 * client's report rate (documentation only - the server applies reports
 * as they arrive). Clients now report on movement (capped at 40 Hz = one
 * per 0.025 s) with a 2 Hz keepalive while idle. */
const PLAYER_REPORT_HZ = 40;
/** Light check: one report may not move the player more than this many
 * studs from the last accepted position (user: "moving 500 studs in a
 * frame"). Generous by design - it catches blatant teleports, nothing
 * else. Terminal fall (50 studs/s) covers 12.5 studs per period. */
const PLAYER_LIGHT_CHECK_STUDS = 500;
/** v6.2.9 VOID DOUBLE-DEATH FIX: after the authority respawns a player,
 * the owner's in-flight 0.25 s reports can still carry the DEATH SPOT
 * (below voidY) for a network-beat - its local death animation ends
 * slightly after ours, and the dyingTimer guard has already flipped to
 * 0. Those stale reports used to re-arm the void check and kill the
 * player a SECOND time at the spawn point (double explosion + double
 * death wait, user report). During this grace window after a respawn,
 * reports that would drag the record back into the void are dropped
 * (a genuinely post-teleport report is above voidY by definition). */
const RESPAWN_VOID_GRACE_SECONDS = 0.75;

// v6.2.2: idle + interest management
/** Parts farther than this from EVERY player are not streamed in
 * snapshots (clients stop rendering parts at 320 studs anyway, so this
 * can never hide something a player can see) and are put to sleep early
 * when they are slow. Env-tunable: WORLD_INTEREST_RADIUS. */
const INTEREST_RADIUS = Math.max(80, Number(process.env.WORLD_INTEREST_RADIUS) || 340);
const INTEREST_RADIUS_SQ = INTEREST_RADIUS * INTEREST_RADIUS;
/** Every player is re-broadcast at least this often (a keyframe) even
 * when nothing about them changed, so late joiners and drifted clients
 * self-heal. With delta snapshots this trims idle traffic by ~97%. */
const PLAYER_KEYFRAME_SECONDS = 2;
/** How often moving parts are written back into the store for the rules
 * engine. The CLIENT does this at 4 Hz; the worker used to do it at
 * 30 Hz, cloning the whole objects Map (and every touched part) 30x/s -
 * a major GC hiccup source on big maps. 7 Hz keeps rule reads near
 * current for a fraction of the pressure. */
const STORE_SYNC_HZ = 7;
/** Max part transforms per join keyframe snapshot (huge worlds spread the
 * catch-up over a few snapshots instead of one giant frame). */
const PARTS_KEYFRAME_BUDGET = 300;

function post(msg: unknown): void {
  parentPort?.postMessage(msg);
}

function fatal(message: string): void {
  post({ t: 'error', message });
  process.exit(1);
}

async function main(): Promise<void> {
  if (!parentPort) {
    console.error('[world-runtime] must be started as a worker');
    process.exit(1);
  }

  // Receive init, then load the platform engine
  const init: any = await new Promise((resolve) => {
    parentPort!.once('message', (m: any) => {
      if (m?.t === 'init') resolve(m);
      else fatal(`expected init, got ${m?.t}`);
    });
  });

  // Dynamic import: the polyfills above must be in place first, and this
  // keeps the (heavy) platform module graph out of workers that never init.
  const { useStudioStore, isPart } = await import('../../../engine/studio-store');
  const { restoreStudioState } = await import('../../../engine/studio-project');
  const { weildCodeEngine } = await import('../../../engine/weildcode-engine');
  const { weluRuntime } = await import('../../../engine/welu/welu-runtime');
  // Game scripts run in their own worker: no environment variables (secrets),
  // capped memory, and every change goes through the gate on this side.
  const { Worker: ScriptWorker } = await import('worker_threads');
  const { join: joinPath } = await import('path');
  weluRuntime.setSandboxFactory(() => {
    const w = new ScriptWorker(joinPath(__dirname, 'script-sandbox.bundle.js'), {
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    return {
      post: (m: unknown) => w.postMessage(m),
      terminate: () => void w.terminate(),
      onMessage: (h: (m: any) => void) => void w.on('message', h),
      onError: (h: (e: unknown) => void) => { w.on('error', h); w.on('exit', (code) => { if (code !== 0) h(code); }); },
    };
  });
  const { PhysicsWorld } = await import('../../../engine/game-engine/physics');

  type StudioPart = import('../../../engine/studio-store').StudioPart;

  // Load the world
  const studioState = init.studioState;
  if (!studioState || !Array.isArray(studioState.objects)) {
    fatal('init.studioState missing');
    return;
  }
  // Defensive normalization: restoreStudioState deep-clones fields
  // verbatim, and a payload missing optional arrays would leave `undefined`
  // in the store (breaking .length reads). Real exports always carry them;
  // hand-built or older payloads might not.
  studioState.joints ??= [];
  studioState.treeInstances ??= [];
  studioState.waterBodies ??= [];
  studioState.terrainLayers ??= [];
  studioState.globalTimers ??= [];
  studioState.globalVariables ??= {};
  studioState.avatar ??= {};
  // pass 28: hand-built / minimal payloads can lack the settings objects
  // entirely (real .wbworld exports always carry them). restoreStudioState
  // spreads whatever is here over the store, so a missing object would
  // leave gravity undefined and the physics world FROZEN - merge the
  // store defaults field-by-field instead of letting fields vanish.
  const defaults = useStudioStore.getState();
  if (!studioState.physicsSettings) {
    studioState.physicsSettings = { ...defaults.physicsSettings };
  } else {
    studioState.physicsSettings = { ...defaults.physicsSettings, ...studioState.physicsSettings };
  }
  if (!studioState.worldSettings) {
    studioState.worldSettings = { ...defaults.worldSettings };
  } else {
    studioState.worldSettings = { ...defaults.worldSettings, ...studioState.worldSettings };
  }
  restoreStudioState(studioState);
  // v1.3 (CharacterRoot removed): spawn precedence is the explicit
  // studioState.spawnPoint (the .wbworld export's spawn_point) > the first
  // Spawn part (feet on its top surface) > {0,5,0}. Published games don't
  // set spawnPoint, so the Spawn part is the normal path.
  let spawnPoint = studioState.spawnPoint ?? null;
  if (!spawnPoint) {
    for (const obj of studioState.objects) {
      const p = obj as any;
      if (p && p.isSpawnPoint && p.position) {
        const top = p.size ? p.size.y / 2 : 0;
        spawnPoint = { x: p.position.x, y: p.position.y + top, z: p.position.z };
        break;
      }
    }
  }
  // pass 27.2: no Spawn part either - fall back to the world's Spawn
  // Position setting. The .wbworld export keeps spawn_point at the payload
  // top level and the init message only carries studioState, so this
  // setting (what creators set in World Settings) was silently ignored
  // and everyone spawned at {0,5,0}.
  if (!spawnPoint) {
    const wsp = (studioState.worldSettings as { spawnPointPosition?: { x: number; y: number; z: number } } | undefined)?.spawnPointPosition;
    if (wsp && typeof wsp.x === 'number' && typeof wsp.y === 'number' && typeof wsp.z === 'number') {
      spawnPoint = { x: wsp.x, y: wsp.y, z: wsp.z };
    }
  }
  if (!spawnPoint) spawnPoint = { x: 0, y: 5, z: 0 };

  // Server-authoritative mode ON + play mode ON (the engine only runs
  // while isPlaying).
  useStudioStore.setState({ netcode: { mode: 'server' } as any });
  useStudioStore.setState({
    playState: {
      ...useStudioStore.getState().playState,
      isPlaying: true,
      isTestPlay: false,
      characterHealth: useStudioStore.getState().playState.characterMaxHealth || 100,
    },
  });

  // Build the physics world (parts, terrain, trees - NOT players)
  // v6.2.6: no character pills exist on the server anymore. The owning
  // clients simulate their characters; parts therefore do not collide
  // with server-side player hitboxes (the classic network-ownership
  // tradeoff the user accepted).
  const physicsSettings = useStudioStore.getState().physicsSettings;
  const world = new PhysicsWorld(physicsSettings);

  const queue: StudioPart[] = [];
  useStudioStore.getState().objects.forEach((obj) => {
    if (isPart(obj) && !(obj as StudioPart).isCharacterPart && (obj as StudioPart).showInWorld !== false) {
      queue.push(obj as StudioPart);
    }
  });
  let lowestBottom = 0;
  for (const p of queue) {
    const bottom = p.position.y - p.size.y / 2;
    if (bottom < lowestBottom) lowestBottom = bottom;
  }
  world.voidY = Math.min(-50, lowestBottom - 30);
  for (const part of queue) world.addBody(part);

  const currentState = useStudioStore.getState();
  if (currentState.terrainHeightmap) world.addTerrain(currentState.terrainHeightmap);
  if (currentState.treeInstances.length > 0) world.addTrees(currentState.treeInstances);
  world.joints = [...currentState.joints];

  const activeIds = new Set<string>();
  useStudioStore.getState().objects.forEach((obj) => {
    if (isPart(obj) && !obj.anchored && (obj as StudioPart).showInWorld !== false) activeIds.add(obj.id);
  });

  // Players
  // v1.3 (user request): the CharacterRoot part was DELETED. The spawn
  // point comes from the studioState's spawnPoint (the wbworld export's
  // spawn_point, computed by findStudioSpawn: Spawn part > world setting)
  // and every player uses the standard pill dims (same defaults as the
  // client's createCharacterPillBody).
  const players = new Map<string, RuntimePlayer>();
  const spawnFeet = { x: spawnPoint.x, y: spawnPoint.y, z: spawnPoint.z };
  // Pill dims for touch checks / void checks (same clamps the client's
  // createCharacterPillBody applies - see physics.ts).
  const playerHeight = 2;
  // pass 14 (collision = visuals): match the standard hitbox - the arm span
  // (1.4) on X and the torso depth (0.48) on Z, exactly like the client's
  // widened pill. The old 0.8x0.8 let players clip into walls they touched.
  const playerHalfW = 0.7;   // X half-width (arm span / 2)
  const playerHalfD = 0.24;  // Z half-depth (torso depth / 2)

  // Spawn spacing: joining players land on a widening ring around the
  // spawn point (like classic lobby games) so overlapping characters
  // never spawn inside each other on join. The slot reaches the client
  // as its first `tp` (the local body teleports there behind the load
  // curtain, before the player can even see the world).
  let joinCounter = 0;
  function spawnSlot(i: number): { x: number; y: number; z: number } {
    if (i === 0) return { ...spawnFeet };
    const ring = Math.ceil(Math.sqrt(i));           // 1, 2, 3, ...
    const idx = i - (ring * ring - 2 * ring + 1);   // position within the ring
    const count = 2 * ring;                          // cells on this ring
    const angle = (idx / count) * Math.PI * 2 + (ring % 2 ? Math.PI / count : 0);
    const radius = ring * 1.6;
    return {
      x: spawnFeet.x + Math.cos(angle) * radius,
      y: spawnFeet.y,
      z: spawnFeet.z + Math.sin(angle) * radius,
    };
  }

  function addPlayer(socketId: string, username: string): void {
    const slot = spawnSlot(joinCounter++);
    players.set(socketId, {
      socketId,
      username,
      x: slot.x,
      y: slot.y,
      z: slot.z,
      yaw: 0,
      walking: false,
      jumping: false,
      sprint: false,
      hp: useStudioStore.getState().playState.characterMaxHealth || 100,
      dyingTimer: 0,
      pendingTp: slot, // the joiner's local body teleports to its slot
      respawnGraceUntil: 0,
      strikes: 0,
      reportAt: simClock,
      reportSpeed: 0,
      hasReportSpeed: false,
      pushBlocked: false,
      pushContact: false,
      proxyVx: 0,
      proxyVz: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      hasReportVel: false,
      touched: new Set(),
      speed: 0, // 0 = the client default (CHAR_WALK_SPEED)
    });
    pushStats(players.get(socketId)!);
    // v6.3.0 PLAYER COLLISIONS: a kinematic body per player. The owning
    // client still drives its character's transform (the reports set
    // p.x/y/z); we mirror that into a body so the contact solver sees "an
    // infinite-mass body slid into this dynamic part" and pushes the part
    // away - the user's "I walked into a ball and nothing happened" report.
    // v1.3: player-proxy.ts keeps that body on the player's own motion and
    // never lets it push into a wall (namedCharacterContactNormals).
    try {
      world.addNamedCharacterBody(socketId, slot, {
        size: { x: playerHalfW * 2, y: playerHeight, z: playerHalfD * 2 },
      });
      world.setNamedCharacterKinematic(socketId);
    } catch { /* never kill the sim over a body add */ }
  }

  function removePlayer(socketId: string): void {
    players.delete(socketId);
    lastPlayerBroadcast.delete(socketId); // v6.2.2: drop its delta state
    // v6.3.0: drop the kinematic collision body too (its contacts would
    // otherwise keep resolving against a phantom player who left).
    try { world.removeNamedCharacterBody(socketId); } catch { /* already gone */ }
  }

  /** v6.2.6: accept (or reject) one 0.25 s state report from a client. */
  function acceptReport(p: RuntimePlayer, m: any): void {
    const x = Number(m.x), y = Number(m.y), z = Number(m.z);
    // Light check 1: garbage in, garbage OUT (never into the world state).
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      p.strikes++;
      return;
    }
    // While dying the authority owns the transform (the death spot).
    if (p.dyingTimer > 0) return;
    // v6.2.9 VOID DOUBLE-DEATH FIX: a just-respawned player's in-flight
    // reports can still carry the pre-respawn death spot (below voidY) -
    // the client's local death animation ends a network-beat after ours.
    // Drop below-void reports during the grace window instead of letting
    // them re-arm the void check (which killed the player a second time
    // at the spawn point). No strike: the report is stale, not malicious.
    if (simClock < p.respawnGraceUntil && y + playerHeight / 2 < world.voidY) return;
    // Light check 2 (user's example): a report may not teleport the
    // player more than PLAYER_LIGHT_CHECK_STUDS in one 0.25 s period.
    const dx = x - p.x, dy = y - p.y, dz = z - p.z;
    if (dx * dx + dy * dy + dz * dz > PLAYER_LIGHT_CHECK_STUDS * PLAYER_LIGHT_CHECK_STUDS) {
      p.strikes++;
      return;
    }
    p.strikes = 0;
    // How fast the player really moves (before the position is overwritten),
    // and how fast they say they are moving (player-proxy.ts).
    p.reportSpeed = measureReportSpeed(p, { x, y, z }, simClock);
    p.hasReportSpeed = true;
    const vel = readReportVelocity(m);
    if (vel) {
      p.vx = vel.x;
      p.vy = vel.y;
      p.vz = vel.z;
      p.hasReportVel = true;
    } else {
      p.hasReportVel = false;
    }
    p.reportAt = simClock;
    p.x = x;
    p.y = y;
    p.z = z;
    const yaw = Number(m.yaw);
    if (Number.isFinite(yaw)) p.yaw = yaw;
    p.walking = !!m.walking;
    p.jumping = !!m.jumping;
    p.sprint = !!m.sprint;
    // Best-effort: keep the shared playState.characterPosition near the
    // player for rules that read it (teleport_player relative, proximity
    // checks). With one player (the common case) this is exact; with
    // several it is last-reporter-wins until an actor-specific event
    // (click/touch/chat) refreshes it - see setEngineActorPos.
    if (players.size === 1) {
      useStudioStore.getState().setPlayState({
        characterPosition: { x, y, z },
      });
    }
  }

  /** Refresh playState.characterPosition for the ACTING player right
   * before the engine runs its triggers (rules that read "the player's
   * position" - teleport_player with relative axes etc.). */
  function setEngineActorPos(username: string | undefined): void {
    if (!username) return;
    for (const p of players.values()) {
      if (p.username === username) {
        useStudioStore.getState().setPlayState({
          characterPosition: { x: p.x, y: p.y, z: p.z },
        });
        return;
      }
    }
  }

  function respawn(p: RuntimePlayer): void {
    // v7: a set_spawn_point rule may have moved THIS player's spawn.
    const target = p.spawn ?? spawnFeet;
    p.hp = useStudioStore.getState().playState.characterMaxHealth || 100;
    p.dyingTimer = 0;
    p.pendingTp = { ...target }; // the owner teleports; others snap
    // v6.2.8 DOUBLE-DEATH FIX: move the SERVER's record of the player to
    // the spawn point too (pendingTp alone only fixes the BROADCAST). The
    // old code left p.x/p.y/p.z at the death spot, for a VOID death that
    // is still below voidY, so the void check in the very same stepSim
    // frame re-killed the just-respawned player: they exploded a SECOND
    // time at the spawn point and waited through another full death
    // animation ("you die again when you respawn" + the delayed respawn).
    p.x = target.x;
    p.y = target.y;
    p.z = target.z;
    p.walking = false;
    p.jumping = false;
    p.sprint = false;
    // v6.2.9: the record fix above is not enough on its own - the owner's
    // in-flight reports still carry the death spot for a network-beat
    // after this (see RESPAWN_VOID_GRACE_SECONDS). Arm the grace window.
    p.respawnGraceUntil = simClock + RESPAWN_VOID_GRACE_SECONDS;
    // v6.3.0 PLAYER COLLISIONS: snap the kinematic body to the spawn
    // point with zeroed velocity. A respawn is a teleport - we don't
    // want the body-sync pass to read (deathSpot -> spawn) as a huge
    // velocity and slingshot every part around the spawn across the map.
    try { world.teleportNamedCharacterBody(p.socketId, target); } catch { /* body gone */ }
    pushStats(p);
  }

  // v6.2.1: per-player rule effects
  // The engine (in server mode) queues kill/heal/damage/set/teleport
  // effects with the ACTING player's username instead of writing the single
  // shared playState (which used to make "one player steps on lava" kill
  // EVERYONE). Effects without an actor (timer/global rules) keep the
  // classic applies-to-everyone semantics.
  // v7: per-player stats for the rules engine
  // IF conditions ("player health < 30") and $(health)/$(speed) text read
  // PER-PLAYER numbers; the authority keeps them fresh here.
  function pushStats(p: RuntimePlayer): void {
    try {
      weildCodeEngine.setPlayerStats(p.username, {
        health: p.hp,
        maxHealth: useStudioStore.getState().playState.characterMaxHealth || 100,
        speed: p.speed || 10.8,
      });
    } catch { /* never kill the sim */ }
  }

  function killPlayer(p: RuntimePlayer): void {
    if (p.dyingTimer <= 0 && p.hp > 0) {
      p.hp = 0;
      p.dyingTimer = DEATH_ANIMATION_SECONDS; // respawn fires when it expires
      // The dead touch nothing: clearing the set re-arms when_touched for
      // the respawned body (standing on the same lava kills you AGAIN).
      p.touched.clear();
      // v7: fire the on_player_died game rules (once per death).
      pushStats(p);
      try { weildCodeEngine.handlePlayerDied(p.username); } catch { /* never kill the sim */ }
        try { weluRuntime.handlePlayerDied(p.username); } catch { /* never kill the sim */ }
    }
  }

  function healPlayer(p: RuntimePlayer): void {
    p.hp = useStudioStore.getState().playState.characterMaxHealth || 100;
    p.dyingTimer = 0; // a heal cancels an in-progress death
  }

  // v7: TARGETED screen messages (print_message with a target)
  // Drained as { t: 'pmsg' } to the host, which emits game:message to the
  // named players' sockets ONLY (broadcast messages ride the snapshot).
  const targetedMessages: Array<{ message: any; username: string }> = [];

  function applyPlayerEffects(): void {
    const effects = weildCodeEngine.drainPlayerEffects();
    for (const e of effects) {
      // v7: target selectors. 'this' (or a legacy actor username) = that
      // player, 'all' = everyone, 'username' = the named player.
      const targets: RuntimePlayer[] = [];
      if (e.target === 'all') {
        targets.push(...players.values());
      } else if (e.target === 'username' && e.targetName) {
        const wanted = e.targetName.toLowerCase();
        for (const p of players.values()) {
          if (p.username.toLowerCase() === wanted) targets.push(p);
        }
      } else if (e.username) {
        for (const p of players.values()) {
          if (p.username === e.username) targets.push(p);
        }
      } else {
        // Global rule (timer etc.): everyone - the classic semantics.
        targets.push(...players.values());
      }
      for (const p of targets) applyEffectToPlayer(p, e);
    }
  }

  function applyEffectToPlayer(p: RuntimePlayer, e: import('../../../engine/weildcode-engine').PlayerEffect): void {
    const maxHp = useStudioStore.getState().playState.characterMaxHealth || 100;
    switch (e.kind) {
      case 'kill':
        killPlayer(p);
        break;
      case 'heal':
        healPlayer(p);
        break;
      case 'damage': {
        const before = p.hp;
        p.hp = Math.max(0, Math.min(maxHp, p.hp + (e.value ?? 0)));
        // v7: the damage event fires on any real loss (rules can react:
        // "when a player takes damage, ...").
        if (p.hp < before) {
          pushStats(p);
          try { weildCodeEngine.handlePlayerDamaged(p.username, p.hp - before, p.hp); } catch { /* never kill the sim */ }
          try { weluRuntime.handlePlayerDamaged(p.username, p.hp - before, p.hp); } catch { /* never kill the sim */ }
        }
        // pass 15: die at hp < 1, not hp <= 0. The HUD rounds HP UP, so a
        // player at 0.9 hp shows 1 pip and never dies. < 1 catches that.
        if (p.hp < 1) { p.hp = 0; killPlayer(p); }
        break;
      }
      case 'set_health': {
        const before = p.hp;
        p.hp = Math.max(0, Math.min(maxHp, e.value ?? 0));
        if (p.hp < before) {
          pushStats(p);
          try { weildCodeEngine.handlePlayerDamaged(p.username, p.hp - before, p.hp); } catch { /* never kill the sim */ }
          try { weluRuntime.handlePlayerDamaged(p.username, p.hp - before, p.hp); } catch { /* never kill the sim */ }
        }
        if (p.hp < 1) { p.hp = 0; killPlayer(p); }
        break;
      }
      // v7: new rule-driven effects
      case 'set_speed': {
        // The OWNER simulates movement, so the new speed is relayed via
        // the snapshot's spd field (the client applies it to its local
        // sim - never a correction, just a new parameter).
        const base = p.speed || 10.8;
        p.speed = Math.max(0, e.relative === true ? base + (e.value ?? 0) : (e.value ?? 10.8));
        pushStats(p);
        break;
      }
      case 'set_spawn':
        if (e.spawn) p.spawn = e.spawn;
        break;
      case 'respawn':
        // respawn() restores full health + teleports to (custom) spawn.
        respawn(p);
        break;
      case 'message':
        // Targeted screen message: delivered ONLY to the matching
        // players' clients (game:message), never broadcast.
        if (e.message) {
          targetedMessages.push({ message: e.message, username: p.username });
        }
        break;
      case 'teleport':
        if (e.position) {
          // v6.2.6: forced position - the owner's local body teleports
          // when the tp flag reaches it; others snap via the >20-stud
          // interpolation rule.
          p.x = e.position.x;
          p.y = e.position.y;
          p.z = e.position.z;
          p.pendingTp = { x: e.position.x, y: e.position.y, z: e.position.z };
          p.walking = false;
          p.jumping = false;
          // v6.3.0 PLAYER COLLISIONS: snap the kinematic body too (same
          // reason as respawn - a teleport is not a velocity impulse).
          try { world.teleportNamedCharacterBody(p.socketId, e.position); } catch { /* body gone */ }
        }
        break;
    }
  }

  // Rules engine: sound relay + screen message relay
  const fxOut: Array<{ name: string; volume: number }> = [];
  const soundRelay = (name: string, volume: number) => {
    if (fxOut.length < 64) fxOut.push({ name, volume: Math.max(0, Math.min(1, volume)) });
  };
  try { (await import('../../../engine/sounds')).setSoundSink(soundRelay); } catch { /* sounds module optional */ }

  const messagesOut: any[] = [];
  useStudioStore.subscribe((state: any, prev: any) => {
    // Screen messages created by rule actions ride the next snapshot.
    if (state.screenMessages.length > prev.screenMessages.length) {
      for (const m of state.screenMessages.slice(prev.screenMessages.length)) {
        if (messagesOut.length < 32) {
          messagesOut.push({
            message: m.message,
            position: m.position,
            textColor: m.textColor,
            fontStyle: m.fontStyle,
            fontSize: m.fontSize,
            backgroundColor: m.backgroundColor,
            duration: m.duration,
          });
        }
      }
    }
    // v6.2.1: health + teleport rules no longer flow through the shared
    // playState here. In server mode the engine queues per-player effects
    // (see applyPlayerEffects) that target the ACTING player only - the old
    // "copy characterHealth/teleportPosition onto every player" mirror was
    // the root cause of "one player dies, everyone dies (and nobody
    // respawns)".
  });

  // Part change tracking for snapshots
  // Transforms: compare each active body against its last broadcast.
  const lastBroadcast = new Map<string, { x: number; y: number; z: number; rx: number; ry: number; rz: number }>();
  // Rule-driven full updates: zustand replaces objects on write, so a
  // reference change on a part our transform sync did NOT touch means a
  // rule edited it - broadcast the whole part so client stores converge.
  // v6.2.7: the diff ALSO detects DELETED parts (ids that vanished from
  // the store) and NEW parts (ids that appeared) - deletions were never
  // broadcast before, so a rule deleting a part left a ghost on every
  // connected client, and rule-created parts never reached clients whose
  // updateObject no-ops on unknown ids (clients now addObject for those).
  let lastObjectsRef: Map<string, any> | null = null;
  const partUpdatesOut: any[] = [];
  const ourSyncIds = new Set<string>();

  // v6.2.2: delta snapshot + interest state
  // Players are only broadcast when they CHANGE (plus a periodic keyframe
  // of everyone). Parts only when they change AND are near a player.
  const lastPlayerBroadcast = new Map<string, {
    x: number; y: number; z: number; yaw: number; hp: number; spd: number;
    walking: boolean; jumping: boolean; dying: boolean; sprint: boolean;
  }>();
  let simClock = 0;                 // simulated seconds (frozen while idle)
  let nextPlayerKeyframeAt = 0;     // sim-time of the next all-players keyframe
  let partsKeyframeDirty = true;    // re-broadcast every part once (boot + joins)
  let partsKeyframeQueue: string[] | null = null;
  // showInWorld === false parts (touch checks must skip them)
  const hiddenPartIds = new Set<string>();
  // throttled passes
  let storeSyncAccum = 0;           // 7 Hz store write-back
  let slowPassAccum = 0;            // 0.5 s body add/remove/anchored sync
  let sleepPassAccum = 0;           // 0.33 s far-body sleep/wake pass
  // pass 27.2: last world-settings values streamed in a snapshot.
  let lastSentTimeOfDay: number | null = null;
  let lastSentWeather: string | null = null;

  // Input / click / chat / reports from the host
  parentPort!.on('message', (m: any) => {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'playerJoin' && typeof m.socketId === 'string') {
      if (!players.has(m.socketId)) {
        const username = String(m.username || 'Player');
        addPlayer(m.socketId, username);
        // v6.2.2: a late joiner missed every part transform that was
        // ever broadcast before it arrived (its world load carries the
        // SAVED positions, not where physics actually settled things).
        // Queue a full part keyframe so its first seconds in the world
        // are not full of floating bricks that snap into place later.
        partsKeyframeDirty = true;
        // v1.5: game rules - on_player_join (optional username filter).
        try { weildCodeEngine.handlePlayerJoined(username); } catch { /* never kill the sim */ }
        try { weluRuntime.handlePlayerJoined(username); } catch { /* never kill the sim */ }
      }
    } else if (m.t === 'playerLeave' && typeof m.socketId === 'string') {
      const leaving = players.get(m.socketId);
      removePlayer(m.socketId);
      // v1.5: game rules - on_player_leave.
      if (leaving) {
        try { weildCodeEngine.handlePlayerLeft(leaving.username); } catch { /* never kill the sim */ }
        try { weluRuntime.handlePlayerLeft(leaving.username); } catch { /* never kill the sim */ }
      }
    } else if (m.t === 'pstate' && typeof m.socketId === 'string') {
      // v6.2.6: the 0.25 s client state report (THE player channel)
      const p = players.get(m.socketId);
      if (p) acceptReport(p, m);
    } else if (m.t === 'killSelf' && typeof m.socketId === 'string') {
      // Same path as any other death, so on_player_died rules fire and the
      // player respawns. Does nothing if they are already dead.
      const p = players.get(m.socketId);
      if (p) killPlayer(p);
    } else if (m.t === 'input' && typeof m.socketId === 'string') {
      // v6.2.6 LEGACY: the old input-driven character simulation is SAVED
      // (world-runtime.legacy-player-sim.v625.ts.bak) and disabled - the
      // client simulates its own character now. Old clients still sending
      // game:input are simply ignored (they also send pstate; nothing
      // breaks, their character just runs client-side like everyone's).
    } else if (m.t === 'click' && typeof m.partId === 'string') {
      // v6.2.1: the clicker's username rides along so player-targeting
      // rules (kill/heal/damage/teleport) hit THEM, not the whole room.
      const username = typeof m.username === 'string' ? m.username : undefined;
      setEngineActorPos(username);
      try { weildCodeEngine.handleClick(m.partId, username); } catch { /* rules must never kill the sim */ }
        try { weluRuntime.handleClick(m.partId, username); } catch { /* never kill the sim */ }
    } else if (m.t === 'itemUsed' && typeof m.itemName === 'string') {
      // pass 27.2: the held item only exists on the holder's screen, so
      // item use is a client-only event relayed by the gamehost main
      // process. Run onItemUsed scripts here with real world authority
      // (the magic sword's applyImpulse is authority-gated on clients).
      const username = typeof m.username === 'string' ? m.username : undefined;
      setEngineActorPos(username);
      try { weluRuntime.handleItemUsed(m.itemName, username); } catch { /* never kill the sim */ }
    } else if (m.t === 'chat' && typeof m.message === 'string') {
      // v1.5: game rules - on_chat_message (optional username/contains filters).
      const username = String(m.username || 'Player');
      setEngineActorPos(username);
      try { weildCodeEngine.handleChatMessage(username, String(m.message)); } catch { /* never kill the sim */ }
        try { weluRuntime.handleChat(username, String(m.message)); } catch { /* never kill the sim */ }
    } else if (m.t === 'getWorldState') {
      // v6.2.7: full-state sync for a late joiner
      // The gamehost only asks when the instance was already lived-in
      // (a fresh instance has nothing to sync - the published studio
      // state IS the truth). Sends every non-character part record with
      // the LIVE physics transforms, plus joints and global variables.
      const objects: any[] = [];
      useStudioStore.getState().objects.forEach((obj: any) => {
        if (!isPart(obj) || obj.isCharacterPart) return;
        const rec: any = { ...obj };
        const pb = world.bodies.get(obj.id);
        if (pb) {
          rec.position = { x: pb.position.x, y: pb.position.y, z: pb.position.z };
          rec.rotation = { x: pb.rotation.x, y: pb.rotation.y, z: pb.rotation.z };
        }
        objects.push(rec);
      });
      post({
        t: 'worldState',
        reqId: m.reqId,
        objects,
        joints: useStudioStore.getState().joints,
        globalVariables: useStudioStore.getState().globalVariables,
        // pass 27.2: late joiners also need the host's live sky settings.
        worldSettings: {
          timeOfDay: useStudioStore.getState().worldSettings.timeOfDay,
          weatherType: useStudioStore.getState().worldSettings.weatherType,
        },
      });
    } else if (m.t === 'stop') {
      shutdown();
    }
  });

  // The simulation loop
  let running = true;
  // v6.2.2: starts IDLE (no players) - the tick pauses everything until
  // the first playerJoin message arrives.
  let idle = true;
  let seq = 0;
  let simAccum = 0;
  let snapAccum = 0;
  let lastTime = Date.now();
  const SIM_DT = 1 / SIM_HZ;

  function playerTouchChecks(): void {
    // when_touched('player'): fire on the parts each player overlaps,
    // once per contact (enter fires, leave re-arms) - the same semantics
    // as the client's collisionParts loop.
    // v6.2.6: positions come from the ACCEPTED 0.25 s reports (there is
    // no server-side pill anymore). A player standing on lava stays
    // overlapped in every report until they leave, so the once-per-contact
    // semantics still hold at report cadence.
    // v6.2.2 PERF: the candidate list is built ONCE per tick straight
    // from the physics bodies (current to THIS step, not the 7 Hz store
    // write-back) instead of re-walking the whole store PER PLAYER.
    const candidates: Array<{ id: string; x: number; y: number; z: number; hx: number; hy: number; hz: number }> = [];
    world.bodies.forEach((pb) => {
      if (!pb.canCollide) return;
      if (hiddenPartIds.has(pb.id)) return;
      candidates.push({
        id: pb.id,
        x: pb.position.x, y: pb.position.y, z: pb.position.z,
        hx: pb.size.x / 2, hy: pb.size.y / 2, hz: pb.size.z / 2,
      });
    });
    if (candidates.length === 0) return;
    for (const p of players.values()) {
      if (p.dyingTimer > 0) continue; // the dead touch nothing
      const cy = p.y + playerHeight / 2; // pill center from feet
      const stillTouched = new Set<string>();
      const newlyTouched: string[] = [];
      for (const c of candidates) {
        if (Math.abs(c.x - p.x) > c.hx + playerHalfW + 0.1) continue;
        if (Math.abs(c.z - p.z) > c.hz + playerHalfD + 0.1) continue;
        if (Math.abs(c.y - cy) > c.hy + playerHeight / 2) continue;
        stillTouched.add(c.id);
        if (!p.touched.has(c.id)) newlyTouched.push(c.id);
      }
      for (const id of newlyTouched) {
        // v6.2.1: the TOUCHING player is the acting player - a lava brick
        // kills the player who stepped on it, not everyone in the room.
        // (setEngineActorPos first: rules that read "the player's position"
        // must see THIS player's reported spot, not a stale value.)
        setEngineActorPos(p.username);
        try { weildCodeEngine.handleTouch(id, 'player', p.username); } catch { /* never kill the sim */ }
          try { weluRuntime.handleTouch(id, 'player', p.username); } catch { /* never kill the sim */ }
      }
      p.touched = stillTouched;
    }
  }

  function stepSim(dt: number): void {
    simClock += dt; // simulated seconds (drives keyframe deadlines)

    // 0. v6.2.1: apply queued per-player rule effects (kill/heal/damage/
    //    teleport) - the engine queues them while running triggers between
    //    ticks (timer fires, touch events, clicks, chat).
    try { applyPlayerEffects(); } catch { /* never kill the sim */ }

    // 1. v6.2.6: player LIFE STATE ONLY (no movement simulation - the
    //    owning clients move themselves and report at 0.25 s).
    for (const p of players.values()) {
      if (p.dyingTimer > 0) {
        p.dyingTimer -= dt;
        p.walking = false;
        p.jumping = false;
        p.sprint = false;
        if (p.dyingTimer <= 0) respawn(p);
      }
      // Void death: the authority still owns "fell off the world".
      // v6.2.8: only for LIVING players (hp > 0), a just-respawned
      // player (dyingTimer just hit 0, hp restored) must never be
      // re-killed by a stale below-voidY record.
      // v6.4: the respawn grace window covers this check too (a stale
      // below-void record can slip in between respawn() writing the spawn
      // position and the next accepted report; without the grace the void
      // check could re-kill the player a second time AT THE SPAWN - the
      // reported "die again when you respawn" bug).
      if (p.dyingTimer <= 0 && p.hp > 0
        && simClock >= p.respawnGraceUntil
        && p.y + playerHeight / 2 < world.voidY) {
        p.hp = 0;
        p.dyingTimer = DEATH_ANIMATION_SECONDS;
        // v7: void deaths fire on_player_died too (rules can react to
        // "a player fell off the world" the same as any other death).
        pushStats(p);
        try { weildCodeEngine.handlePlayerDied(p.username); } catch { /* never kill the sim */ }
        try { weluRuntime.handlePlayerDied(p.username); } catch { /* never kill the sim */ }
      }
    }

    // 1b. v6.3.0 PLAYER COLLISIONS: drive each player's kinematic body to
    //     follow its last accepted report. The body integrates its
    //     position from body.velocity each step, and the contact solver
    //     uses that velocity to impart an impulse to parts the player
    //     walks INTO - which is why it must be the player's real speed
    //     (player-proxy.ts), not a burst. Teleports/respawns snap the
    //     body via teleportNamedCharacterBody, so deltas stay small (the
    //     safety clamp in proxyVelocity covers a glitch anyway).
    for (const p of players.values()) {
      const body = world.getNamedCharacterBody(p.socketId);
      if (!body) continue;
      // The pill body center is feet + height/2 (matches
      // createCharacterPillBody's body.position.set(spawn.x, spawn.y + H/2, ...)).
      // player-proxy.ts: the proxy moves with the player's own motion -
      // their intended velocity plus a gentle correction onto their
      // reported position - so a free crate is pushed steadily instead of
      // being rammed at the 30 studs/s clamp several times a second. The
      // proxy is never allowed to push into a wall: the engine's contacts
      // say when the player is pressing against something fixed, and a
      // pushed part that will not move (a crate against a wall) blocks the
      // push too - a driver body would otherwise squeeze it through.
      const pressing = p.hasReportVel && Math.hypot(p.vx, p.vz) >= 1;
      const walls = world.namedCharacterContactNormals(p.socketId);
      if (pressing && world.namedCharacterWallAhead(p.socketId, p.vx, p.vz, 2.5)) {
        const planar = Math.hypot(p.vx, p.vz);
        walls.push({ x: -p.vx / planar, y: 0, z: -p.vz / planar }); // a wall ahead: like the blocked part below
      }
      if (pressing && (p.pushBlocked || !world.namedCharacterPushRoom(p.socketId, p.vx, p.vz, 0.6))) {
        const planar = Math.hypot(p.vx, p.vz);
        walls.push({ x: -p.vx / planar, y: 0, z: -p.vz / planar }); // a blocked part: like a wall ahead
      }
      const v = proxyVelocity(
        body,
        { x: p.x, y: p.y, z: p.z, reportAt: p.reportAt, speed: p.reportSpeed, hasSpeed: p.hasReportSpeed, vx: p.vx, vy: p.vy, vz: p.vz, hasVel: p.hasReportVel },
        playerHeight,
        dt,
        walls,
      );
      // The proxy never moves faster than the old safety clamp: at 30 steps a
      // second that is at most one stud a step, so it cannot tunnel into a
      // part (a kinematic body deep inside a crate makes the solver eject
      // the crate the shortest way - towards the player).
      { const hs = Math.hypot(v.x, v.z); if (hs > PROXY_MAX_STUDS_PER_S) { v.x *= PROXY_MAX_STUDS_PER_S / hs; v.z *= PROXY_MAX_STUDS_PER_S / hs; } }
      p.proxyVx = v.x;
      p.proxyVz = v.z;
      body.velocity.set(v.x, v.y, v.z);
      // While dying the player's local body is in the death animation -
      // hold the kinematic body still at the death spot so it doesn't
      // keep shoving parts around a corpse (the authority owns the
      // transform then; the death spot is where respawn will snap from).
      if (p.dyingTimer > 0) body.velocity.set(0, 0, 0);
      body.wakeUp(); // a driver body never sleeps
    }

    // 2. World physics: every part, terrain, trees, joints, movers.
    world.step(dt);

    // 2a. Did each pushing proxy's part actually move? A part that did not
    //     is blocked (a crate against a wall): from the next step on, the
    //     proxy stops pushing it - a driver body would otherwise squeeze it
    //     through whatever blocks it.
    for (const p of players.values()) {
      const pressing = p.hasReportVel && Math.hypot(p.vx, p.vz) >= 1;
      const contact = pressing && world.namedCharacterPushContact(p.socketId);
      // One contact step of grace: a free part only shows its reaction on
      // the step after it was first touched.
      p.pushBlocked = contact && p.pushContact && world.namedCharacterPushBlocked(p.socketId, p.proxyVx, p.proxyVz);
      p.pushContact = contact;
    }

    // 3. Body-mover/anchored sync + when_touched('parts') + void cleanup:
    //    the same housekeeping PhysicsSimulation does on the client.
    const objects = useStudioStore.getState().objects;
    const updateObject = useStudioStore.getState().updateObject;
    for (const id of Array.from(activeIds)) {
      const obj = objects.get(id);
      if (!obj || !isPart(obj)) { activeIds.delete(id); continue; }
      const pb = world.bodies.get(id);
      if (!pb) { activeIds.delete(id); continue; }

      const storeMovers = (obj as any).bodyMovers || [];
      const explosionMovers: string[] = [];
      for (const mover of storeMovers) {
        if (mover.id?.startsWith('explosion_') && mover.enabled) {
          if (mover.type === 'BodyForce' && mover.force) {
            world.addImpulse(id, mover.force, 0.15);
          }
          explosionMovers.push(mover.id);
        }
      }
      if (explosionMovers.length > 0) {
        const remaining = storeMovers.filter((m: any) => !explosionMovers.includes(m.id));
        updateObject(id, { bodyMovers: remaining } as any);
        pb.bodyMovers = [...remaining];
      } else if (pb.bodyMovers.length !== storeMovers.length) {
        pb.bodyMovers = [...storeMovers];
      } else {
        for (let i = 0; i < pb.bodyMovers.length; i++) {
          if (pb.bodyMovers[i]?.id !== storeMovers[i]?.id) { pb.bodyMovers = [...storeMovers]; break; }
        }
      }
      if (pb.anchored !== obj.anchored) {
        pb.anchored = obj.anchored;
        if (!obj.anchored) pb.isAwake = true;
      }
      // v7.1 FIX: canCollide flipped by a rule (modify_property). Push the
      // change into the CANNON body (filters + body creation/removal) so
      // the part actually starts/stops colliding. Without this, a part
      // made non-collidable mid-game kept colliding, and a part made
      // collidable mid-game (that started non-collidable) had no cannon
      // body to collide with.
      if (pb.canCollide !== obj.canCollide) {
        try { world.refreshBodyCanCollide(obj); } catch { /* never kill the sim */ }
        // refreshBodyCanCollide may have re-created the body entry.
        const refreshed = world.bodies.get(id);
        if (!refreshed) { activeIds.delete(id); continue; }
        // Continue using the refreshed body for the rest of this iteration.
        // (We can't reassign pb in a for-of, but the only field read below
        //  is pb.isGrounded which is updated by world.step on the next tick.)
      }

      // when_touched('parts') - landing frame only.
      const wasGrounded = (pb as any)._wasGrounded;
      if (pb.isGrounded && !wasGrounded) {
        // v7.1: pass the touching part's name so the new partNames filter
        // works. The rule on `id` (the moving part) fires with no
        // actorName, since the thing it landed on is unknown (could be
        // terrain, the baseplate, or another part). Rules with a
        // partNames filter won't match this call.
        try { weildCodeEngine.handleTouch(id, 'parts'); } catch { /* never kill the sim */ }
        try { weluRuntime.handleTouch(id, 'parts'); } catch { /* never kill the sim */ }

        // v7.1 NEW: also fire when_touched on the part `id` landed on (if
        // it's another part). This is the correct "something touched me"
        // semantics per the rule description. The touching part's name is
        // passed as actorName so the partNames filter works.
        const idHalfH = pb.size.y / 2;
        const idBottom = pb.position.y - idHalfH;
        const idObj = objects.get(id);
        const touchingName = idObj && isPart(idObj) ? idObj.name : undefined;
        world.bodies.forEach((other) => {
          if (other.id === id) return;
          if (!other.canCollide) return;
          // XZ overlap check
          const dx = Math.abs(other.position.x - pb.position.x);
          const dz = Math.abs(other.position.z - pb.position.z);
          if (dx > (other.size.x + pb.size.x) / 2 + 0.05) return;
          if (dz > (other.size.z + pb.size.z) / 2 + 0.05) return;
          // `other` is directly below `id` (its top is at id's bottom)
          const otherTop = other.position.y + other.size.y / 2;
          if (Math.abs(otherTop - idBottom) > 0.25) return;
          // Found the part `id` landed on. Fire the rule on it.
          try { weildCodeEngine.handleTouch(other.id, 'parts', undefined, touchingName); } catch { /* never kill the sim */ }
          try { weluRuntime.handleTouch(other.id, 'parts', undefined, touchingName); } catch { /* never kill the sim */ }
        });
      }
      (pb as any)._wasGrounded = pb.isGrounded;
    }

    // Void: fallen parts are deleted (when_destroyed fires).
    const fallen: string[] = [];
    for (const id of activeIds) {
      const pb = world.bodies.get(id);
      if (pb && !pb.anchored && pb.position.y < world.voidY) fallen.push(id);
    }
    if (fallen.length > 0) {
      world.removeBodiesBulk(fallen);
      const s = useStudioStore.getState();
      for (const id of fallen) {
        activeIds.delete(id);
        s.removeObject(id); // fires when_destroyed rules
      }
    }

    // 4. Player touch triggers (when_touched 'player').
    playerTouchChecks();

    // 5. Store sync for moving parts so rules read near-current values
    //    (the client does this at 4 Hz; 7 Hz here is plenty). v6.2.2: this
    //    used to run EVERY tick (30 Hz) - each pass clones the whole
    //    objects Map, which on big maps was the worker's main GC hiccup
    //    source. Also refreshes the hidden-parts set for touch checks.
    storeSyncAccum += dt;
    if (storeSyncAccum >= 1 / STORE_SYNC_HZ) {
      storeSyncAccum = 0;
      ourSyncIds.clear();
      const syncUpdates: Array<{ id: string; position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number } }> = [];
      for (const id of activeIds) {
        const pb = world.bodies.get(id);
        if (!pb || pb.anchored) continue;
        // pass 28: neutral sleep accessor (was the raw cannon body).
        if (world.isBodySleeping(id)) continue;
        syncUpdates.push({
          id,
          position: { x: pb.position.x, y: pb.position.y, z: pb.position.z },
          rotation: { x: pb.rotation.x, y: pb.rotation.y, z: pb.rotation.z },
        });
        ourSyncIds.add(id);
      }
      if (syncUpdates.length > 0) {
        useStudioStore.getState().syncPhysicsPositions(syncUpdates);
      }
      hiddenPartIds.clear();
      useStudioStore.getState().objects.forEach((obj: any) => {
        if (isPart(obj) && obj.showInWorld === false) hiddenPartIds.add(obj.id);
      });
    }

    // 5b. v6.2.2 SLOW BODY SYNC (v6.2.4: 0.15 s, mirrors the client's
    //     PhysicsSimulation slow path): parts CREATED by rules during play
    //     (when_created / create_part) never had a physics body on the server
    //     - players walked straight through rule-spawned walls while their own
    //     client showed a collision (a major rubber-band source). Also removes
    //     bodies whose store part was deleted and pushes rule-moved anchored
    //     positions into the physics world. The pass used to run every 0.5 s:
    //     a freshly spawned part spent up to half a second as a ghost the
    //     character (and other parts) passed straight through - "characters
    //     sometimes pass through unanchored parts". 0.15 s shrinks that ghost
    //     window to a blink while keeping the pass cheap (one light forEach).
    slowPassAccum += dt;
    if (slowPassAccum >= 0.15) {
      slowPassAccum = 0;
      const objectsNow = useStudioStore.getState().objects;
      objectsNow.forEach((obj: any) => {
        if (!isPart(obj) || obj.isCharacterPart) return;
        const pb = world.bodies.get(obj.id);
        if (!pb) {
          // Part created during play: give it a body now.
          if (obj.showInWorld !== false) {
            world.addBody(obj);
            if (!obj.anchored) activeIds.add(obj.id);
          }
          return;
        }
        if (pb.anchored !== obj.anchored) {
          pb.anchored = obj.anchored;
          pb._anchoredDirty = true;
          // v6.2.4: push the flip into the CANNON body too (type + mass) -
          // the mirror flag alone left the boot-time body type in place.
          try { world.refreshBodyAnchored(obj); } catch { /* never kill the pass */ }
          if (obj.anchored) activeIds.delete(obj.id);
          else { activeIds.add(obj.id); pb.isAwake = true; }
        }
        // Rule moved an anchored part: push the store position to physics.
        if (pb.anchored) {
          if (
            Math.abs(pb.position.x - obj.position.x) > 0.001 ||
            Math.abs(pb.position.y - obj.position.y) > 0.001 ||
            Math.abs(pb.position.z - obj.position.z) > 0.001
          ) {
            pb.position = { ...obj.position };
            pb._anchoredDirty = true;
          }
        }
      });
      // Bodies whose store part is gone (rule delete_part etc.): drop them.
      const gone: string[] = [];
      world.bodies.forEach((pb, id) => {
        const obj = objectsNow.get(id);
        if (!obj || !isPart(obj) || obj.isCharacterPart) gone.push(id);
      });
      if (gone.length > 0) {
        world.removeBodiesBulk(gone);
        for (const id of gone) activeIds.delete(id);
      }
    }

    // 5c. v6.2.2 FAR-BODY SLEEPING (0.33 s, mirrors the client's v13.4
    //     play-mode pass): unanchored parts beyond the interest radius of
    //     EVERY player stop simulating; they wake when someone comes near.
    //     "Runs objects only where there are players."
    //     v6.2.6: "where the players are" = their last accepted reports.
    sleepPassAccum += dt;
    if (sleepPassAccum >= 1 / 3 && players.size > 0) {
      sleepPassAccum = 0;
      if (players.size > 0) {
        for (const id of activeIds) {
          const pb = world.bodies.get(id);
          // pass 28: neutral dynamic accessor (was the raw cannon body).
          if (!pb || pb.anchored || !world.isBodyDynamic(id)) continue;
          let inRange = false;
          for (const p of players.values()) {
            const dx = pb.position.x - p.x;
            const dy = pb.position.y - p.y;
            const dz = pb.position.z - p.z;
            if (dx * dx + dy * dy + dz * dz <= INTEREST_RADIUS_SQ) { inRange = true; break; }
          }
          // pass 28: neutral sleep accessors (was the raw cannon body).
          if (!inRange) {
            if (!world.isBodySleeping(id)) { world.setBodySleeping(id, true); pb.isAwake = false; }
          } else if (world.isBodySleeping(id)) {
            world.setBodySleeping(id, false); pb.isAwake = true;
          }
        }
      }
    }
  }

  function buildSnapshot(): any | null {
    // v6.2.2: snapshots are DELTAS. A player is included only when their
    // transform / hp / anim state changed since their last broadcast (or
    // on the periodic keyframe of everyone); a part only when its
    // transform changed AND it is inside the interest radius of some
    // player (or while the join keyframe is catching a newcomer up).
    // Snapshots with literally nothing to say are not sent at all - an
    // idle world no longer broadcasts 15 empty frames every second.

    // Players: changed transforms + hp + anim only, plus a keyframe of
    // EVERYONE every PLAYER_KEYFRAME_SECONDS (late joiners + drift
    // self-healing - clients treat a missing entry as "unchanged").
    // v6.2.6: the transform/hp/anim come from the accepted reports; a
    // pendingTp (spawn slot / respawn / teleport rule) forces the entry
    // out flagged `tp` so the OWNER teleports and everyone else snaps.
    const keyframe = simClock >= nextPlayerKeyframeAt;
    if (keyframe) nextPlayerKeyframeAt = simClock + PLAYER_KEYFRAME_SECONDS;
    const playersOut: any[] = [];
    for (const p of players.values()) {
      let x = p.x, y = p.y, z = p.z;
      let tp = false;
      if (p.pendingTp) {
        x = p.pendingTp.x;
        y = p.pendingTp.y;
        z = p.pendingTp.z;
        p.x = x; p.y = y; p.z = z;
        p.pendingTp = null;
        tp = true;
      }
      const anim = {
        walking: p.walking && p.dyingTimer <= 0,
        // The owner's latch (exactly one rising + one falling edge per hop).
        jumping: p.jumping && p.dyingTimer <= 0,
        dying: p.dyingTimer > 0,
        sprint: p.sprint && p.dyingTimer <= 0,
      };
      const hp = Math.round(p.hp);
      // v7: the rule-set walk speed (rounded to 0.1) rides every player
      // entry - the OWNER applies it to its local sim (a parameter, never
      // a correction); everyone else can ignore it.
      const spd = Math.round((p.speed || 10.8) * 10) / 10;
      const prev = lastPlayerBroadcast.get(p.socketId);
      const changed = !prev || tp ||
        Math.abs(prev.x - x) > 0.01 ||
        Math.abs(prev.y - y) > 0.01 ||
        Math.abs(prev.z - z) > 0.01 ||
        Math.abs(prev.yaw - p.yaw) > 0.02 ||
        prev.hp !== hp ||
        prev.spd !== spd ||
        prev.walking !== anim.walking ||
        prev.jumping !== anim.jumping ||
        prev.dying !== anim.dying ||
        prev.sprint !== anim.sprint;
      if (!keyframe && !changed) continue; // nothing new to say about them
      lastPlayerBroadcast.set(p.socketId, {
        x, y, z, yaw: p.yaw, hp, spd,
        walking: anim.walking, jumping: anim.jumping, dying: anim.dying, sprint: anim.sprint,
      });
      playersOut.push({
        socketId: p.socketId,
        username: p.username,
        position: [x, y, z],
        rotation: [0, p.yaw, 0],
        anim,
        hp,
        spd,
        dying: p.dyingTimer > 0,
        ...(tp ? { tp: 1 } : {}),
      });
    }

    // Player positions (interest tests for parts).
    const plX: number[] = [], plY: number[] = [], plZ: number[] = [];
    for (const p of players.values()) {
      plX.push(p.x); plY.push(p.y); plZ.push(p.z);
    }

    // Join/boot keyframe queue: the next few snapshots re-broadcast every
    // unanchored part once (up to PARTS_KEYFRAME_BUDGET per snapshot) so a
    // client that just arrived learns where physics actually settled
    // everything, not just what moves after it joined.
    if (partsKeyframeQueue === null && partsKeyframeDirty) {
      partsKeyframeQueue = Array.from(activeIds);
      partsKeyframeDirty = false;
    }
    const drained = partsKeyframeQueue
      ? partsKeyframeQueue.slice(0, PARTS_KEYFRAME_BUDGET)
      : [];
    const keyframeIds = drained.length > 0 ? new Set(drained) : null;

    // Changed part transforms since the last broadcast (interest-culled).
    const parts: any[] = [];
    for (const id of activeIds) {
      const pb = world.bodies.get(id);
      if (!pb || pb.anchored) continue;
      const prev = lastBroadcast.get(id);
      const changed = !prev ||
        Math.abs(prev.x - pb.position.x) > 0.01 ||
        Math.abs(prev.y - pb.position.y) > 0.01 ||
        Math.abs(prev.z - pb.position.z) > 0.01 ||
        Math.abs(prev.rx - pb.rotation.x) > 0.5 ||
        Math.abs(prev.ry - pb.rotation.y) > 0.5 ||
        Math.abs(prev.rz - pb.rotation.z) > 0.5;
      if (keyframeIds?.has(id)) {
        // Keyframe parts always go out (a newcomer needs settled state,
        // even for parts outside its current view).
      } else if (changed) {
        // Regular delta: only stream parts some player can actually see
        // (clients render nothing past 320 studs). lastBroadcast is NOT
        // updated for skipped parts, so they naturally re-send the moment
        // they come back into somebody's range.
        let inRange = false;
        for (let i = 0; i < plX.length; i++) {
          const dx = pb.position.x - plX[i];
          const dy = pb.position.y - plY[i];
          const dz = pb.position.z - plZ[i];
          if (dx * dx + dy * dy + dz * dz <= INTEREST_RADIUS_SQ) { inRange = true; break; }
        }
        if (!inRange) continue;
      } else {
        continue;
      }
      parts.push({
        id,
        x: pb.position.x, y: pb.position.y, z: pb.position.z,
        rx: pb.rotation.x, ry: pb.rotation.y, rz: pb.rotation.z,
      });
      lastBroadcast.set(id, { x: pb.position.x, y: pb.position.y, z: pb.position.z, rx: pb.rotation.x, ry: pb.rotation.y, rz: pb.rotation.z });
    }

    // Rule-driven full part updates (color/size/transparency/...).
    // v6.2.7: NEW and DELETED parts ride the same channel - a deleted
    // part broadcasts { id, deleted: true }, a rule-created part carries
    // its full record (clients addObject when the id is unknown).
    const objects = useStudioStore.getState().objects;
    if (lastObjectsRef) {
      let budget = 200; // per-snapshot cap keeps huge rule storms bounded
      for (const id of Array.from(lastObjectsRef.keys())) {
        if (budget <= 0) break;
        if (!objects.has(id)) {
          partUpdatesOut.push({ id, deleted: true });
          lastObjectsRef.delete(id);
          budget -= 1;
        }
      }
      objects.forEach((obj: any, id: string) => {
        if (budget <= 0) return;
        if (!isPart(obj)) return;
        const prev = lastObjectsRef!.get(id);
        if (prev === obj) return;
        lastObjectsRef!.set(id, obj);
        if (prev) {
          if (ourSyncIds.has(id)) {
            // Our transform sync only changes position/rotation - anything
            // else changing means a rule touched it too. Cheap field check;
            // a full deep-compare is overkill on the hot path.
            if (
              prev.color === obj.color &&
              prev.size?.x === obj.size?.x && prev.size?.y === obj.size?.y && prev.size?.z === obj.size?.z &&
              prev.transparency === obj.transparency &&
              prev.material === obj.material &&
              prev.label === obj.label
            ) return;
          }
        }
        partUpdatesOut.push(obj);
        budget -= 1;
      });
    } else {
      lastObjectsRef = new Map(objects as any);
    }

    // pass 27.2: stream world settings (WeLua time-of-day / weather) when
    // the host's copy changed - clients run scripts with no world
    // authority, so this is the only way their sky stays in sync.
    const wsNow = useStudioStore.getState().worldSettings;
    let wsOut: { timeOfDay: number; weatherType: string } | null = null;
    if (wsNow.timeOfDay !== lastSentTimeOfDay || wsNow.weatherType !== lastSentWeather) {
      wsOut = { timeOfDay: wsNow.timeOfDay, weatherType: wsNow.weatherType };
    }

    // v6.2.2: nothing changed anywhere -> send nothing at all.
    if (
      playersOut.length === 0 &&
      parts.length === 0 &&
      partUpdatesOut.length === 0 &&
      fxOut.length === 0 &&
      messagesOut.length === 0 &&
      wsOut === null
    ) {
      return null;
    }

    seq += 1;
    if (partsKeyframeQueue && drained.length > 0) {
      partsKeyframeQueue.splice(0, drained.length);
      if (partsKeyframeQueue.length === 0) partsKeyframeQueue = null;
    }

    if (wsOut) {
      lastSentTimeOfDay = wsNow.timeOfDay;
      lastSentWeather = wsNow.weatherType;
    }

    return {
      t: 'snapshot',
      seq,
      players: playersOut,
      parts,
      partUpdates: partUpdatesOut.splice(0, partUpdatesOut.length),
      fx: fxOut.splice(0, fxOut.length),
      messages: messagesOut.splice(0, messagesOut.length),
      ...(wsOut ? { worldSettings: wsOut } : {}),
    };
  }

  // Start the rules engine (single authority).
  try {
    weildCodeEngine.start();
    // v7.4: WeLua runs on the gamehost with FULL world authority -
    // scripts' world changes apply for everyone; player-only effects go
    // through the same per-player effect queue the rules use.
    try { weluRuntime.setWorldAuthority(true); weluRuntime.start(); } catch (e) { console.error('[WeLua] gamehost start failed', e); }
  } catch (e: any) {
    console.warn('[world-runtime] engine start failed (continuing physics-only):', e?.message);
  }

  const tick = setInterval(() => {
    if (!running) return;
    const now = Date.now();
    if (players.size === 0) {
      // v6.2.2 EMPTY-INSTANCE PAUSE: with no players in the room there is
      // nothing anybody can observe. The physics step, the rules engine
      // (its rAF callback is held by the polyfill), the store write-back
      // and the snapshots all stop. The empty-grace sweeper disposes this
      // worker soon anyway; until then it costs ~one interval callback.
      if (!idle) {
        idle = true;
        enginePaused = true;
        simAccum = 0; snapAccum = 0; storeSyncAccum = 0; slowPassAccum = 0; sleepPassAccum = 0;
      }
      lastTime = now;
      return;
    }
    if (idle) {
      // Someone joined: unfreeze the rules engine (release the held rAF
      // callback) and restart the clocks without integrating the gap.
      idle = false;
      enginePaused = false;
      lastTime = now;
      simAccum = 0; snapAccum = 0; storeSyncAccum = 0; slowPassAccum = 0; sleepPassAccum = 0;
      const cb = heldRafCb;
      heldRafCb = null;
      if (cb) setTimeout(() => cb(Date.now()), 16);
    }
    let frameDt = (now - lastTime) / 1000;
    lastTime = now;
    if (frameDt > 0.25) frameDt = 0.25; // catch-up clamp after stalls

    simAccum += frameDt;
    snapAccum += frameDt;
    let stepped = false;
    while (simAccum >= SIM_DT) {
      stepSim(SIM_DT);
      simAccum -= SIM_DT;
      stepped = true;
    }
    // v7: flush targeted messages right after the sim pass that produced
    // them (they are latency-sensitive chat-like text, not world state).
    if (targetedMessages.length > 0) {
      post({ t: 'pmsg', messages: targetedMessages.splice(0, targetedMessages.length) });
    }
    if (stepped && snapAccum >= 1 / SNAPSHOT_HZ) {
      snapAccum = 0;
      const snap = buildSnapshot();
      if (snap) post(snap); // null = nothing changed, nothing to send
    }
  }, 1000 / SIM_HZ);

  function shutdown(): void {
    if (!running) return;
    running = false;
    clearInterval(tick);
    try { weildCodeEngine.stop(); } catch { /* already stopped */ }
    try { weluRuntime.stop(); } catch { /* already stopped */ }
    post({ t: 'stopped' });
    setTimeout(() => process.exit(0), 50).unref();
  }

  post({ t: 'ready', players: 0, parts: queue.length, spawn: [spawnFeet.x, spawnFeet.y, spawnFeet.z] });
}

main().catch((e) => {
  console.error('[world-runtime] fatal:', e);
  fatal(String(e?.message || e));
});
