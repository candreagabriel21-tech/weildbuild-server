// WeildBuild Bridge - auto-update (v1.3.0)
// Keeps the bridge folder in sync with the GitHub repository:
//   - files in the repo that are missing here get added
//   - files whose content changed get replaced
//   - files this updater installed earlier that are no longer in
//     the repo get removed (a backup is kept first), plus the
//     legacy files the repo's manifest lists under "remove"
//
// How it stays safe:
//   1. A manifest in the repo (bridge-manifest.json) lists every
//      file with its sha256. Nothing is downloaded from anywhere
//      but raw.githubusercontent.com, over HTTPS.
//   2. Every changed file is downloaded into a staging folder and
//      its sha256 is verified BEFORE anything in the bridge folder
//      is touched. One bad hash = nothing is applied at all.
//      LINE ENDINGS DO NOT COUNT: text files are hashed with CRLF folded
//      to LF (binary files byte-exact). Git on Windows stores text with
//      LF while a zip may carry CRLF - the 1.2.5 update was refused on
//      2027-01-02 for exactly that difference, in seven .bat files.
//   3. Each replaced or removed file is copied to
//      .bridge-backups/<timestamp>/ first. The three most recent
//      backup sets are kept.
//   4. Files that are NOT managed by the updater are never
//      deleted. Managed = installed by this updater (listed in
//      .bridge-managed.json) or adopted on first use because its
//      hash matched the manifest.
//   5. Protected paths are never written or removed, whatever the
//      manifest says: .env, pgdata/, wb-storage/, node_modules/,
//      logs, the stop flag and the updater's own state files.
//   6. If the bridge keeps failing to start right after an
//      update, laptop-bridge.mjs restores the previous backup set.
//
// Settings (.env): BRIDGE_UPDATE_CHECK (1/0), BRIDGE_UPDATE_REPO,
// BRIDGE_UPDATE_REF, BRIDGE_UPDATE_INTERVAL_HOURS,
// BRIDGE_UPDATE_APPLY (1 = install, 0 = report only).
//
// Run by hand:   node bridge-updater.mjs --once
// (applies what it can while the bridge runs; the bridge picks the
//  new files up at its next restart, or run stop.bat + start.bat)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const MANIFEST_NAME = "bridge-manifest.json";
const MANAGED_FILE = ".bridge-managed.json";
const BACKUP_DIR = ".bridge-backups";
const STAGING_DIR = ".bridge-update-staging";
const KEEP_BACKUPS = 3;
const FETCH_TIMEOUT_MS = 30_000;

// Never written, replaced or removed by the updater.
const PROTECTED_TOP = new Set([".env", "stop-now.flag", "stop-now.flag.tmp", MANAGED_FILE, "bridge-log.txt", "bridge-log.old.txt", "install-log.txt", "pid.txt", "bridge.lock", "supervisor.lock"]);
const PROTECTED_DIRS = new Set(["pgdata", "wb-storage", "node_modules", ".git", ".local-test", "dist", BACKUP_DIR, STAGING_DIR, ".prisma-schema-hash"]);

export function safeRelPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 500) return null;
  if (p.includes("\\") || p.includes("\0") || p.includes(":") || p.startsWith("/") || p.endsWith("/")) return null;
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) return null;
  if (parts[0].startsWith(".bridge-")) return null;
  return parts.join("/");
}

export function isProtected(rel) {
  const parts = rel.split("/");
  if (PROTECTED_TOP.has(rel) || PROTECTED_TOP.has(parts[0])) return true;
  if (parts[0].startsWith(".env")) return true;
  if (PROTECTED_DIRS.has(parts[0])) return true;
  if (rel.endsWith(".log")) return true;
  return false;
}

/** The bytes a hash is computed over. Text files (no NUL byte) get CRLF folded
 *  to LF, so a hash never depends on a checkout's line endings; binary files
 *  stay byte-exact. latin1 round-trips every byte, nothing is decoded. */
export function normalizeContent(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.includes(0)) return b;
  return Buffer.from(b.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}
/** The manifest's hash of a file's content (see normalizeContent). */
export function contentHash(buf) {
  return crypto.createHash("sha256").update(normalizeContent(buf)).digest("hex");
}
/** Hash of a local file, the way the manifest sees it. */
export function sha256File(file) {
  return contentHash(fs.readFileSync(file));
}

