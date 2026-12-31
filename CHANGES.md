# WeildBuild rebuild - what changed and why

## 1. "Join a game, leave it, it never loads" - FIXED

**Root cause (reproduced 3/3 in the browser, then verified fixed 3/3):**
Leaving abruptly (back button, navigation, tab close, crash, network blip) sends no
`game:leave`. The game host still listed the old socket, and its duplicate-session
guard used a 5-second "last packet" guess to decide whether the old session was
"actively playing in another window". A quick re-join was therefore kicked with
`duplicate_session`, and the client showed "Already Playing This Game" with only a
Leave button - over a curtain that said "Waking the game server".

**Rebuild:**
- `server/src/gamehost/index.ts`: before rejecting a newcomer, the host ASKS the old
  session (`game:probe` / `game:probeAck`, 1.2 s deadline). An answer means it is
  really alive (reject, unless the newcomer asked for a takeover). No answer means
  dead: it is evicted and the newcomer joins at once. The `lastSeen` heuristic and
  its bookkeeping are gone. `game:leave` and `disconnect` share one `leaveRoom()`.
- `browser/src/components/app/GamePlayer.tsx`: answers the host's probe;
  `duplicate_session` is never a dead end (Take over / Leave); every session owns
  its Socket.IO Manager (`forceNew`); a `refreshUser()` no longer re-runs the socket
  effect (it emitted leave + join before); `netcode-bridge` reset is complete.

## 2. Game rooms no longer live in the games database

- `server/src/db/room-registry.ts` (new): hosts and rooms are in-memory on Main.
  Placement, the server browser, the admin overview, backups and health read the
  registry. No room query waits on the database, so a slow or offline database can
  never fail a join, a game delete or a game listing because of rooms.
- `server/src/db/instances.ts`: same API, rebuilt on the registry (zero room
  round trips on a join; was 3-6).
- `gamehost/instances.ts`: closed rooms are reported to Main exactly once. They used
  to be re-sent forever (up to 50 per heartbeat, ~53 database writes every 15 s).
- `gamehost/index.ts`: one heartbeat in flight at a time.
- Host registrations are mirrored to `server_hosts` best-effort (for Main restarts);
  that mirror can fail freely. `game_instances` is no longer written.

## 3. Camera: one system instead of four

- `browser/src/lib/game-engine/camera-rig.ts` (new): the one camera system.
  Conventions are defined once: pitch is ALWAYS the look direction's elevation, so
  third and first person share one formula. The editor's "drag down = look up" and
  the play camera's standard direction are one documented flag (`dragY`).
- `browser/src/lib/game-engine/camera-input.ts` (new): the one pointer binding
  (drag, pan, pinch, wheel, context menu) for both modes.
- `EditorCameraRig.tsx` and the play camera in `StudioPlayViewport.tsx` are thin
  again: they call the rig. `camera-look.ts` is gone; `GameWorld.tsx` lost its
  never-rendered second camera and world (2,799 -> 388 lines, only the live
  mobile controls remain).
- Bugs removed by construction: the view no longer swings ~57 degrees on a
  first-person toggle; a script camera without a yaw no longer mixes degrees and
  radians; WeildCode camera blocks now actually take the camera over; the popper's
  pitch dead-reckoning gets the correct sign.
- `scripts/test-camera-rig.ts`: 54 checks (conventions, both drag directions,
  first-person consistency, zoom hysteresis, free-fly, animations, frame-rate
  independence, script units).

## 4. Errors are shown, never hidden

- Server: `safeHandler` maps failures to honest statuses and messages
  (database offline -> 503, timeout -> 504, not found -> 404; otherwise the real
  reason, scrubbed of credentials) instead of "An internal error occurred".
- Browser: `GameErrorBoundary.tsx` (new) - a render error, frame-loop error or
  script error inside a game shows "The game hit an error" with the message and a
  Leave button, instead of a blank canvas or a curtain that never lifts.
- World settings load DEFAULTS FIRST, so a world missing a key (an older client,
  the API) can no longer crash the renderer (one missing sky color did).
- Every playable world gets a character body (a world published without the
  character parts rendered the player as nothing).

## Verification

- Server: `npm run build` OK; `npm run test:all` 11/11 suites (new: room registry,
  probe guard).
- Browser: `tsc` 0 errors; `npm run test:all` all suites; `next build` OK; ESLint
  93 errors (baseline 96), 0 in the rebuilt files.
- End to end on the production build: join -> abrupt leave -> fast rejoin 3/3 in
  the game in 2.5 s (was 3/3 locked out); play camera drag / zoom / first person
  verified by reading the camera; editor drag / WASD / wheel verified.
