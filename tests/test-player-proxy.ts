// WeildBuild, player proxy motion test (the "camera bugs when I push a box" fix)
//
// A player owns their character and reports their position and the velocity
// they try to move at. The authority drives a kinematic proxy from those
// reports so free crates react. The old rule (velocity = distance to the
// newest report / dt, clamped at 30 studs/s) made the proxy ram whatever the
// player walked into several times a second: the crate was kicked ahead in
// bursts, tipped and bounced, and those positions were streamed back to the
// pushing player, whose camera ended up inside the crate.
//
// The pushing player's own client holds the crate as a FIXED proxy (the
// authority simulates free parts), so their character is stopped dead at the
// crate while they keep pressing. This test drives the real physics with a
// simulated player of exactly that kind - who sees the crate only STREAM_S
// seconds after the authority moved it - and checks:
//   A. a free crate is pushed steadily, about at walking speed, no kicks;
//   B. a crate that cannot move (against a wall) is not pushed through, and
//      the proxy stays with the player; the same for a low anchored step;
//   C. the proxy keeps up with a player walking on open ground;
//   D. a player who does NOT follow (they are held back) cannot shove a crate
//      across the world: the push fades out just beyond their reach.
//
// Usage: npx tsx tests/test-player-proxy.ts

import assert from "node:assert";
import { PhysicsWorld, ensureRapierReady, GRAVITY, DEFAULT_CHARACTER_HITBOX_SIZE } from "../engine/game-engine/physics";
import { measureReportSpeed, proxyVelocity, type ProxyReport } from "../src/gamehost/runtime/player-proxy";

const WALK = 16;             // studs/s, the default walk speed
const DT = 1 / 60;
const H = DEFAULT_CHARACTER_HITBOX_SIZE.y;
/** The real worlds' gravity (the engine default is -35); set per scenario run. */
let GRAVITY_UNDER_TEST = GRAVITY;
const STREAM_S = 0.2;        // the pushing player sees the crate this late
const CRATE_HALF = 2;        // the crate is 4 studs deep
const FACE = CRATE_HALF + 0.24; // crate centre to the player's feet at its face

type Part = { id: string; position: { x: number; y: number; z: number }; size: { x: number; y: number; z: number }; anchored: boolean };

function makeWorld(parts: Part[]) {
  const world = new PhysicsWorld({ gravity: GRAVITY_UNDER_TEST, collisionsEnabled: true, waterForce: 0, waterDirection: { x: 0, y: 0, z: 0 }, experimentalSolver: false } as any);
  for (const p of parts) {
    world.addBody({
      id: p.id, name: p.id, type: "Block", position: p.position, size: p.size, rotation: { x: 0, y: 0, z: 0 },
      color: "#888", material: "Plastic", transparency: 0, reflectance: 0, anchored: p.anchored, canCollide: true, bodyMovers: [],
    } as any);
  }
  const proxy = world.addNamedCharacterBody("alice", { x: 0, y: 0.01, z: 6 })!;
  world.setNamedCharacterKinematic("alice"); // the gamehost's player proxy (world-runtime.ts)
  for (let i = 0; i < 90; i++) world.step(DT); // settle the parts, seat the proxy
  return { world, proxy };
}

const BASE: Part = { id: "base", position: { x: 0, y: -0.5, z: 0 }, size: { x: 256, y: 1, z: 256 }, anchored: true };
const CRATE: Part = { id: "crate", position: { x: 0, y: 1.5, z: -4 }, size: { x: 4, y: 3, z: 4 }, anchored: false };
const WALL: Part = { id: "wall", position: { x: 0, y: 3, z: -7 }, size: { x: 12, y: 6, z: 2 }, anchored: true };
/** An anchored block where the crate otherwise stands: the player walks into it and presses. */
const BLOCK: Part = { id: "block", position: { x: 0, y: 1.5, z: -4 }, size: { x: 4, y: 3, z: 4 }, anchored: true };

interface RunOptions {
  mode: "old" | "new";
  /** seconds the player keeps pressing toward the crate */
  pressS: number;
  /** true: the player reports the velocity they try to move at (new clients) */
  velocity: boolean;
  /** false: the player never moves forward (something else holds them back) */
  follow?: boolean;
}

