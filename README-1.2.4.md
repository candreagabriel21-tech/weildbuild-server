# WeildBuild 1.2.4 - the stale Prisma client fix

## What this fixes

On 2026-12-30 every announcement letter failed with
`Unknown argument gameId` on the laptop bridge. The files (and the
database schema) were new, but the Prisma client in `node_modules` had
been generated from an older schema months earlier - and the bridge's
boot only replaced a MISSING client, never an OUTDATED one. The failed
hand-offs jammed Render's write journal, every read waited behind the
journal, and the whole site hung on a loading loop.

`laptop-bridge.mjs` now compares the schema the client was generated
from with the current one at every boot (whitespace-insensitive,
because prisma reformats the copy it stores) and regenerates the
client whenever they drifted apart. A schema change can never again
reach the running bridge with an outdated client.

Also included:

- `scripts/test-bridge-upgrade.mjs` + `scripts/upgrade-probe.mjs`:
  a regression test that recreates the outage (it builds a client from
  an older schema, shows the failure, runs the bridge's own boot fix,
  and shows the write passing). It runs at the end of `scripts/ci.sh`.
- `.github/workflows/ci.yml`: a second job, `windows`, runs that test
  on a real Windows machine (the laptop's platform) on every push.

## How to apply (about 2 minutes)

1. Copy everything inside this folder over the `weildbuild-server`
   repository folder on your disk (replace files when asked). The
   folder layout matches the repository.
2. Commit (suggested message: `1.2.4 - bridge regenerates a stale
   Prisma client`) and push to `main`.
3. GitHub -> Actions: you now want TWO jobs green, `ci` (Linux) and
   `windows`.
4. The laptop bridge picks the fix up by itself within 6 hours (or at
   once with `update-bridge.bat` + `stop.bat` + `start.bat`). If you
   already ran the manual `npx prisma generate` during the outage,
   everything keeps working meanwhile.

After Render redeploys, `/health` says `"version":"1.2.4"`.

## If the laptop is ever in the stuck state again (it cannot be after this)

Bridge folder -> open Command Prompt there -> `npx prisma generate`
-> `start.bat`. Render's journal then drains by itself and the site
recovers without any re-send.
