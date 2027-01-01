# WeildBuild Bridge - laptop setup (Windows 10/11, PowerShell 5.1+)
# HOW TO RUN:  double-click  install.bat  in this same folder.
#
# What it does (4 steps, no admin anywhere):
#   1. install Node.js (via winget) if missing - the ONLY install
#   2. npm install inside the server folder (also fetches the
#      embedded Postgres binaries - they are npm packages)
#   3. write .env (RENDER_URL, INTERNAL_TOKEN, STORAGE_DIR and the
#      local Postgres settings; keeps an existing PG_PASSWORD)
#   4. REMOVE the old auto-start at logon (the hidden scheduled task
#      "WeildBuildBridge" and the even older startup-folder .vbs).
#      User decision 2027-01-02: nothing runs at logon. The bridge
#      runs when YOU start it: double-click start.bat.
#   5. start the bridge now, in a visible window (the live log)
#
# Re-run any time - it skips anything already done. Running it while
# the bridge is already running is fine: install.bat never touches the
# running bridge (it is not stopped here) and .env keeps its values.

#requires -Version 5.1
[CmdletBinding()]
param(
    [string] $RenderUrl     = "https://weildbuild-server.onrender.com",
    [string] $InternalToken = "",
    [string] $ServerRepoDir = "",
    [string] $StorageDir    = "",
    [switch]   $NoStart              # set up only, do not start the bridge at the end
)

$ErrorActionPreference = "Stop"

# Resolve this script's own folder WITHOUT trusting $PSScriptRoot alone.
$scriptDir = $PSScriptRoot
if (-not $scriptDir -and $MyInvocation.MyCommand.Definition) { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition }
if (-not $scriptDir -and $PSCommandPath) { $scriptDir = Split-Path -Parent $PSCommandPath }
if (-not $scriptDir) { $scriptDir = (Get-Location).Path }
if (-not $ServerRepoDir) { $ServerRepoDir = $scriptDir }

$logFile = Join-Path $scriptDir "install-log.txt"
try { Start-Transcript -Path $logFile -Force -ErrorAction SilentlyContinue | Out-Null } catch {}

function Step($m) { Write-Host "`n=== $m ===" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "  OK   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  !    $m" -ForegroundColor Yellow }
function Die($m)  { Write-Host "  ERR  $m" -ForegroundColor Red; throw "SETUP FAILED: $m" }

# Read KEY=VALUE lines from an existing .env into a hashtable. Strips
# inline `# comments` and surrounding quotes.
function Read-EnvFile($path) {
    $map = @{}
    if (Test-Path $path) {
        foreach ($line in Get-Content $path) {
            if ($line -match "^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$") {
                $k = $Matches[1]
                $v = $Matches[2].Trim()
                $h = $v.IndexOf(" #")
                if ($h -ge 0) { $v = $v.Substring(0, $h).Trim() }
                $v = $v.Trim('"', "'")
                $map[$k] = $v
            }
        }
    }
    return $map
}

