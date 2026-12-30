@echo off
REM  WeildBuild bridge - UPDATE NOW
REM  The bridge checks GitHub by itself (at start-up and every few
REM  hours) and restarts itself when there is an update. Run this
REM  only if you want that to happen right now.
cd /d "%~dp0"
title WeildBuild bridge updater
node bridge-updater.mjs --once
echo.
pause