/** Simulate the pushing player's client + the authority for `pressS` seconds. */
function run(parts: Part[], o: RunOptions) {
  const { world, proxy } = makeWorld(parts);
  const cratePart = parts.find((p) => p.id === "crate");
  const crate = () => (cratePart ? world.bodies.get("crate")! : null);
  // What the player walks into: the crate, or the anchored block.
  const obstacle = () => world.bodies.get(cratePart ? "crate" : "block")!;
  const startZ = obstacle().position.z;
  const report: ProxyReport = { x: 0, y: 0, z: 6, reportAt: 0, speed: 0, hasSpeed: false, vx: 0, vy: 0, vz: 0, hasVel: false };
  let now = 0, nextReportAt = 0;
  let pushBlocked = false, pushContact = false; // as the runtime checks them after each step (world-runtime.ts)
  let appliedX = 0, appliedZ = 0; // the proxy's last applied velocity (as the runtime keeps it)
  let playerZ = 6;                 // the player's feet (they start 10 studs behind the crate)
  const crateHistory: number[] = []; // crate z per client frame, for the late stream
  const speeds: number[] = [];
  let maxSpeed = 0, maxTilt = 0, maxAhead = 0, tiltAt = 0, steadyTilt = 0;
  const steps = Math.round(o.pressS / DT);
  for (let i = 0; i < steps; i++) {
    // --- the player's client: presses toward -Z at walking speed; blocked by
    // the crate as it saw it STREAM_S seconds ago.
    const seen = crateHistory[Math.max(0, crateHistory.length - Math.round(STREAM_S / DT) - 1)] ?? startZ;
    playerZ = o.follow === false ? Math.max(startZ + FACE, playerZ - WALK * DT) : Math.max(seen + FACE, playerZ - WALK * DT);
    crateHistory.push(obstacle().position.z);
    // Reports: whenever the position moved, otherwise a 0.5 s keepalive.
    if (now >= nextReportAt) {
      const moved = Math.abs(playerZ - report.z) > 0.05;
      const vel = o.velocity ? { x: 0, y: 0, z: -WALK } : null;
      if (o.mode === "new") {
        report.speed = measureReportSpeed(report, { x: 0, y: 0, z: playerZ }, now);
        report.hasSpeed = true;
      }
      report.reportAt = now;
      report.z = playerZ;
      if (vel) { report.vx = vel.x; report.vy = vel.y; report.vz = vel.z; report.hasVel = true; } else { report.hasVel = false; }
      nextReportAt = now + (moved ? 0.025 : 0.5);
    }
    // --- the authority: the proxy follows the reports.
    const pressing = report.hasVel && Math.hypot(report.vx, report.vz) >= 1;
    let v: { x: number; y: number; z: number };
    if (o.mode === "old") {
      const dx = report.x - proxy.position.x, dy = report.y + H / 2 - proxy.position.y, dz = report.z - proxy.position.z;
      const m = Math.hypot(dx, dy, dz) || 1;
      const sc = Math.min(m / DT, 30) / m;
      v = { x: dx * sc, y: dy * sc, z: dz * sc };
    } else {
      // The runtime's rule for a pushed part that will not move (world-runtime.ts).
      const walls = world.namedCharacterContactNormals("alice");
      if (pressing && world.namedCharacterWallAhead("alice", report.vx, report.vz, 2.5)) { const planar = Math.hypot(report.vx, report.vz); walls.push({ x: -report.vx / planar, y: 0, z: -report.vz / planar }); }
      if (pressing && (pushBlocked || !world.namedCharacterPushRoom("alice", report.vx, report.vz, 0.6))) { const planar = Math.hypot(report.vx, report.vz); walls.push({ x: -report.vx / planar, y: 0, z: -report.vz / planar }); }
      v = proxyVelocity(proxy, report, H, DT, walls);
      { const hs = Math.hypot(v.x, v.z); if (hs > 30) { v.x *= 30 / hs; v.z *= 30 / hs; } } // PROXY_MAX_STUDS_PER_S (world-runtime.ts)
      appliedX = v.x; appliedZ = v.z;
    }
    proxy.velocity.set(v.x, v.y, v.z);
    proxy.wakeUp();
    const c = crate();
    const before = c ? c.position.z : 0;
    world.step(DT);
    { const contact = pressing && world.namedCharacterPushContact("alice"); pushBlocked = contact && pushContact && world.namedCharacterPushBlocked("alice", appliedX, appliedZ); pushContact = contact; } // the runtime's post-step check
    now += DT;
    if (c) {
      const sp = Math.abs(c.position.z - before) / DT;
      speeds.push(sp);
      maxSpeed = Math.max(maxSpeed, sp);
      const tilt = Math.max(Math.abs(c.rotation.x), Math.abs(c.rotation.z));
      if (tilt > maxTilt) { maxTilt = tilt; tiltAt = now; }
      // The steady push: once the crate is moving (past the first-contact rock).
      if (c.position.z < startZ - 1) steadyTilt = Math.max(steadyTilt, tilt);
    }
    maxAhead = Math.max(maxAhead, report.z - proxy.position.z);
  }
  const recent = speeds.slice(Math.floor(speeds.length / 2));
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const endZ = crate() ? crate()!.position.z : obstacle().position.z;
  return { pushed: startZ - endZ, maxSpeed, avg, maxTilt, tiltAt, steadyTilt, maxAhead, gap: Math.abs(report.z - proxy.position.z), proxyZ: proxy.position.z, playerZ: report.z };
}

