@echo off
chcp 65001 >nul
REM  WeildBuild Bridge - START (visible window with the live log)
REM  Runs the bridge worker: the local database (embedded Postgres), the
REM  file-storage folder and the status page at http://localhost:7878.
REM
REM  A NEW BRIDGE ALWAYS WINS: if an older bridge is still running
REM  (hung, zombie, hidden, from any folder) this one asks it to stop,
REM  waits a moment, ends it and takes over. It never says "another
REM  process is running" and quits.
REM
REM  Nothing starts at logon. This window (or update-bridge.bat) is the
REM  only way the bridge runs. Close it OR press Ctrl+C to stop - it
REM  always exits within 10 seconds, even if Postgres is stuck.
cd /d "%~dp0"
title WeildBuild Bridge
echo Starting WeildBuild bridge (database + file storage + status page)...
echo.
echo   Open http://localhost:7878 in a browser for the status page.
echo   Close this window OR press Ctrl+C to stop. stop.bat stops it too.
echo   If it says "!! ..." in red, that is a PROBLEM BEING SHOUTED - the
echo   bridge keeps working; the status page lists every problem.
echo.
node laptop-bridge.mjs
echo.
echo Bridge exited. Press any key to close.
pause >nul
