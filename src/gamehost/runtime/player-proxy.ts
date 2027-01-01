// WeildBuild Game Host, PLAYER PROXY motion
//
// Each player owns their character on their own device and reports where
// they are and how fast they are trying to move. The authority keeps a proxy
// body per player so the world reacts to them: a free crate is pushed, a
// pressure plate is touched. The proxy turns those reports into motion.
//
// The old rule was velocity = (report - body) / dt, clamped at 30 studs/s.
// The proxy drove to the newest report at up to 30 studs/s, arrived early,
// then stood still until the next report - so a walking player RAMMED
// everything they walked into several times a second, and could not push
// steadily at all.
//
// The proxy now moves the way the player moves:
//   • it stays a kinematic driver (free parts are pushed with unlimited
//     force, which is what makes pushing feel right), but it never pushes
//     into a FIXED body: the engine's own contact normals tell it when the
//     player is pressing against a wall or an anchored part;
//   • its base motion is the velocity the player is TRYING to move at.
//     That matters for pushing: the pushing player's own client holds the
//     crate as a fixed proxy (the authority simulates it), so their
//     character is stopped dead at the crate and their ACTUAL velocity is
//     zero. The intent is not - and it is what keeps the crate moving;
//   • while pushing, the proxy may run a little ahead of the player (the
//     crate moves on the authority, the player sees it a moment later and
//     follows), and the brake on that never stops the push;
//   • a small correction keeps the proxy on the player (a correction is not
//     a shove), and a large gap (respawn, lag spike, the first report) is
//     closed at the player's measured speed, capped at the 30 studs/s
//     safety clamp;
//   • clients that do not report a velocity are followed by position alone,
//     at their measured speed - continuous, never the old ramming.

export interface ProxyReport {
  x: number;
  y: number;
  z: number;
  /** simClock time the report was accepted. */
  reportAt: number;
  /** Studs/s between the last two accepted reports (0 until measured). */
  speed: number;
  hasSpeed: boolean;
  /** vx / vz: the horizontal velocity the player is trying to move at;
   *  vy: their vertical velocity (studs/s). `hasVel` is false for older clients. */
  vx: number;
  vy: number;
  vz: number;
  hasVel: boolean;
}

/** Largest speed the proxy may use to close a large gap (studs/s). */
const SAFETY_MAX_STUDS_PER_S = 30;
/** Speed for closing small gaps: keeps the proxy on the player without shoving. */
const CORRECTION_STUDS_PER_S = 4;
/** Gaps beyond this are closed at the player's own speed instead. */
const LARGE_GAP_STUDS = 3;
/** How far the proxy may run AHEAD of the player while pushing (studs). The
 *  crate moves on the authority, the player sees it a moment later and
 *  follows; the proxy waits for them within this reach. */
const PUSH_REACH_STUDS = 2.5;
/** Beyond the reach the push fades out over this distance (full at the
 *  reach, nothing at reach + fade): a proxy only pushes what its player is
 *  touching. The crate moves before the player does, so a pushing proxy
 *  normally rides a little into this zone. */
const PUSH_FADE_STUDS = 3;
/** This far ahead of the player the proxy has lost them (they were moved
 *  back, or cannot follow at all): it stops pushing and comes back. */
const LOST_AHEAD_STUDS = 8;
/** Horizontal intent from which the proxy counts as pushing something. */
const PRESSING_STUDS_PER_S = 1;
/** Largest reported velocity component that is believed (studs/s). */
const MAX_BELIEVED_VELOCITY = 60;

/** Record a newly accepted report: measures the player's speed from the previous one.
 *  Call BEFORE overwriting the stored position with the new report. */
export function measureReportSpeed(
  previous: { x: number; y: number; z: number; reportAt: number; speed: number; hasSpeed: boolean },
  next: { x: number; y: number; z: number },
  now: number,
): number {
  // Clients report as often as every 25 ms while moving, so a 10 ms floor
  // is what separates two reports from one instant.
  const interval = now - previous.reportAt;
  if (!(interval > 0.01) || !previous.hasSpeed) {
    // First usable report (or two reports in one instant): nothing to measure yet.
    return previous.hasSpeed ? previous.speed : 0;
  }
  const d = Math.hypot(next.x - previous.x, next.y - previous.y, next.z - previous.z);
  const measured = d / interval;
  // Light smoothing: one odd report must not double or halve the budget.
  return previous.speed + (measured - previous.speed) * 0.5;
}