export function loadConfig(env) {
  return {
    repo: (env.BRIDGE_UPDATE_REPO || "candreagabriel21-tech/weildbuild-server").replace(/\/+$/, ""),
    ref: env.BRIDGE_UPDATE_REF || "main",
    apply: (env.BRIDGE_UPDATE_APPLY ?? "1") !== "0",
    intervalHours: parseFloat(env.BRIDGE_UPDATE_INTERVAL_HOURS || "6"),
    // Tests only: serve the "repository" from somewhere else.
    baseUrl: env.BRIDGE_UPDATE_BASE_URL || "",
  };
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "Cache-Control": "no-cache", "User-Agent": "weildbuild-bridge-updater" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function fetchManifest(cfg) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cfg.repo)) throw new Error(`BRIDGE_UPDATE_REPO looks wrong: ${cfg.repo}`);
  if (!/^[A-Za-z0-9_.-]+$/.test(cfg.ref)) throw new Error(`BRIDGE_UPDATE_REF looks wrong: ${cfg.ref}`);
  const base = cfg.baseUrl || `https://raw.githubusercontent.com/${cfg.repo}/${encodeURIComponent(cfg.ref)}`;
  const buf = await fetchText(`${base}/${MANIFEST_NAME}`);
  let m;
  try { m = JSON.parse(buf.toString("utf8")); } catch { throw new Error("manifest is not valid JSON"); }
  if (!m || m.format !== 1 || !Array.isArray(m.files)) throw new Error("manifest has an unknown format");
  const seen = new Set();
  for (const f of m.files) {
    const rel = safeRelPath(f.path);
    if (!rel) throw new Error(`manifest lists an unsafe path: ${JSON.stringify(f.path)}`);
    if (isProtected(rel)) throw new Error(`manifest lists a protected path: ${rel}`);
    if (seen.has(rel)) throw new Error(`manifest lists ${rel} twice`);
    seen.add(rel);
    if (!/^[0-9a-f]{64}$/.test(String(f.sha256))) throw new Error(`manifest entry ${rel} has no valid sha256`);
    f.path = rel;
  }
  m.remove = (Array.isArray(m.remove) ? m.remove : []).map(safeRelPath).filter((p) => p && !isProtected(p));
  m.base = base;
  return m;
}

function readManaged(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANAGED_FILE), "utf8"));
    if (m && m.format === 1 && m.files && typeof m.files === "object") return m;
  } catch {}
  return { format: 1, files: {} };
}

/** Work out what would change. Pure: touches nothing on disk. */
export function planUpdate(dir, manifest, managed) {
  const plan = { add: [], update: [], unchanged: 0, remove: [], npmInstall: false, adopt: {} };
  const inManifest = new Set(manifest.files.map((f) => f.path));
  for (const f of manifest.files) {
    const local = path.join(dir, ...f.path.split("/"));
    if (!fs.existsSync(local)) { plan.add.push(f); continue; }
    let localHash = null;
    try { localHash = sha256File(local); } catch {}
    if (localHash === f.sha256) {
      plan.unchanged++;
      if (!managed.files[f.path]) plan.adopt[f.path] = f.sha256;
    } else {
      plan.update.push(f);
    }
    if (f.path === "package.json" || f.path === "package-lock.json") plan.npmInstall = true;
  }
  // Removed: installed by the updater before, gone from the repo now.
  for (const [p, hash] of Object.entries(managed.files)) {
    if (inManifest.has(p)) continue;
    if (fs.existsSync(path.join(dir, ...p.split("/")))) plan.remove.push({ path: p, reason: `no longer in the repository (was installed as ${hash.slice(0, 12)}…)` });
  }
  // Removed: legacy files the repository explicitly declares dead.
  for (const p of manifest.remove) {
    if (inManifest.has(p) || plan.remove.some((r) => r.path === p)) continue;
    if (fs.existsSync(path.join(dir, ...p.split("/")))) plan.remove.push({ path: p, reason: "declared obsolete by the repository" });
  }
  return plan;
}

function backupSet(dir) {
  const id = new Date().toISOString().replace(/[:.]/g, "-");
  const root = path.join(dir, BACKUP_DIR, id);
  fs.mkdirSync(root, { recursive: true });
  return { id, root, actions: [] };
}