/** A player who walks across open ground: the proxy must keep up with them. */
function walkAcross(mode: "old" | "new", velocity: boolean) {
  const { world, proxy } = makeWorld([BASE]);
  const report: ProxyReport = { x: 0, y: 0, z: 6, reportAt: 0, speed: 0, hasSpeed: false, vx: 0, vy: 0, vz: -WALK, hasVel: velocity };
  let now = 0, maxGap = 0;
  for (let i = 0; i < 120; i++) {
    if (i % 2 === 0) { // a report every ~33 ms
      report.speed = measureReportSpeed(report, { x: 0, y: 0, z: 6 - WALK * now }, now);
      report.hasSpeed = true;
      report.reportAt = now;
      report.z = 6 - WALK * now;
    }
    const v = mode === "old"
      ? (() => { const dz = report.z - proxy.position.z; const m = Math.abs(dz) || 1; return { x: 0, y: 0, z: Math.min(m / DT, 30) / m * dz }; })()
      : proxyVelocity(proxy, report, H, DT, world.namedCharacterContactNormals("alice"));
    proxy.velocity.set(v.x, v.y, v.z);
    proxy.wakeUp();
    world.step(DT);
    now += DT;
    maxGap = Math.max(maxGap, Math.abs(report.z - proxy.position.z));
  }
  return { gap: Math.abs(report.z - proxy.position.z), maxGap };
}

async function main() {
  await ensureRapierReady();
  // Every scenario runs under the engine's default gravity AND under the
  // much stronger gravity the published worlds use (a crate pressed onto the
  // floor five times harder is a very different thing to push).
  for (const g of [GRAVITY, -196.2]) {
    GRAVITY_UNDER_TEST = g;
    console.log(`\n--- gravity ${g} ---`);
    await scenarios();
  }
  console.log("\n✓ player proxy motion: ALL PASS");
  process.exit(0);
}

