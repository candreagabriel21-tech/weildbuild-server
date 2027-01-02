# WeildBuild 1.2.5 - Bridge 2.0 (the laptop bridge, rebuilt)

## What this fixes

The laptop bridge used to break "at every fart": it stopped on minor
errors, a hung or zombie instance made every new start say "another
process is running", and when it died the whole site sat on a loading
loop because nothing ever answered. `laptop-bridge.mjs` is rewritten
from scratch on four rules (user decision, 2027-01-02):

1. **A new bridge always wins.** `start.bat` while an older bridge is
   still running (hung, zombie, hidden, from any folder): the new one
   asks it to stop, ends it if it does not, and takes over. Only a
   process that really is a bridge (`node .../laptop-bridge.mjs`, by its
   arguments - never by a text match on the command line) is ever ended.
2. **It does not care what is in a job.** Any bucket, any key, any size,
   any bytes: stored. Wrong checksums, odd characters, junk arguments
   are logged in plain words and stored anyway. Only the job protocol
   itself can fail a job, and the server is told the reason every time.
3. **A minor error never stops it.** Every problem is shouted (console,
   `bridge-log.txt`, the status page at http://localhost:7878) and the
   loop keeps going. It never exits on a recoverable error: Postgres is
   restarted by a watchdog when it dies (~2 s), the schema sync retries,
   a wrong `RENDER_URL` / `INTERNAL_TOKEN` in `.env` is picked up after
   saving the file. Shutdown (stop.bat, Ctrl+C, an update) always ends
   within 10 s, even when Postgres ignores a clean stop - the old
   `pg.stop()` could hang forever right there, holding the port: that
   was the "another process is running" zombie.
4. **Nothing runs at logon.** `install.bat` removes the old hidden
   auto-start task (and the even older startup .vbs). The bridge runs
   when you start it.

Server side: every bridge job has a deadline by type (a plain query that
the laptop does not answer in 20 s gets a clear 504 "the database took
too long" instead of holding the page for a minute; flushes and storage
keep 60-120 s), and "the laptop's database is restarting" is a clear 503.

Also included:

- `scripts/bridge-chaos-test.mjs`: 140 checks. 41 hostile jobs
  (unknown types, junk arguments, duplicate rows, broken SQL, path
  traversal, emoji and 5000-char keys, wrong checksums, a 20 MB file, a
  world full of WeLua 2 scripts), a server that answers garbage / 500 /
  truncated gzip / wrong token and one that goes away, Postgres killed
  under the bridge, `.env` fixed while it runs, takeover of an older
  bridge and of a frozen one, a status port held by another program,
  stop-now.flag, a frozen Postgres at shutdown, stale lock and orphaned
  Postgres. Runs in `scripts/ci.sh` on Linux AND on a Windows runner.
- `scripts/bridge-bat-test.mjs`: the real `start.bat` / `stop.bat` on a
  Windows machine (start, stop leaves nothing behind, start twice =
  takeover). Windows CI job.
- `rollback-bridge.bat` + `bridge-updater.mjs --rollback`: put the
  previous files back after a bad update.
- `update-bridge.bat` restarts the bridge itself after applying an update.
- `scripts/build-bridge-manifest.mjs --check`: CI refuses a stale
  manifest (and warns about untracked files, which `git ls-files` cannot
  see).

## How to apply (about 3 minutes, plus one `npm install` on the laptop)

1. Copy everything inside this folder over the `weildbuild-server`
   repository folder on your disk (replace files when asked). The
   folder layout matches the repository.
2. Commit (suggested message: `1.2.5 - Bridge 2.0`) and push to `main`.
3. GitHub -> Actions: three things must be green: `ci` (Linux) and the
   `windows` job (the real Windows run: the chaos suite, the upgrade
   test and the real .bat files).
4. Render redeploys; `/health` then says `"version":"1.2.5"`.
5. The laptop: the bridge picks the new files up by itself within 6
   hours and restarts - OR right now: double-click `update-bridge.bat`
   (it downloads, backs up, stops the old bridge and starts the new one
   in a new window). Then, once, double-click `install.bat`: it removes
   the old logon task and prints the new rules. Nothing else to do:
   `.env`, the database and the files are untouched.
6. The browser app: copy the `weildbuild-browser-1.2.5` files over the
   browser repository too (same version number, so nobody sees an
   "update available" banner), commit and push. Vercel redeploys.

## Corrected the same day: the updater said "does not match the manifest"

The first 1.2.5 upload had a manifest that could never apply: I had
converted the seven `.bat` files to CRLF and hashed those bytes, while your
git stores text files with LF (the Windows default), so GitHub served the
`.bat` files one byte per line shorter than the manifest said - and the
updater rightly refuses an update when one hash differs. The manifest was
not stale, it was wrong.

What is in this corrected release:

- the `.bat` files are LF again (as your repository always stored them)
- the manifest ignores line endings for text files (`contentHash` in
  `bridge-updater.mjs`; binary files stay byte-exact), so neither a Windows
  checkout, a zip nor git's LF storage can break the match again; a CRLF
  copy on the laptop no longer looks "changed" forever either
- `scripts/updater-test.mjs` has the case as a regression test;
  `npm run check:bridge-manifest` tells you whether the manifest is current
- verified before delivery: every file as git will serve it (LF) matches the
  corrected manifest under the OLD updater's byte-exact rules, so this
  update applies on a laptop that still runs the 1.2.4 updater

What to do: copy the contents of this zip over the repository folder
(replaces `bridge-manifest.json`, the `.bat` files, `bridge-updater.mjs`,
`scripts/build-bridge-manifest.mjs`, `scripts/updater-test.mjs`, the docs),
commit, push. Then on the laptop `update-bridge.bat` again. Nothing on the
laptop was touched by the refused attempts.

## If the laptop is ever in the stuck state again (it cannot be after this)

- The bridge window or `bridge-log.txt` shows red `!!` lines: that is
  the bridge SHOUTING while it keeps working. http://localhost:7878
  lists the last 30 problems and what they mean.
- `start.bat` again. It takes over from whatever is left running.
- The scheduled task named `WeildBuildBridge` is gone after
  `install.bat`; nothing starts at logon, so after a reboot run
  `start.bat`.
