@echo off
chcp 65001 >nul
cd /d "%~dp0"
title WeildBuild bridge updater
REM  WeildBuild Bridge - UPDATE NOW
REM  The bridge also checks GitHub by itself (at start-up and every few
REM  hours) and restarts itself when there is an update. Run this only
REM  when you want that to happen right now:
REM    - new files are downloaded and verified (sha256), the old ones are
REM      backed up, nothing else is touched
REM    - when something changed the bridge is restarted with the new
REM      files in a NEW window (close this old one)
REM    - when nothing changed, nothing happens
REM  If the new bridge will not start after an update: rollback-bridge.bat
echo Checking GitHub for a newer bridge...
node bridge-updater.mjs --once
if errorlevel 2 goto nothing
if errorlevel 1 goto nothing
echo.
echo Restarting the bridge with the new files...
echo stop> stop-now.flag
set /a WAITED=0
:wait
ping -n 2 127.0.0.1 >nul
set /a WAITED+=1
if not exist "bridge.lock" goto start
if %WAITED% lss 12 goto wait
echo (the old bridge did not stop within 12 s - the new one takes over from it)
:start
del stop-now.flag >nul 2>&1
start "WeildBuild Bridge" cmd /c start.bat
echo Done. A new window titled "WeildBuild Bridge" runs the new bridge.
echo If this is the bridge's own window, you can close it now.
pause
exit /b 0
:nothing
echo.
echo Nothing was applied (up to date, or the download failed - see above). The bridge keeps running untouched.
pause
exit /b 1