async function scenarios() {
  const f = (n: number) => n.toFixed(2);

  // A. Pushing a free crate in the open.
  const oldA = run([BASE, CRATE], { mode: "old", pressS: 3, velocity: true });
  const newA = run([BASE, CRATE], { mode: "new", pressS: 3, velocity: true });
  console.log(`A. push, old rule:   crate moved ${f(oldA.pushed)} studs, fastest ${f(oldA.maxSpeed)} studs/s, steady ${f(oldA.avg)} studs/s, tilt ${f(oldA.maxTilt)} rad, proxy up to ${f(oldA.maxAhead)} studs ahead of the player`);
  console.log(`A. push, new rule:   crate moved ${f(newA.pushed)} studs, fastest ${f(newA.maxSpeed)} studs/s, steady ${f(newA.avg)} studs/s, rock at first contact ${f(newA.maxTilt)} rad, tilt while pushed ${f(newA.steadyTilt)} rad, proxy up to ${f(newA.maxAhead)} studs ahead of the player`);
  assert.ok(newA.pushed > 20, `a pushing player moves the crate a long way (${f(newA.pushed)} studs in 3 s)`);
  assert.ok(newA.maxSpeed < WALK * 1.3, `the crate is never kicked (fastest ${f(newA.maxSpeed)} studs/s)`);
  assert.ok(newA.steadyTilt < 0.1, `the crate stays upright while it is pushed (tilt ${f(newA.steadyTilt)} rad)`);
  assert.ok(newA.maxTilt < 0.5, `the rock at first contact stays small (${f(newA.maxTilt)} rad) - a singleplayer body walking into the same crate rocks it about 0.15 rad`);
  assert.ok(newA.avg > 6, `the crate keeps moving while the player keeps pressing (steady ${f(newA.avg)} studs/s)`);
  assert.ok(newA.maxAhead < 6, `the proxy stays with the pushing player (up to ${f(newA.maxAhead)} studs ahead - the crate leads the player by the stream latency)`);
  // With the player really blocked by the streamed crate, the old rule could
  // not push at all: the proxy only ever drove TO the reported position.
  assert.ok(oldA.pushed < 2, `for comparison, the old rule barely moves the crate for a blocked player (${f(oldA.pushed)} studs in 3 s)`);

  // B. The crate cannot move (against a wall): nothing is pushed through it,
  //    and the proxy stays with the player. The same for an anchored block.
  const newB = run([BASE, CRATE, WALL], { mode: "new", pressS: 3, velocity: true });
  console.log(`B. blocked crate:    crate moved ${f(newB.pushed)} studs, proxy ${f(newB.gap)} studs from the player`);
  assert.ok(newB.pushed < 0.5, `a crate against a wall stays put (moved ${f(newB.pushed)} studs)`);
  assert.ok(newB.gap < 1.0, `the proxy stays with a player who is pinned (${f(newB.gap)} studs apart)`);
  const newC = run([BASE, BLOCK], { mode: "new", pressS: 3, velocity: true });
  console.log(`C. anchored block:   block moved ${f(newC.pushed)} studs, proxy ${f(newC.gap)} studs from the player after 3 s of pressing`);
  assert.ok(newC.pushed < 0.01, `an anchored block stays put (moved ${f(newC.pushed)} studs)`);
  assert.ok(newC.gap < 1.0, `the proxy stays with a player pressing against a wall (${f(newC.gap)} studs apart)`);

  // D. The player does not follow: the crate stops just beyond their reach.
  const newD = run([BASE, CRATE], { mode: "new", pressS: 4, velocity: true, follow: false });
  console.log(`D. player held back: crate moved ${f(newD.pushed)} studs in 4 s of pressing, proxy ${f(newD.gap)} studs ahead of the player`);
  // (Under the engine's light default gravity the crate keeps sliding a
  // little on its own once the push stops; under the worlds' gravity it
  // stops almost at once.)
  assert.ok(newD.pushed < 12, `a player who does not follow cannot shove the crate across the world (moved ${f(newD.pushed)} studs)`);
  assert.ok(newD.gap < 6.5, `the proxy waits just beyond the player's reach (${f(newD.gap)} studs ahead)`);
  console.log("✓ a player who does not follow cannot shove a crate away");

  // E. Walking on open ground.
  const wNew = walkAcross("new", true), wNewPos = walkAcross("new", false), wOld = walkAcross("old", true);
  console.log(`E. open ground:      proxy gap to the player - new rule ${f(wNew.gap)} studs (max ${f(wNew.maxGap)}), position-only ${f(wNewPos.gap)} (max ${f(wNewPos.maxGap)}), old rule max ${f(wOld.maxGap)}`);
  assert.ok(wNew.gap < 1.5 && wNew.maxGap < 3, `the proxy keeps up with a walking player (${f(wNew.maxGap)} studs behind at worst)`);
  assert.ok(wNewPos.gap < 1.5 && wNewPos.maxGap < 3, `the proxy keeps up with a position-only player (${f(wNewPos.maxGap)} studs behind at worst)`);
}

main().catch((e) => {
  console.error("✗ player proxy test failed:", e);
  process.exit(1);
});
