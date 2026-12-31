@echo off
REM WeildBuild Bridge - DATABASE CONSOLE
REM Opens a SQL prompt against the database in this folder.
REM Commands: any SQL;  RESET (empty everything, asks twice);  BACKUP;  RESTORE <file>;  STATUS;  EXIT
cd /d "%~dp0"
title WeildBuild database console
node db-console.mjs
pause