try {
  Write-Host @"
------------------------------------------------------------
 WeildBuild Bridge - laptop setup
 Server repo: $ServerRepoDir
 Transcript:  $logFile
------------------------------------------------------------
"@ -ForegroundColor White

  # 0. sanity: the server repo must contain package.json + laptop-bridge.mjs
  if (-not (Test-Path (Join-Path $ServerRepoDir "package.json"))) {
      Die "No package.json in $ServerRepoDir. Put install.bat + install-on-laptop.ps1 + laptop-bridge.mjs INSIDE the server folder (next to package.json), or pass -ServerRepoDir."
  }
  if (-not (Test-Path (Join-Path $ServerRepoDir "laptop-bridge.mjs"))) {
      Die "laptop-bridge.mjs is missing from $ServerRepoDir. Copy it from the rebuild zip next to install-on-laptop.ps1."
  }
  Ok "server repo looks valid (package.json + laptop-bridge.mjs present)"

  if (-not $InternalToken) {
    $InternalToken = Read-Host "Paste the INTERNAL_TOKEN from Render (Render dashboard -> weildbuild-server -> Environment)"
    if (-not $InternalToken) { Die "INTERNAL_TOKEN is required - the bridge and Render must share the same secret." }
  }
  if (-not $StorageDir) { $StorageDir = Join-Path $ServerRepoDir "wb-storage" }

  $envFile = Join-Path $ServerRepoDir ".env"
  $existing = Read-EnvFile $envFile

  # 1. Node.js
  Step "1/4  Node.js"
  if (Get-Command node -ErrorAction SilentlyContinue) {
      Ok "Node $(node -v) already installed"
  } else {
      $winget = Get-Command winget -ErrorAction SilentlyContinue
      if (-not $winget) { Die "Node.js is missing and winget is unavailable. Install Node.js LTS from https://nodejs.org , then re-run install.bat." }
      Warn "Installing Node.js LTS via winget (click Yes if Windows asks)..."
      winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
      $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
      if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die "Node install finished but 'node' is not on PATH. Reboot, then re-run install.bat." }
      Ok "Node $(node -v) installed"
  }
  $nodePath = (Get-Command node).Source

  # 2. npm install
  Step "2/4  Dependencies (npm install)"
  Push-Location $ServerRepoDir
  try {
    if (Test-Path (Join-Path $ServerRepoDir "node_modules\.prisma\client\index.js")) {
        Ok "dependencies already installed (node_modules present)"
    } else {
        Write-Host "  npm install (a few minutes the first time)..."
        npm install --no-audit --no-fund 2>&1 | Out-Host
        if ($LASTEXITCODE -ne 0) { Die "npm install failed - see the output above." }
        Ok "dependencies installed (including the embedded Postgres binaries)"
    }
  } finally { Pop-Location }

  # 3. .env
  Step "3/4  Configuration (.env)"
  $pgPassword = $existing["PG_PASSWORD"]
  if (-not $pgPassword) {
    $chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789".ToCharArray()
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $buf = New-Object byte[] 24
    $rng.GetBytes($buf)
    $pgPassword = ($buf | ForEach-Object { $chars[$_ % $chars.Length] }) -join ""
    Ok "generated a fresh local Postgres password (stored in .env, you never type it)"
  } else {
    Ok "keeping the existing PG_PASSWORD from .env"
  }
  $pgDataDir = $existing["PG_DATA_DIR"]; if (-not $pgDataDir) { $pgDataDir = Join-Path $ServerRepoDir "pgdata" }
  $pgPort    = $existing["PG_PORT"];     if (-not $pgPort)    { $pgPort    = "5433" }   # 5433 dodges any old half-removed Postgres on 5432

  @"
