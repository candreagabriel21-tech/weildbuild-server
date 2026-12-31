# WeildBuild Server, Deployment Guide

From zero to a live platform: **one Render service** (deployed twice: staging and production),
with the **database and files on your own computer** (the Laptop Bridge).

---

## 0. The big picture

```
 browser (Vercel) ──HTTPS + WebSocket──▶  RENDER SERVICE  ◀── the computer polls /__bridge/poll
                                          API + realtime        and runs every database / file job
                                          + game rooms                     │
                                                              embedded Postgres + files on the computer
                                                              (pgdata/, wb-storage/)
```

| Piece | What it does |
|---|---|
| Render service `weildbuild-staging` | The same code, `WB_ENV=staging`. Pushes to `main` deploy here first. |
| Render service `weildbuild` | `WB_ENV=production`. Updated only by hand (GitHub Actions → *deploy-production*). |
| Computer (Laptop Bridge) | Holds the database. Runs one small program (`start.bat`). Each Render service talks to **its own** bridge folder, so staging and production never share data. |

The computer must be on for anything that reads or writes data. When it is off, the site answers
"the computer that stores the data is offline" and nothing is pretended to be saved.

---

## 1. Two secrets

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # AUTH_SECRET
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"   # INTERNAL_TOKEN
```

Never commit these. Paste them into the Render dashboard and the computer's `.env`.

---

## 2. Render

Create ONE web service from this repository (per environment):

1. **New + → Web Service**, connect `candreagabriel21-tech/weildbuild-server`.
2. Runtime **Node**, branch `main`, build `npm ci && npm run build`, start `npm start`, health check `/health`.
3. Environment: `NODE_ENV=production`, `USE_BRIDGE=1`, `AUTH_SECRET`, `INTERNAL_TOKEN`, `WB_ENV=staging`
   (or `production`), `ALLOWED_ORIGINS=https://weildbuild.vercel.app`, `ADMIN_USERNAME`,
   `ADMIN_PASSWORD` (creates the first top admin once).

`render.yaml` is the same setup as a blueprint. Staging may use a preview URL of the browser
(`https://<preview>.vercel.app` is always allowed by the server).

---

## 3. The computer (once per environment)

1. Put the repository on the computer (clone or unzip) in its own folder, e.g. `WeildBuild-staging`.
2. Double-click **`install.bat`**. It installs Node.js if missing, runs `npm install` (that also
   fetches the embedded Postgres), writes `.env` (asks for the `INTERNAL_TOKEN` and the Render
   `RENDER_URL`), creates a logon auto-start task and starts the bridge hidden.
3. Open **http://localhost:7878** — every dot should be green. `start.bat` shows the live log,
   `stop.bat` stops cleanly, `db.bat` opens a SQL console, `update-bridge.bat` applies an update now.
4. For a second environment, repeat in another folder with the other service's URL and token.

Backups: the bridge writes one every day at 03:00 local time (set `WB_BACKUP_HOUR` in `.env`,
empty = off) into `wb-storage/weildbuild-backups/`, keeps the newest 14 (`WB_BACKUP_KEEP`), and the
status page has a **Back up now** button. Restore with `node scripts/restore-backup.mjs <file>`.

After the first install the bridge keeps itself up to date from this repository (manifest +
sha256 verified, previous files backed up, automatic rollback). When you change files that live
on the computer run `npm run build:bridge-manifest` and commit `bridge-manifest.json`.

---

## 4. Releasing

1. Push to `main`. CI runs (typecheck, unit, e2e, bridge e2e, build). Render auto-deploys **staging**.
2. Run the smoke test against staging: `node scripts/smoke.mjs https://<staging>.onrender.com`
   (or open `/health` and check `"env":"staging"` and the bridge connected).
3. GitHub → Actions → **deploy-production** → *Run workflow* → type `PROMOTE`. The workflow
   re-checks staging, then triggers the production deploy hook (`RENDER_DEPLOY_HOOK` secret).

Render free tier sleeps after 15 minutes without traffic; the computer's long poll keeps the
service awake on its own.

---

## 5. Operating

| Task | How |
|---|---|
| Is the computer connected? | `https://<service>/health` → `bridge.connected: true`, `bridge.pending: 0` |
| Who is playing | `GET /api/instances` (rooms with player counts), admin → `/api/admin/status` |
| Back up now | Status page button, or `POST /api/admin/backup` (admin) |
| Version gate / maintenance mode | `POST /api/admin/settings` (admin) |
| Logs | Render dashboard; on the computer `bridge-log.txt` |

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| Logins fail with "computer that stores WeildBuild's data is offline" | The computer is off/asleep or the bridge stopped (`stop-now.flag` present?). `start.bat`; check `http://localhost:7878`. |
| Status page says "not reachable: INTERNAL_TOKEN rejected" | The token in the computer's `.env` differs from Render's. Fix it, `stop.bat`, `start.bat`. |
| `/health` shows `bridge.connected: false` although the bridge runs | The bridge points at another RENDER_URL (staging vs production). Check `.env`. |
| Friend changes not seen instantly | The other player's socket is disconnected (both need the page open). `/health` → `sockets`. |
| First requests after the computer comes online are slow | Normal for a few seconds: the catalog is seeded and caches warmed on connect. |
