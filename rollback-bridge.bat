@echo off
chcp 65001 >nul
cd /d "%~dp0"
title WeildBuild bridge - rollback
REM  WeildBuild Bridge - ROLL BACK the last update
REM  Only for the rare case that a fresh update leaves the bridge unable
REM  to start: this puts the previous files back (from .bridge-backups)
REM  and starts the bridge again. Your .env, database and files are
REM  never touched by updates or rollbacks.
echo Putting the previous bridge files back...
node bridge-updater.mjs --rollback
if errorlevel 1 (
  echo.
  echo Nothing to roll back: no update has ever been applied on this laptop.
  pause
  exit /b 1
)
echo.
echo Starting the bridge from the previous files...
start "WeildBuild Bridge" cmd /c start.bat
echo Done.
pause