/** Validate a report's velocity. Returns null when it is missing or implausible. */
export function readReportVelocity(m: { vx?: unknown; vy?: unknown; vz?: unknown }): { x: number; y: number; z: number } | null {
  const vx = Number(m.vx), vy = Number(m.vy), vz = Number(m.vz);
  if (![vx, vy, vz].every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_BELIEVED_VELOCITY)) return null;
  return { x: vx, y: vy, z: vz };
}

/** Velocity (studs/s) for the proxy this step. `body` is the proxy's current
 *  position (its CENTER), `report` the last accepted report (feet position),
 *  `playerHeight` the pill height so the vertical target is the body center,
 *  `walls` normals pointing from whatever blocks the proxy INTO it (contacts
 *  with fixed bodies from physics.ts namedCharacterContactNormals, and the
 *  "blocked part ahead" normals the runtime adds): the push never goes
 *  along -normal, it slides along it instead. */
export function proxyVelocity(
  body: { position: { x: number; y: number; z: number } },
  report: ProxyReport,
  playerHeight: number,
  dt: number,
  walls: ReadonlyArray<{ x: number; y: number; z: number }> = [],
): { x: number; y: number; z: number } {
  if (!(dt > 0)) return { x: 0, y: 0, z: 0 };
  const dx = report.x - body.position.x;
  const dy = report.y + playerHeight / 2 - body.position.y;
  const dz = report.z - body.position.z;
  const dist = Math.hypot(dx, dy, dz);

  // Following speed for a position-only client / a large gap: the player's
  // measured speed with headroom, at least a brisk walk's third so the last
  // stretch after a stop is not a crawl, never above the safety clamp.
  const playerSpeed = report.hasSpeed
    ? Math.min(SAFETY_MAX_STUDS_PER_S, Math.max(6, report.speed * 1.1 + 1))
    : SAFETY_MAX_STUDS_PER_S;

  // An older client (no velocity in its reports): follow the position alone.
  if (!report.hasVel) {
    if (dist < 1e-6) return { x: 0, y: 0, z: 0 };
    const correction = Math.min(dist / dt, playerSpeed);
    return { x: (dx / dist) * correction, y: (dy / dist) * correction, z: (dz / dist) * correction };
  }

  // The base motion: what the player tries to do - minus any part of it
  // that goes into a wall (the player slides along it instead).
  let bx = report.vx;
  let bz = report.vz;
  for (const w of walls) {
    if (Math.abs(w.y) >= 0.7) continue; // the ground (or a slope) is not a wall
    const into = bx * w.x + bz * w.z;
    if (into < 0) { bx -= w.x * into; bz -= w.z * into; }
  }
  const by = report.vy;
  if (dist < 1e-6) return { x: bx, y: by, z: bz };
  const planar = Math.hypot(bx, bz);

  // How far the proxy is AHEAD of the player along the direction it presses
  // (<= 0: behind, or beside). The crate it pushes moves before the player
  // does, so some lead is expected while pushing.
  const ahead = planar >= PRESSING_STUDS_PER_S ? -(dx * bx + dz * bz) / planar : 0;

  let budget: number;
  if (planar < PRESSING_STUDS_PER_S) {
    budget = playerSpeed; // not pressing anywhere: follow the reports
  } else if (ahead > LOST_AHEAD_STUDS) {
    // Lost the player: stop pushing and come back.
    budget = Math.max(playerSpeed, planar + CORRECTION_STUDS_PER_S);
  } else if (ahead > PUSH_REACH_STUDS) {
    // Pushing past the player's reach: the push fades out with the distance.
    budget = planar * Math.min(1, (ahead - PUSH_REACH_STUDS) / PUSH_FADE_STUDS);
  } else if (dist > LARGE_GAP_STUDS) {
    budget = playerSpeed; // behind or beside the player: catch up
  } else {
    budget = CORRECTION_STUDS_PER_S; // on the player: a gentle correction
  }
  const correction = Math.min(dist / dt, budget);
  return {
    x: bx + (dx / dist) * correction,
    y: by + (dy / dist) * correction,
    z: bz + (dz / dist) * correction,
  };
}
