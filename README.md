# WeildBuild Server

> **Version 1.2.5: Bridge 2.0 - a dumb, sturdy data dump.**
>
> The laptop bridge (`laptop-bridge.mjs`) was rewritten from scratch after a
> week of "it broke, I rebooted, it said another process is running":
>
> 1. **A new bridge always wins.** `start.bat` while an older bridge runs
>    (hung, zombie, hidden, from any folder): the new one asks it to stop,
>    ends it if it does not, and takes over. It never quits with "another
>    process is running". Only a process that really is a bridge
>    (`node .../laptop-bridge.mjs`, checked by its arguments, never by a
>    text match) is ever ended.
> 2. **It does not care what is in a job.** Any bucket, any key, any size,
>    any bytes: stored. Wrong checksums, odd characters, junk arguments -
>    logged in plain words, stored anyway. Only the job protocol can fail a
>    job, and the server is told the reason every time.
> 3. **A minor error never stops it.** Every problem is shouted (console,
>    `bridge-log.txt`, the status page at http://localhost:7878) and the
>    loop keeps going. It never exits on a recoverable error: Postgres is
>    restarted by a watchdog when it dies, the schema sync retries, `.env`
>    edits are picked up live. Shutdown always finishes within 10 s, even
>    when Postgres ignores a clean stop (the old bridge could hang there
>    forever, holding its port - that was the zombie).
> 4. **Nothing runs at logon.** `install.bat` removes the old hidden
>    auto-start task; the bridge runs when you start it.
>
> On the server side every job now has a deadline by type (a plain query is
> answered with a clear 504 after 20 s instead of holding the page for a
> minute) and "the laptop's database is restarting" is a clear 503. The
> browser app gives every request a deadline and the Publish dialog shows
> the real reason when something fails. Proofs: `scripts/bridge-chaos-test.mjs`
> (140 checks: hostile jobs, garbage from the server, takeover, dead and
> frozen Postgres, stop flag) runs in CI on Linux AND on a Windows runner.
>
> ### Earlier: Version 1.2.3 - fast logins, compressed worlds, self-updating bridge.
>
> The database lives on your laptop and Render relays every query to
> it. That relay used to make each database call a round trip
> (100-500 ms each on a home connection) and the login flow needed
> ten of them in a row. This version changes three things:
>
> 1. **Fast store on Render** (`src/bridge/fast-store.ts`). The hot
>    tables (users, sessions, rate limits, games + worlds,
>    notifications, items, settings) are kept in Render's memory. A
>    write is applied in memory and fsync'ed to Render's local disk,
>    the user gets the answer at once, and the write is then copied
>    to the laptop inside ONE Postgres transaction, read back and
>    compared field by field before the journal entry is dropped.
>    Reads never wait for the laptop; a query the fast store cannot
>    answer exactly first waits for the journal to drain, then runs
>    on the laptop, so the laptop never answers from stale data.
>    Measured: **login 10 to 0 laptop round trips, register 8 to 0,
>    page load 8 to 0** (the only remaining laptop jobs are the
>    background flushes). Set `WB_FASTSTORE=0` to switch it off.
> 2. **Compression.** Game worlds are stored as `WBGZ1` + sha256 +
>    gzip instead of plain JSON (a 2.26 MB world becomes 63 KB,
>    **35x smaller**, checksum verified on every read). API responses
>    and the transport between Render and the laptop are gzipped (the
>    same world downloads as 91 KB). Old plain-JSON and old encrypted
>    worlds keep working and are converted one game at a time at boot,
>    each copy verified before the previous one is removed.
>    `UNPACK-WORLDS` in `db.bat` converts them back if you ever need to
>    run an older server version.
> 3. **Bridge auto-update** (`bridge-updater.mjs`). The laptop bridge
>    checks this repository at start-up and every 6 hours, adds
>    missing files, replaces changed ones and removes files it
>    installed that are gone from the repo (keeping a backup). Every
>    download is checked against the sha256 in
>    `bridge-manifest.json` BEFORE anything is touched, and
>    `.env`, the database, uploaded files, logs and `node_modules`
>    are never modified.
>
> The laptop bridge also starts faster (no 5-60 s `prisma db push`
> when the schema has not changed), stops cleanly (`stop.bat`), and
> recovers from an unclean stop without a restart loop.
>
> ### Running the bridge on the laptop (2.0)
>
> | Action | How |
> |---|---|
> | Start | `start.bat` (a window with the live log). Starting it again while one runs = the new one takes over from the old one. |
> | Look | http://localhost:7878 - state of the poll loop and the database, whether the server sees this laptop, and the last 30 problems it shouted. |
> | Stop | `stop.bat` - clean stop, ends only the process named in `bridge.lock`, always done within ~12 s. |
> | Update now | `update-bridge.bat` - verified download, backup, restart in a new window. |
> | Undo an update | `rollback-bridge.bat` - puts the previous files back and starts again. |
> | Logon | Nothing. It runs only when you start it. |

The platform backend for **WeildBuild**, a 3D game creation platform (think Roblox Studio): a REST API, a realtime server and game hosts, deployed on Render's free tier, with the database and file storage on your own laptop behind a pull bridge.

```
weildbuild-server/
  src/
    main/              MAIN SERVER (REST API, the brain); the only service
                       that talks to the database
    realtime/          REALTIME SERVER (Socket.IO): presence, friend pushes
    gamehost/          GAME HOST: runs the mini servers (rooms)
    db/                Prisma data layer
    bridge/            render-bridge.ts  the Render end of the relay
                       fast-store.ts    the journaled in-memory copy
                       transport.ts     shared JSON transport
    shared/            config, JWT, constants, world-store.ts (WBGZ1)
    b2/                storage shim (files go to the laptop)
    engine/            game engine bundle used by the game host
  prisma/              schema.prisma (the laptop runs `prisma db push`)
  laptop-bridge.mjs    the laptop worker (Postgres + files + poll loop)
  bridge-updater.mjs  keeps the laptop in sync with this repo
  bridge-manifest.json  file list + sha256 for the updater
                       (rebuild: npm run build:bridge-manifest)
  install.bat / start.bat / stop.bat / db.bat / update-bridge.bat / rollback-bridge.bat
  scripts/             local stack, stack control, manifest builder, tests
  tests/               password compat, world format, netcode tests
  smoke-test.mjs       34 end-to-end checks against a running stack
  render.yaml          Render blueprint (see the header comment!)
  DEPLOY.md            click-by-click deployment guide
```

## The three services

| Service | Port | Purpose |
|---|---|---|
| **Main Server** | 8000 | Accounts (scrypt + JWT tickets), profiles, friends, games CRUD, items, notifications, version gate, storage proxy, instance placement. Talks to the database through the bridge proxy (`prisma.*` calls go to the laptop). |
| **Realtime** | 3003 | Socket.IO: presence, friend request/accept push, invite push, lobby relay |
| **Game Host** | 3004 | Runs N mini-server instances per host (one room of <= 10 players each, disposed 20 s after the last player leaves). |

> **Keep-alive:** the laptop's long-poll keeps Render awake while the laptop is on. A free UptimeRobot monitor on `/health` covers the realtime and game host services (DEPLOY.md section 4).

### How the database path works

```
client --HTTPS--> Render main --> prisma proxy
                     |
                     | fast store can answer?  yes: memory (0 round trips)
                     |                         no:  wait for the journal, then ask the laptop
                     v
                  journal on Render's disk (fsync) --> flush: db.tx (one transaction)
                                                        --> read-back + field/sha256 verify
                                                            --> journal entry removed
                     ^
                     |
     laptop polls /__bridge/poll (outbound HTTPS, gzipped) and runs the jobs
                     |
                     v
       embedded Postgres (pgdata/) + files (wb-storage/) on the laptop
```

Safety rules: writes are only acknowledged while the laptop is connected (offline = the same error as before, nothing is "saved" only on Render); if Render's disk is full or read-only the fast store switches itself off and every call takes the old direct path; a query that could see stale rows waits for the journal first. `/health` and `/__bridge/status` report `fastStore.pending` (writes acknowledged but not yet verified on the laptop, normally 0 within a second).

## Local development

```bash
npm install
npm run local        # builds, starts main + the laptop bridge (embedded
                     # Postgres in .local-test/) + realtime + game host
node smoke-test.mjs  # 34 end-to-end checks (in another terminal)
```

Other checks that need no running stack:

```bash
npm run test:compat        # password hashing compatibility
npm run test:world-store   # compressed world format (pack, unpack, damage)
npm run test:updater       # bridge auto-update logic against a fake repo
npm run build:bridge-manifest   # after changing files that live on the laptop
node scripts/bridge-chaos-test.mjs     # the bridge against hostile jobs,
                                      # garbage answers, takeover, dead /
                                      # frozen Postgres, stop flag (needs
                                      # node_modules + a built client)
node scripts/test-bridge-upgrade.mjs   # stale Prisma client after an update
npm run check:bridge-manifest           # is bridge-manifest.json current?
```

`bridge-manifest.json` is rebuilt with `npm run build:bridge-manifest` after
`git add` (it lists tracked files only). Its hashes ignore line endings for
text files (binary files stay byte-exact), so git's LF storage on Windows,
a CRLF working copy and what GitHub serves all match.

Everything GitHub runs on every push, in one go (the unit suites, then the
smoke test and the bridge test, each on its own fresh stack):

```bash
npm run ci
```

With the stack running: `node scripts/bridge-e2e-test.mjs` measures the laptop round trips per request and checks the journal, compression, migration and restart recovery against the real database.

## Deploying

Read **[DEPLOY.md](./DEPLOY.md)**. Short version: every service is one Render web service from this repo; the laptop runs `install.bat` once, and the bridge runs whenever you double-click `start.bat` (nothing at logon).

Optional environment variables (all have safe defaults):

| Variable | Default | Meaning |
|---|---|---|
| `WB_FASTSTORE` | `1` | `0` disables the fast store (every call goes straight to the laptop) |
| `WB_FASTSTORE_DIR` | `<temp>/wb-faststore` | where the journal lives on Render (ephemeral disk) |
| `WB_FASTSTORE_VIEW_MB` | `96` | memory budget for the cached rows |
| `WB_SKIP_WORLD_MIGRATION` | unset | `1` postpones converting old plain worlds to compressed storage |
| `BRIDGE_UPDATE_CHECK` | `1` | laptop: `0` disables the auto-updater |
| `BRIDGE_UPDATE_REPO` / `BRIDGE_UPDATE_REF` | this repo / `main` | where the updater looks |
| `BRIDGE_UPDATE_INTERVAL_HOURS` | `6` | `0` = only at start-up |
| `BRIDGE_UPDATE_APPLY` | `1` | `0` = report available updates without installing them |
| `BRIDGE_DB_TIMEOUT_MS` | `20000` | server: how long a plain database job may take before the request gets a clear 504 |
| `BRIDGE_RAW_TIMEOUT_MS` | `30000` | server: same for raw SQL jobs |
| `BRIDGE_TX_TIMEOUT_MS` | `120000` | server: same for flush transactions (`db.tx`, they can carry whole worlds) |
| `BRIDGE_JOB_TIMEOUT_MS` | `60000` | server: same for storage jobs |

## API surface (v1)

All routes are mounted under `/api/*`. Tickets go in the `X-Session-Token` header. JSON responses are gzipped for clients that accept it; request bodies may be sent with `Content-Encoding: gzip`.

- `POST /api/auth`, `action: register | login | guest | changePassword | logout`
- `GET /api/bootstrap`, version gate + user + games + items + notifications in one call
- `GET/PUT /api/users`, search, profiles, self-update
- `GET/POST /api/friends`, requests, accept/decline, block
- `GET/POST/PUT/DELETE /api/games`, publish, update, list (the world is `studioState`)
- `GET/POST /api/items`, catalog + race-safe purchase
- `GET/POST /api/notifications`
- `POST /api/reports`
- `GET /api/storage/download`, asset proxy
- `GET /api/instances` + `POST /api/instances/join`, live servers + placement
- `GET /version`, `GET /health`
- `/__bridge/poll|result|status|view/reset`, the laptop relay (token protected except `status`)