function backupFile(set, dir, rel) {
  const src = path.join(dir, ...rel.split("/"));
  if (!fs.existsSync(src)) return false;
  const dst = path.join(set.root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function atomicReplace(target, source) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + ".new-" + process.pid;
  fs.copyFileSync(source, tmp);
  fs.renameSync(tmp, target);
}

function purgeOldBackups(dir) {
  const root = path.join(dir, BACKUP_DIR);
  const sets = fs.readdirSync(root).filter((n) => !n.endsWith(".json")).sort();
  for (const name of sets.slice(0, Math.max(0, sets.length - KEEP_BACKUPS))) {
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
    try { fs.unlinkSync(path.join(root, name + ".json")); } catch {}
  }
}

/** Download everything that changes into staging and verify every hash. Throws before touching the bridge folder. */
async function stage(dir, manifest, files) {
  const staging = path.join(dir, STAGING_DIR);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const staged = [];
  for (const f of files) {
    const buf = await fetchText(`${manifest.base}/${f.path.split("/").map(encodeURIComponent).join("/")}`);
    const normalized = normalizeContent(buf);
    const hash = crypto.createHash("sha256").update(normalized).digest("hex");
    if (hash !== f.sha256) throw new Error(`${f.path}: downloaded file does not match the manifest (sha256 ${hash.slice(0, 12)}… vs ${f.sha256.slice(0, 12)}…), nothing was changed`);
    if (f.bytes !== undefined && f.bytes !== normalized.length) throw new Error(`${f.path}: size does not match the manifest, nothing was changed`);
    const target = path.join(staging, ...f.path.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    staged.push({ path: f.path, sha256: f.sha256 });
  }
  return staged;
}

/**
 * Check GitHub and, if BRIDGE_UPDATE_APPLY allows, bring the bridge
 * folder in sync. Never throws for network problems: it returns
 * { error } instead, so the bridge keeps running untouched.
 */
export async function checkAndApply({ dir, log = console.log, env = process.env }) {
  const cfg = loadConfig(env);
  let manifest;
  try {
    manifest = await fetchManifest(cfg);
  } catch (e) {
    return { error: `could not read the manifest from ${cfg.repo}@${cfg.ref}: ${e.message}`, restartNeeded: false };
  }
  const managed = readManaged(dir);
  const plan = planUpdate(dir, manifest, managed);
  const changes = plan.add.length + plan.update.length + plan.remove.length;
  const version = manifest.bridgeVersion ? ` (repo bridge ${manifest.bridgeVersion})` : "";
  if (changes === 0) {
    if (Object.keys(plan.adopt).length > 0) {
      Object.assign(managed.files, plan.adopt);
      fs.writeFileSync(path.join(dir, MANAGED_FILE), JSON.stringify(managed, null, 2));
    }
    return { summary: `up to date${version}`, restartNeeded: false, npmInstall: false };
  }
  const describe = `${plan.add.length} new, ${plan.update.length} changed, ${plan.remove.length} obsolete${version}`;
  if (!cfg.apply) return { summary: `update available but BRIDGE_UPDATE_APPLY=0: ${describe}`, restartNeeded: false, npmInstall: false };

  try {
    const staged = await stage(dir, manifest, [...plan.add, ...plan.update]);
    // Everything verified. From here on files are only ever replaced atomically
    // and every replaced or removed file has a copy in the backup set.
    const set = backupSet(dir);
    backupFile(set, dir, MANAGED_FILE);
    for (const f of staged) {
      const rel = f.path;
      const existed = backupFile(set, dir, rel);
      atomicReplace(path.join(dir, ...rel.split("/")), path.join(dir, STAGING_DIR, ...rel.split("/")));
      managed.files[rel] = f.sha256;
      set.actions.push({ path: rel, action: existed ? "replaced" : "added" });
    }
    for (const r of plan.remove) {
      const rel = r.path;
      const existed = backupFile(set, dir, rel);
      if (!existed) continue;
      fs.rmSync(path.join(dir, ...rel.split("/")), { force: true });
      delete managed.files[rel];
      set.actions.push({ path: rel, action: "removed" });
    }
    Object.assign(managed.files, plan.adopt);
    managed.updatedAt = new Date().toISOString();
    managed.manifestVersion = manifest.bridgeVersion || "";
    fs.writeFileSync(path.join(dir, MANAGED_FILE), JSON.stringify(managed, null, 2));
    fs.writeFileSync(path.join(dir, BACKUP_DIR, set.id + ".json"), JSON.stringify(set, null, 2));
    fs.rmSync(path.join(dir, STAGING_DIR), { recursive: true, force: true });
    purgeOldBackups(dir);
    const names = [...plan.add, ...plan.update].map((f) => f.path);
    log(`update applied: ${describe}; backup set ${set.id}`);
    for (const n of names) log(`  + ${n}`);
    for (const r of plan.remove) log(`  - ${r.path} (${r.reason})`);
    return { summary: `applied: ${describe}`, restartNeeded: true, npmInstall: plan.npmInstall, applied: names, removed: plan.remove.map((r) => r.path) };
  } catch (e) {
    try { fs.rmSync(path.join(dir, STAGING_DIR), { recursive: true, force: true }); } catch {}
    return { error: `update not applied: ${e.message}`, restartNeeded: false, npmInstall: false };
  }
}

/** Put the most recent backup set back (used when the bridge cannot start after an update). */
export function restoreLastBackup(dir, log = console.log) {
  const root = path.join(dir, BACKUP_DIR);
  if (!fs.existsSync(root)) return false;
  const sets = fs.readdirSync(root).filter((n) => n.endsWith(".json")).sort();
  const latest = sets[sets.length - 1];
  if (!latest) return false;
  const set = JSON.parse(fs.readFileSync(path.join(root, latest), "utf8"));
  let restored = 0;
  for (const a of set.actions || []) {
    const rel = safeRelPath(a.path);
    if (!rel || isProtected(rel)) continue;
    const target = path.join(dir, ...rel.split("/"));
    const backup = path.join(set.root, ...rel.split("/"));
    try {
      if (a.action === "removed" || a.action === "replaced") {
        if (fs.existsSync(backup)) { atomicReplace(target, backup); restored++; }
      } else if (a.action === "added") {
        if (fs.existsSync(target)) { fs.rmSync(target, { force: true }); restored++; }
      }
    } catch (e) {
      log(`rollback: could not restore ${rel}: ${e.message}`);
    }
  }
  const managedBackup = path.join(set.root, MANAGED_FILE);
  if (fs.existsSync(managedBackup)) atomicReplace(path.join(dir, MANAGED_FILE), managedBackup);
  // Mark this set as used so the next failed start does not loop on it.
  try { fs.renameSync(path.join(root, latest), path.join(root, latest + ".restored")); } catch {}
  log(`rollback: restored ${restored} file(s) from backup set ${set.id}`);
  return restored > 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const log = (l) => console.log(l);
  if (process.argv.includes("--rollback")) {
    // Put the previous backup set back (used by rollback-bridge.bat when a
    // fresh update leaves the bridge unable to start).
    const ok = restoreLastBackup(dir, log);
    console.log(ok ? "Previous files restored. Start the bridge again (start.bat)." : "Nothing to roll back: no update has ever been applied here.");
    process.exit(ok ? 0 : 1);
  }
  if (!process.argv.includes("--once")) {
    console.log("WeildBuild bridge updater");
    console.log("The bridge checks GitHub by itself (every few hours and at start-up).");
    console.log("To check and apply right now:  double-click  update-bridge.bat");
    console.log("To undo the last update:      double-click  rollback-bridge.bat");
    process.exit(0);
  }
  checkAndApply({ dir, log, env: process.env }).then(async (r) => {
    // exit codes for update-bridge.bat: 0 = applied (restart needed), 2 = nothing to do, 1 = failed
    console.log(r.error ? `! ${r.error}` : r.summary);
    if (r.error) console.log("Nothing was changed, the bridge keeps running untouched.");
    // The bridge's own update path runs npm install when package files change
    // (bridge-updater's in-process restart); the manual path must too, or a
    // new dependency would be missing after update-bridge.bat.
    if (!r.error && r.restartNeeded && r.npmInstall) {
      console.log("package files changed - running npm install (a moment)...");
      await new Promise((resolve) => execFile(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-audit", "--no-fund"],
        { cwd: dir, timeout: 7 * 60_000, shell: process.platform === "win32", windowsHide: true }, (err) => {
          if (err) console.log("! npm install failed - run it by hand in this folder before starting the bridge");
          resolve();
        }));
    }
    process.exit(r.error ? 1 : r.restartNeeded ? 0 : 2);
  }).catch((e) => { console.error(`! update check failed: ${e.message}`); process.exit(1); });
}
