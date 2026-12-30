@echo off
REM  WeildBuild bridge - STOP (clean)
REM  Writes stop-now.flag. The bridge looks for that file once a
REM  second, closes Postgres cleanly (no crash recovery on the
REM  next start, no "shared memory still in use") and exits.
REM  Only if it has not stopped after 20 seconds is it ended the
REM  hard way - and even then only THIS folder's node process,
REM  never every node.exe on the machine.
REM
REM  The bridge comes back at your next logon (the scheduled task
REM  the installer created). Double-click start.bat to start it now.
cd /d "%~dp0"
echo Stopping the WeildBuild bridge...
echo stop> stop-now.flag
set /a WAITED=0
:wait
timeout /t 1 /nobreak >nul
set /a WAITED+=1
powershell -NoProfile -Command "$p = Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object { $_.CommandLine -like '*laptop-bridge.mjs*' -and $_.CommandLine -like '*%CD%*' }; if ($p) { exit 1 } else { exit 0 }"
if not errorlevel 1 goto done
if %WAITED% geq 20 goto force
goto wait
:force
echo The bridge did not stop within 20 seconds. Ending only its node process...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"name='node.exe'\" | Where-Object { $_.CommandLine -like '*laptop-bridge.mjs*' -and $_.CommandLine -like '*%CD%*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
timeout /t 2 /nobreak >nul
:done
del stop-now.flag >nul 2>&1
echo Stopped. It auto-starts again at your next logon.
echo To start it now: double-click start.bat
pause
