@echo off
chcp 65001 >nul
cd /d "%~dp0"
title WeildBuild Bridge - STOP
REM  WeildBuild bridge - STOP (always ends it, never touches strangers)
REM  1. stop-now.flag: the bridge shuts Postgres down cleanly and exits
REM     within a few seconds (it checks the flag twice a second)
REM  2. after 12 seconds: exactly the process named in bridge.lock (its
REM     pid) is ended, tree included - never "every node.exe"
REM  3. a Postgres left on our data folder is ended by its own pid file
REM  Nothing restarts it on its own: start it again with start.bat.
echo Stopping the WeildBuild bridge...
echo stop> stop-now.flag
set /a WAITED=0
:wait
ping -n 2 127.0.0.1 >nul
set /a WAITED+=1
if not exist "bridge.lock" goto done
if %WAITED% geq 12 goto force
REM still a lock file: is the pid in it a live node process?
powershell -NoProfile -Command "try { $l = Get-Content -Raw 'bridge.lock' | ConvertFrom-Json; $p = Get-Process -Id $l.pid -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { exit 1 } else { exit 0 } } catch { exit 0 }"
if not errorlevel 1 goto done
goto wait
:force
echo It did not stop within 12 seconds - ending the process named in bridge.lock...
powershell -NoProfile -Command "try { $l = Get-Content -Raw 'bridge.lock' | ConvertFrom-Json; $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $l.pid); if ($c -and $c.Name -eq 'node.exe' -and $c.CommandLine -like '*laptop-bridge.mjs*') { Stop-Process -Id $l.pid -Force } } catch {}"
ping -n 3 127.0.0.1 >nul
del bridge.lock >nul 2>&1
REM A Postgres left on our data folder (the bridge was ended the hard way).
powershell -NoProfile -Command "try { $f = 'pgdata\postmaster.pid'; if ($env:PG_DATA_DIR) { $f = Join-Path $env:PG_DATA_DIR 'postmaster.pid' }; if (Test-Path $f) { $pgpid = [int](Get-Content $f -First 1); $c = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pgpid); if ($c -and $c.Name -eq 'postgres.exe') { Stop-Process -Id $pgpid -Force } } } catch {}"
goto done
:done
del stop-now.flag >nul 2>&1
echo.
echo Stopped. Nothing runs at logon; to start it again: double-click start.bat
pause
