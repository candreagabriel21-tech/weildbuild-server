# WeildBuild Server, Deployment Guide

This guide takes you from zero to a live platform: **Main Server + Realtime
+ two Game Hosts** on Render's free tier, with the **database and file
storage on your own laptop** (embedded Postgres behind the laptop bridge).
The client is the `weildbuild-browser` repository, hosted on Vercel.

There is no cloud database and no cloud storage: the laptop holds everything.

---

## 0. The big picture

```
 browser (Vercel)
        |
        | HTTPS
        v
 MAIN SERVER (Render)  <---  laptop bridge polls /__bridge/poll and runs every
        |      |                     database job                            |
        |      | placement                                                   v
        |      v                              embedded Postgres + files on the
        |    GAME HOSTS                       laptop (pgdata/, wb-storage/)
        | pushes moderation warnings and announcement letters
        v
    REALTIME
 (friend pushes, invites, letters)
```

| Service | What it does | Suggested account |
|---|---|---|
| `weildbuild-main` | The brain: accounts, friends, games, item shop, notifications, version gate, instance placement. The only service that touches the database (through the bridge) | 1 (you) |
| `weildbuild-realtime` | Presence, friend request/accept pushes, invites, announcement letters, lobby relay | 2 |
| `weildbuild-gamehost-1` | "Server 1", the mini-server instances | 3 |
| `weildbuild-gamehost-2` | "Server 2", overflow instances | 4 |

**Why 4 accounts?** Render's free tier gives each account ~750 instance-hours
per month. One service kept awake 24/7 burns ~730 h, so **one always-awake
service per account** fits exactly; four services on one account get
suspended around day 8. Fewer accounts is fine: prioritise Main, then
Realtime, then the game hosts (a sleeping host cold-starts in 30-60 s on the
first join).

The laptop must be on for anything that reads or writes data. When it is
off, logins, saves and friend actions fail with a clear error instead of
pretending to succeed.

---

## 1. Generate the two secrets

```bash
# AUTH_SECRET: signs login tickets. MUST be identical on EVERY service.
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# INTERNAL_TOKEN: service-to-service. Same on main + realtime + both game hosts.
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Never commit these. Paste them straight into the Render dashboards.

---

## 2. Deploy on Render

Every account creates ONE web service from this GitHub repository:

1. Log in to the Render account, **New +**, **Web Service**.
2. Connect the `weildbuild-server` repository.
3. **Runtime** Node, **Branch** `main`, **Region** Frankfurt,
   **Build Command** `npm install && npm run build`, **Instance Type** Free.
4. Add every environment variable from the table below, then **Create Web Service**.

`render.yaml` at the repository root is the same setup as a blueprint.

### Account 1, `weildbuild-main`

| Field | Value |
|---|---|
| Start Command | `npm run start:main` |
| Health check path | `/health` |

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `USE_BRIDGE` | `1` (the database is the laptop's) |
| `AUTH_SECRET` | *(from step 1)* |
| `INTERNAL_TOKEN` | *(from step 1)* |
| `REALTIME_SERVER_URL` | the realtime service's public URL (instant announcement and moderation pushes; without it those arrive on the next poll) |
| `ALLOWED_ORIGINS` | `https://weildbuild.vercel.app` (every `localhost`/`127.0.0.1` port and every `*.vercel.app` is always allowed too) |
| `CLIENT_DOWNLOAD_URL` | `https://weildbuild.vercel.app` |

Optional: `CLIENT_LATEST_VERSION` / `CLIENT_MIN_VERSION` (empty = the
package.json version and no minimum), `B2_ASSETS_BUCKET`, `B2_REPORTS_BUCKET`,
`B2_BACKUPS_BUCKET` (folder names on the laptop; keep the defaults), and the
`WB_FASTSTORE*` variables listed in README.md.

### Account 2, `weildbuild-realtime`

| Field | Value |
|---|---|
| Start Command | `npm run start:realtime` |
| Health check path | `/health` |

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `AUTH_SECRET` | *(same as main)* |
| `INTERNAL_TOKEN` | *(same as main)* - **required** |
| `MAIN_SERVER_URL` | the public URL of `weildbuild-main` |
| `ALLOWED_ORIGINS` | `https://weildbuild.vercel.app` |

**Without `INTERNAL_TOKEN` and `MAIN_SERVER_URL` the realtime server drops
every friend push, invite and letter** (the gate fails closed). Its log says
so at start-up, and `/health` shows `"mainGate": {"status": "ok"}` only when
both are right. Check it right after deploying:

```
curl https://<your-realtime>.onrender.com/health
```

### Account 3, `weildbuild-gamehost-1` ("Server 1")