RENDER_URL=$RenderUrl
INTERNAL_TOKEN=$InternalToken
STORAGE_DIR=$StorageDir
USE_EMBEDDED_PG=1
PG_PORT=$pgPort
PG_DATA_DIR=$pgDataDir
PG_PASSWORD=$pgPassword
DATABASE_URL=postgresql://postgres:$pgPassword@127.0.0.1:$pgPort/weildbuild
"@ | Set-Content -Path $envFile -Encoding UTF8
  Ok "wrote $envFile"

  New-Item -ItemType Directory -Path $StorageDir -Force | Out-Null
  Ok "file storage folder: $StorageDir  (uploads/backups/reports live here)"
  if (-not (Test-Path (Join-Path $pgDataDir "PG_VERSION"))) {
    Ok "local database will be created on first start: $pgDataDir"
  } else {
    Ok "existing local database found: $pgDataDir (left untouched)"
  }

  # 4. NO auto-start at logon any more. Remove what earlier installers
  #    left behind: the user-scope scheduled task and the even older
  #    startup-folder .vbs. Both are only ever removed here, never created.
  Step "4/4  Auto-start at logon (removed)"
  $taskName = "WeildBuildBridge"
  $task = $null
  if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) { $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue }
  if ($task) {
    try {
      # a bridge that the old task started is hidden; stop it so it does not
      # linger as a zombie (start.bat would take it over anyway, this is cleaner)
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
      Ok "removed the scheduled task `"$taskName`" (it started a hidden bridge at every logon)"
    } catch { Warn "could not remove the scheduled task `"$taskName`": $_" }
  } else {
    Ok "no scheduled task `"$taskName`" on this laptop"
  }
  $startup = [Environment]::GetFolderPath("Startup")
  if ($startup) {
    foreach ($old in @("start-weildbuild-bridge.vbs", "run-bridge-forever.bat")) {
      $p = Join-Path $startup $old
      if (Test-Path $p) { Remove-Item $p -Force; Ok "removed the old startup file $old" }
    }
  } else { Ok "no Startup folder on this system (nothing to clean up)" }
  Write-Host "  The bridge runs only when you start it (double-click start.bat). Nothing at logon." -ForegroundColor Gray

  # 5. start it now (visible window with the live log), unless asked not to
  if ($NoStart) {
    Warn "not starting the bridge (-NoStart); double-click start.bat to run it"
  } else {
    $running = Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -like '*laptop-bridge.mjs*' }
    if ($running) {
      Ok "a bridge is already running (pid $($running.ProcessId -join ', ')) - left as it is"
      Ok "open http://localhost:7878 for its status page; start.bat restarts it (the new one takes over)"
    } else {
      $startBat = Join-Path $ServerRepoDir "start.bat"
      Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$startBat`"" -WorkingDirectory $ServerRepoDir -WindowStyle Normal
      Start-Sleep -Seconds 3
      Ok "bridge started in a new window titled `"WeildBuild Bridge`" (the live log)"
    }
  }

  Write-Host @"

============================================================
 DONE - this laptop is now the database + file storage.

 * Postgres runs INSIDE the bridge process (embedded binaries,
   no service, no installer). Data folder: $pgDataDir
 * Uploaded files land in: $StorageDir
 * ONE PLACE TO LOOK: open http://localhost:7878 in a browser.
   That page tells you in plain English what is going on, and it
   lists every problem the bridge has SHOUTED (the bridge keeps
   working through them; it never stops on a minor error).
     - is the laptop's poll loop alive?
     - is the local database up? (if it dies, the bridge restarts it)
     - does the server see this laptop? (connected: true/false)
   If the server says "connected:false", wait 30s and refresh -
   the laptop just hasn't polled yet. If it stays false, your
   INTERNAL_TOKEN in .env does not match Render's (fix .env - it is
   picked up without a restart).
 * Start:   double-click  start.bat     (the ONLY way it runs -
   nothing at logon; starting it again while one runs = the new one
   takes over from the old, no "another process is running")
 * Stop:    double-click  stop.bat       (clean stop; never touches
   other node processes; always ends within ~12 s)
 * DB console: double-click  db.bat   (type RESET to wipe, UNPACK-WORLDS
   to convert game worlds back to plain JSON for an older server)
 * Updates:  the bridge checks GitHub by itself (at start-up and every
   6 hours), installs new files safely and restarts. To check
   now: double-click  update-bridge.bat ; to undo:  rollback-bridge.bat
 * Re-run install.bat after any change (it is idempotent).
============================================================
"@ -ForegroundColor Green
}
catch {
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Red
    Write-Host "  SETUP FAILED - see the error below." -ForegroundColor Red
    Write-Host "============================================================" -ForegroundColor Red
    Write-Host "  $_" -ForegroundColor Red
    Write-Host ""
    Write-Host "  The full transcript is saved in: $logFile" -ForegroundColor Yellow
    Write-Host "  Copy the last ~30 lines above (or send that file)" -ForegroundColor Yellow
    Write-Host "  back and we will fix it together." -ForegroundColor Yellow
    Write-Host "============================================================" -ForegroundColor Red
}
finally {
    try { Stop-Transcript -ErrorAction SilentlyContinue | Out-Null } catch {}
}
