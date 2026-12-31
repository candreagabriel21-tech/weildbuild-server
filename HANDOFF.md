# WeildBuild 1.0.0 Alpha — rewrite handoff

Living document. Updated after every verified milestone. Read this first when resuming.

## Locations (all inside the sandbox project)
- `reference/weildbuild-browser`, `reference/weildbuild-server` — cloned OLD repos, READ-ONLY. Never edit.
- `rewrite/weildbuild-server` — NEW server (TypeScript, one process + laptop bridge).
- `rewrite/weildbuild-browser` — NEW client (Next.js 16, React 19, R3F, Rapier).
- `scripts/` — helper scripts (probe-pg.mjs etc.).
- `download/` — delivered zips.

## Architecture decisions (locked 2026-12-31)
1. TWO repos, no duplicated engine. The server never runs physics and never interprets world content: `studioState` is an opaque, size-capped JSON blob stored compressed (WBGZ1) in `game_worlds`.
2. Server = ONE process (API + Socket.IO realtime + game rooms + bridge endpoints). Rooms live in memory only, never in the DB (this removes the join/leave bug class: heartbeat upsert racing Main's create, and journal jams).
3. No Prisma. `pg` + `db/schema.sql` (same tables/columns as today so existing laptop data keeps working) + idempotent migrations. Removes the "stale Prisma client" outage class.
4. Laptop Bridge kept: laptop polls Render over outbound HTTPS; embedded Postgres + file storage on the computer. Render keeps a read-through cache; writes are acknowledged only after the laptop confirms (no journal).
5. Instant social: every friends write emits a typed event on the server bus → pushed to ALL sockets of every affected user (`social:update` with the new relationship). Client applies to its store at once.
6. Physics: Rapier 0.21 (state of the art WASM engine) with a new layer: Rapier KinematicCharacterController, colliders for EVERY shape incl. scripted `wb.box`/`wb.mesh` (cuboid / ball / convex hull / trimesh), world disposal (old code leaked a Rapier world per play session).
7. Camera: rewritten; occlusion by raycasting the physics world (so terrain + scripted shapes occlude too), no shared cache, shake not fed back.
8. Multiplayer: characters are client-authoritative (as before), server relays + validates. Dynamic parts + scripted world ops are owned by the room's first player ("sim owner"), broadcast 10 Hz, interpolated by others; ownership migrates on leave.
9. Scripting: ONE system — WeLua (Lua interpreter, runs in a Web Worker). Both `wb.*` and `welu.*` names map to one runtime. The retired WeildCode rules engine (no UI existed) is NOT ported; its data is preserved in saved files for round-trip.
10. Errors: typed `AppError` → HTTP mapping server-side; client has ErrorBoundary + global handlers + instant toast/popups; nothing swallowed silently.
11. Staging: `WB_ENV=staging|production`; CI deploys pushes to staging, production promotion is a manual workflow after smoke tests pass.
12. Backups: laptop-side JSON dump (all tables, gzip, sha256) on schedule + on demand; restore script included.
13. Permissions: single `permissions.ts` (`can(actor, action, resource)`), ownership checks centralized.

## Milestones
- [x] M1 server DONE 2026-12-31: 35 unit + 25 e2e (real PG) + 10 bridge e2e (real laptop worker) + 34 updater tests all green. Docs README/DEPLOY, CI workflows, render.yaml, smoke/local/restore/db-console scripts written.
- [x] M2 browser platform DONE 2026-12-31: auth, lobby, social (instant), notifications, settings, avatar, admin, popups/toasts; typecheck + static build + 5-step Playwright e2e with screenshots.
- [x] M3 engine DONE 2026-12-31 (265 unit tests): `engine/world` (types, normalize, codec, .wbworld, materials, edit commands), `engine/physics/PhysicsWorld.ts` (Rapier KCC, autostep, custom ground-stick, trimesh terrain, joints, water, NaN guard, lazy query refresh), `engine/camera` (third-person with live occlusion, editor orbit), `engine/session/GameSession.ts` (lifecycle, sim-owner part streaming, authority hand-over, reconnect re-join), `engine/scripting` (Lua interpreter, ScriptHost, `colliders.ts` = scripted nodes become solid), `engine/terrain`, `data/` (pre-added arenas).
- [x] M4 studio DONE 2026-12-31: `features/studio/` (studioStore = undo history + all edits, Viewport with orbit camera / placing / gizmo / terrain brushing, Ribbon File-Home-Model-Terrain-Settings, Explorer, Properties, CodeEditor with "Check" on the real interpreter, Output, dialogs for publish/drafts/load/world/shortcuts), drafts in IndexedDB, autosave + leave guard, `?edit=<id>`; 8-step Playwright e2e (`scripts/e2e-studio.mjs`) with screenshots.
- [x] M5 game runtime DONE 2026-12-31: `features/game/` (GamePlayer load+join+dispose, GameCanvas frame loop, HUD/chat/menu, touch controls, ScriptedScene = WeLua scripts with solid colliders on every client); pre-added games from `data/`; studio "▶ Play" test mode; 8-step Playwright e2e (`scripts/e2e-game.mjs`) incl. two players in one room.
- [x] M6 final check, docs (browser README, CI workflow, `scripts/ci.sh`, `scripts/e2e.sh`), zips in download/.

## Bugs found by the rewrite's own tests (fixed, with regressions)
- Session ticket was stored JSON-quoted but read raw → every reload logged the user out (storage.ts).
- `GET /api/users` without a username returned 400 on client boot → logout on reload; the server now returns the session's own profile (server e2e step added).
- Pre-added games were fetched from the server (404) instead of opening locally (gamesStore.open).
- Face textures have transparent backgrounds and painted the head black; now composited over the skin colour.

## Engine facts worth knowing (learned the hard way)
- Rapier 0.21 `heightfield` collider traps (`RuntimeError: unreachable`) in this build; terrain is a trimesh instead (also two-sided). `castShape` hits expose `time_of_impact` at runtime although the typings say `timeOfImpact`.
- Rapier only rebuilds query structures inside `step()`: `PhysicsWorld.ensureQueries()` runs a 1e-9 s step before a raycast when bodies were added/moved (a 0 s step does NOT see moved bodies).
- Rapier's `enableSnapToGround` ignores the controller skin and sinks a standing character; `moveCharacter` uses its own ground-stick probe. Characters spawn one skin above the ground.
- `tests/unit/*.test.ts` run under tsx as CommonJS: no top-level await; initialise Rapier in a `before` hook.
- Scripted (WeLua) nodes are static colliders by default (solid), moved by `p`/`r`/`s` ops; dynamic scripted bodies are future work.

## Final verification (2026-12-31, all green)
- Server: typecheck; 35 unit; 26 e2e (real Postgres); 10 bridge e2e (real laptop worker); 34 updater tests; build.
- Browser: typecheck; 266 unit; static production build; Playwright: platform 5/5, studio 8/8, game 8/8, creator loop (publish → lobby → play → reopen) 6/6 — zero page errors. Screenshots in `weildbuild-browser/test-results/`.
- Known limits of this alpha (by design, documented): scripted shapes are solid but static (no dynamic scripted bodies); the retired WeildCode rules are preserved in files, not executed; day/night and weather settings are stored but not yet rendered; dynamic scripted/mirrored parts are solid moving ground on non-owner clients.

## Verification commands
(server) `npm run typecheck && npm test && npm run test:e2e && npm run test:bridge`
(browser) `npm run typecheck && npm test && npm run build`, then with both dev servers running: `bash scripts/e2e.sh`