| Field | Value |
|---|---|
| Start Command | `npm run start:gamehost` |
| Health check path | `/health` |

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `AUTH_SECRET` | *(same as main)* |
| `INTERNAL_TOKEN` | *(same as main)* |
| `MAIN_SERVER_URL` | the public URL of `weildbuild-main`, exactly the one clients use |
| `ALLOWED_ORIGINS` | `https://weildbuild.vercel.app` |
| `HOST_ID` | `server-1` |
| `HOST_LABEL` | `Server 1` |
| `HOST_PRIORITY` | `1` |
| `MAX_INSTANCES_PER_HOST` | `6` |
| `MAX_PLAYERS_PER_INSTANCE` | `10` |

### Account 4, `weildbuild-gamehost-2` ("Server 2", overflow)

Identical to Account 3 except `HOST_ID=server-2`, `HOST_LABEL=Server 2`,
`HOST_PRIORITY=2`.

**`MAIN_SERVER_URL`, the thing that breaks game servers.** The game hosts
register with Main through this URL. If it is wrong (an old deployment, a
service that 404s, localhost) the hosts retry every 15 seconds and never
appear, and every join fails with "No game hosts are registered with this
server". Verify in five seconds:

```
curl https://<your-gamehost>.onrender.com/health     -> "registered": true
curl https://<your-main>.onrender.com/health         -> "hosts": { "online": 1+, "registered": 1+ }
```

---

## 3. The laptop (once)

The bridge files ship with this repository (`laptop-bridge.mjs`,
`install.bat`, `start.bat`, `stop.bat`, `db.bat`, `update-bridge.bat`,
`rollback-bridge.bat`).

1. Put the repository on the laptop (clone it, or unzip a release into a
   folder) and open that folder.
2. Double-click `install.bat`. It installs Node.js if missing, runs
   `npm install` (that also fetches the embedded Postgres binaries), writes
   `.env` (it asks for the `INTERNAL_TOKEN`), **removes the old logon
   auto-start task** (nothing starts at logon any more) and starts the
   bridge in a visible window.
3. Open **http://localhost:7878**. Every dot should be green. The page also
   lists every problem the bridge has shouted (red `!!` lines; the bridge
   keeps working through them).
4. `start.bat` starts the bridge in a window with the live log - the ONLY
   way it runs. Starting it while an older bridge is still running (hung,
   hidden, from any folder) is fine: the new one stops the old one and
   takes over, it never says "another process is running". `stop.bat`
   stops it cleanly; `db.bat` opens a SQL console (`RESET` wipes the test
   database, `UNPACK-WORLDS` converts compressed worlds back to plain
   JSON); `update-bridge.bat` applies a repository update right now and
   restarts; `rollback-bridge.bat` puts the previous files back.
5. Keep the laptop on and logged in while you play. After a reboot, start
   the bridge again with `start.bat` (by decision nothing starts at logon).

The bridge never stops on a minor error: if Postgres dies it is restarted
by itself (about 2 s), a wrong `INTERNAL_TOKEN` or `RENDER_URL` in `.env` is
picked up after saving the file (no restart), and the shutdown that
`stop.bat` / Ctrl+C / an update starts always ends within 10 s even when
Postgres ignores a clean stop.

After the first install the bridge keeps itself up to date from this
repository: at start-up and every 6 hours it compares every file with
`bridge-manifest.json`, downloads what changed into a staging folder, checks
each sha256 before touching anything, backs up the previous set and restarts.
`BRIDGE_UPDATE_APPLY=0` in `.env` reports updates without installing them,
`BRIDGE_UPDATE_CHECK=0` switches the updater off.

**When you change files that live on the laptop, `git add` the files, run
`npm run build:bridge-manifest` and commit `bridge-manifest.json`,** or the
updater cannot see the change (the builder lists tracked files only). Line
endings do not matter: text files are hashed with CRLF folded to LF, so a
Windows checkout, a zip and what GitHub serves always agree.

---

## 4. Keep everything awake

Render's free tier puts a service to sleep after **15 minutes** without
traffic; waking takes 30-60 s. The laptop's long-poll keeps **main** awake on
its own. For the other services use a free monitor at a 5-minute interval:

- **UptimeRobot**: free plan, one HTTP(s) monitor per service on its `/health`
  URL (`weildbuild-main`, `weildbuild-realtime`, `weildbuild-gamehost-1`,
  `weildbuild-gamehost-2`).
- **cron-job.org**: same idea, one cronjob per service, every 5 minutes.

Either one also emails you when a service really goes down. Adding Game Host
3 later means one more account (Account 3's table with
`HOST_ID=server-3`, `HOST_PRIORITY=3`) and one more monitor.

