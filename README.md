# WeildBuild Server — 1.0.0 Alpha

The platform backend for **WeildBuild**, a 3D game creation platform. ONE process serves the
HTTP API, the realtime socket (presence, social pushes, game rooms) and the Laptop Bridge
endpoints. The database and the files live on your own computer behind the bridge.

```
weildbuild-server/
  src/
    main.ts                 composition root (builds everything, starts listening)
    core/                   config, logger, typed errors, event bus, http helpers, rate limits, locks, auth
    db/                     schema.sql (same tables as before), migrations, cache, repositories (one per table)
    bridge/                 the Render side of the Laptop Bridge: queue, transport, routes, storage
    features/               ONE FILE PER FEATURE: auth, users, friends, games, items, notifications,
                            bootstrap, storage, instances, admin, reports, votes
      gamehost/rooms.ts     game rooms (in memory only, never in the database)
      realtime/socket.ts    Socket.IO: presence, pushes, rooms
    services.ts             the service container handed to every feature
  bridge/laptop/            the COMPUTER side of the bridge (plain JavaScript, no build step)
  laptop-bridge.mjs         supervisor that keeps the bridge worker alive (start.bat runs this)
  bridge-updater.mjs        keeps the computer's files in sync with this repository
  tests/unit, tests/e2e     unit tests, end-to-end on a real Postgres, bridge end-to-end with the real worker
  scripts/                 ci.sh, smoke.mjs, local.mjs, restore-backup.mjs, build-bridge-manifest.mjs
  db.bat / db-console.mjs   SQL console on the computer
  render.yaml               Render blueprint (one service, deployed twice: staging + production)
```

## Run it locally

```bash
npm install
npm run local          # embedded Postgres + the server on http://localhost:8000 (direct mode)
node scripts/smoke.mjs # 7 checks against the running server
```

## Test it

```bash
npm run typecheck      # strict TypeScript over the whole server
npm test               # unit tests (node:test)
npm run test:e2e       # boots a real Postgres + the server; drives HTTP and Socket.IO end to end
npm run test:bridge    # the server in bridge mode + the REAL laptop worker with its own Postgres
npm run ci             # all of the above + the build (what GitHub Actions runs)
```

## Deploy

Read **[DEPLOY.md](./DEPLOY.md)**. Short version: push to `main` deploys the **staging**
service; promote to **production** by hand from GitHub Actions once the smoke test passes.

## Design rules (what makes this version different)

1. **Rooms never touch the database.** Joining or leaving a game cannot hide games or block reads.
2. **Every social change is pushed by the server** to every open socket of both users — unfriend, decline, cancel and block are instant for the other person.
3. **Writes are acknowledged only after the computer confirmed them.** No replay journal; a failed write returns a clear error and changes nothing.
4. **Errors are typed** (`code` + HTTP status) and nothing is swallowed silently; the client shows them at once.
5. **One feature = one file**, features never import each other to cause side effects (they publish events), and every module is covered by tests.
6. **The database schema is the previous one.** Existing accounts and worlds keep working; `pg` replaces Prisma, so there is no client to generate and nothing to go stale.

## Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `AUTH_SECRET` | yes | signs session tickets (32+ characters). Same on staging/prod pairs is fine; different is safer. |
| `USE_BRIDGE` | on Render | `1` = the database is on a computer behind the Laptop Bridge |
| `INTERNAL_TOKEN` | with bridge | shared secret between this server and the computer |
| `WB_ENV` | recommended | `staging` or `production` (shown in `/health` and `/version`) |
| `DATABASE_URL` | without bridge | direct Postgres connection (local development) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | once | creates the first top admin if missing (never overwrites) |
| `ALLOWED_ORIGINS` | no | extra allowed origins (localhost, *.vercel.app and *.onrender.com are always allowed) |
| `BRIDGE_POLL_HOLD_MS`, `BRIDGE_CONNECTED_WINDOW_MS` | no | bridge timing (defaults 25 s / 60 s) |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error` |

## API (all JSON; errors are `{ error, code }`)

- `POST /api/auth` `{ action: register | login | guest | logout | changePassword, ... }` · `GET /api/auth`
- `GET /api/bootstrap` — version gate + user + games + items + inbox in one call
- `GET/PUT /api/users` · `GET/POST /api/friends` · `GET/POST/PUT/DELETE /api/games`
- `GET /api/items`, `POST /api/items` · `GET/POST /api/notifications` · `GET/POST /api/votes`
- `POST /api/instances/join`, `GET /api/instances` · `GET /api/storage/download` · `POST /api/reports`
- `/api/admin/*` (admin): users, reports, status, moderate, delete-user, announce, backup, settings
- `GET /health`, `GET /version` · `/__bridge/poll|result|status|view/reset` (computer only)
- Socket.IO events: `ready`, `presence`, `social:update`, `game:invite`, `notification:new`, `announcement:new`,
  `moderation:warning|banned`, `auth:revoked`, `room:join|joined|leave|left|playerJoined|playerLeft|playerState|parts|op|chat|authority|closed|error`