---

## 5. First-run database setup, automatic

Nothing to do. The laptop bridge runs `prisma db push` when
`prisma/schema.prisma` changed since the last start (it creates or updates
every table; it is safe to re-run), and Main seeds the shop items when the
database is empty.

Admin accounts are never seeded. Set `ADMIN_USERNAME` and
`ADMIN_PASSWORD` on the Main service once; the account is created at the
next start if it does not exist yet and its password is never overwritten.

---

## 6. Operating the platform

| Task | How |
|---|---|
| Deploy server changes | `git push` to `main`; every service auto-deploys. Run `npm run build:bridge-manifest` first when laptop files changed. |
| Take a backup | `POST /api/admin/backup` (admin) writes a JSON dump to the laptop's `weildbuild-backups` folder. |
| See who is playing | `GET /api/instances`, live rooms with player counts; per-instance names in WB Admin CTRL. |
| Version gate | WB Admin CTRL, *Version gate* card. Unset = package.json version and no minimum. |
| Check the database path | `https://<main>/health`: `bridge.connected: true`, `fastStore.pending: 0`. |
| Check realtime delivery | `https://<realtime>/health`: `mainGate.status: "ok"`. |
| Check the laptop | `http://localhost:7878`, or `https://<main>/__bridge/status`. |

---

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| Friend pushes, invites or letters never arrive | `https://<realtime>/health` → `mainGate.status` is not `ok`: `unauthorized` = `INTERNAL_TOKEN` differs from main's (or is unset) on the realtime service; `unreachable` = `MAIN_SERVER_URL` wrong. Fix the variable, redeploy realtime. |
| Logins and saves fail with "bridge offline" | The laptop is off, asleep, or the bridge is stopped (`stop-now.flag` present?). `https://<main>/health` shows `bridge.connected: false`. Start the bridge (`start.bat`) and check `http://localhost:7878`. |
| "The laptop's database is restarting" / "database is not ready" | The bridge is up but Postgres is not (yet): it restarts it by itself and shouts the reason on `http://localhost:7878`. Usually a few seconds on the first start (schema sync); if it stays, read the red lines there. |
| The bridge window closed or says nothing works | Read the red `!!` lines in that window or in `bridge-log.txt`; the status page lists the last 30. Then `start.bat` again - it takes over from anything left running. |
| "another process is running" after starting | No longer possible: the new bridge takes over. If you still see it you are running an older `laptop-bridge.mjs` - `update-bridge.bat` or unzip the new release over the folder. |
| `fastStore.pending` keeps growing | The laptop answers but a write keeps failing verification (`fastStore.degraded: true` in `/health`). Read the laptop's `bridge-log.txt`; usually the laptop folder is on an older schema (`update-bridge.bat`) or its disk is full. |
| Game join says "No game hosts are registered" | `curl https://<gamehost>/health`: `registered: false` + `lastRegisterError` (wrong `MAIN_SERVER_URL` or `INTERNAL_TOKEN`). |
| Realtime connects then instantly drops | `AUTH_SECRET` on realtime differs from main's. |
| `502` / cold start on first request | Free-tier wake-up (~30-60 s); add the keep-awake monitor. |
| Build fails: `Could not resolve "react"` / `"zustand"` / `"rapier"` while bundling `engine/` | Those packages must stay in `dependencies` (Render builds with `NODE_ENV=production`, npm skips devDependencies then). |
| Free hours exhausted (service suspended) | That account hosts more than one always-awake service. Move one to another account. |
| `update-bridge.bat` says "...does not match the manifest (sha256 ...) - nothing was changed" | The manifest on GitHub does not describe the files there: changed files were committed without rebuilding the manifest (or line endings differ - cannot happen since 1.2.5). Nothing was touched on the laptop. In the repo: `git add -A`, `npm run build:bridge-manifest`, commit `bridge-manifest.json`, push, then `update-bridge.bat` again. |
| The bridge updated itself into a broken state | Double-click `rollback-bridge.bat`: it puts the previous backup set back and starts again. Backups live in `.bridge-backups/<date>/` (last 3 kept). |

---

## 8. Security notes

- `AUTH_SECRET` and `INTERNAL_TOKEN` live only in Render env vars and the
  laptop's `.env`, never in the repository, never in the client.
- Every write route needs a valid ticket; the service-to-service routes need
  the internal token; admin routes need `top_admin`.
- The client never talks to the laptop; only Main does, through the bridge.
- Game worlds are stored compressed, not encrypted (owner decision);
  encryption is only applied on File > Export in the studio.
