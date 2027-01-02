// Build bridge-manifest.json: the list of every file in this
// repository with its sha256. The laptop bridge's auto-updater
// (bridge-updater.mjs) reads it to find out which files to add,
// replace or remove.
//
// Run this after changing any file that lives on the laptop
// (laptop-bridge.mjs, bridge-updater.mjs, *.bat, *.ps1, prisma/,
// package.json, package-lock.json, docs) and commit the result:
//
//     node scripts/build-bridge-manifest.mjs          write it
//     node scripts/build-bridge-manifest.mjs --check  CI: refuse a stale one
//
// "remove" lists old bridge files that are not part of the
// repository any more; the updater deletes them from the laptop
// (after backing them up) when it finds them.
//
// Hashes are computed the way the updater verifies them (contentHash in
// bridge-updater.mjs): text files with CRLF folded to LF. Git on Windows
// stores text with LF whatever the working copy looks like, so an exact
// hash of a CRLF working copy would never match the download - that
// refused the 1.2.5 update on the laptop (2027-01-02, seven .bat files).
// Run it AFTER `git add`: it reads `git ls-files`, untracked files are
// not listed (and the updater would delete them as unknown).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { contentHash, normalizeContent } from "../bridge-updater.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const EXCLUDE_DIRS = new Set([".git", "node_modules", "dist", "build", ".local-test", ".bridge-backups", ".bridge-update-staging", "pgdata", "wb-storage"]);
// Runtime files written on the laptop that must never be shipped back.
const EXCLUDE_FILES = new Set(["bridge-manifest.json", "package-lock.json.bak", ".prisma-schema-hash", "install-log.txt", "bridge-log.txt", "bridge-log.old.txt", "pid.txt", "stop-now.flag", "bridge.lock", "supervisor.lock"]);
const EXCLUDE_PREFIXES = [".bridge-", ".env"];

let files = [];
try {
  files = execSync("git ls-files", { cwd: root, encoding: "utf8" }).split("\n").map((s) => s.trim()).filter(Boolean);
  // git ls-files only knows COMMITTED/STAGED files. A new laptop file that
  // was never `git add`ed would silently miss the manifest - and the
  // updater on every laptop would then delete it as "unknown". Say so.
  const untracked = execSync("git ls-files --others --exclude-standard", { cwd: root, encoding: "utf8" }).split("\n").map((s) => s.trim()).filter(Boolean)
    .filter((f) => !EXCLUDE_FILES.has(f) && f !== "bridge-manifest.json");
  if (untracked.length) console.warn(`!! ${untracked.length} untracked file(s) are NOT in the manifest (git add them first):\n   ${untracked.join("\n   ")}`);
} catch {
  const walk = (dir, rel = "") => {
    for (const name of fs.readdirSync(dir)) {
      const relPath = rel ? `${rel}/${name}` : name;
      if (EXCLUDE_DIRS.has(name)) continue;
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full, relPath);
      else files.push(relPath);
    }
  };
  walk(root);
}
files = files.filter((f) => {
  const top = f.split("/")[0];
  if (f.startsWith(".git") || f.includes("node_modules/") || EXCLUDE_DIRS.has(top) || EXCLUDE_FILES.has(f) || f.endsWith(".log")) return false;
  if (EXCLUDE_PREFIXES.some((p) => top.startsWith(p))) return false;
  return true;
});

const manifest = {
  format: 1,
  bridgeVersion: String(pkg.version || ""),
  generatedAt: new Date().toISOString(),
  files: files.sort().map((f) => {
    const buf = fs.readFileSync(path.join(root, f));
    return { path: f, sha256: contentHash(buf), bytes: normalizeContent(buf).length };
  }),
  // Old bridge files that used to be copied to laptops. Not in the
  // repository: the updater removes them when it finds them.
  remove: [
    "bridge-supervisor.mjs",
    "local-sql.mjs",
    "open-bridge-tab.bat",
    "query-local-db.bat",
    "reset-local-db.bat",
    "stop-everything.ps1",
    "run-bridge-forever.bat",
    "start-bridge.bat",
    "stop-bridge.bat",
    "run-install.bat",
    "start-weildbuild-bridge.vbs",
    // An empty stray file an earlier delivery of ours shipped by accident.
    "=18.0.0",
  ],
};
// `--check`: CI refuses a stale manifest (compare everything but the
// timestamp), so a changed laptop file can never ship without a rebuild.
const text = JSON.stringify(manifest, null, 2) + "\n";
const total = manifest.files.reduce((n, f) => n + f.bytes, 0);
if (process.argv.includes("--check")) {
  const current = fs.existsSync(path.join(root, "bridge-manifest.json")) ? JSON.parse(fs.readFileSync(path.join(root, "bridge-manifest.json"), "utf8")) : null;
  const strip = (m) => JSON.stringify({ ...m, generatedAt: "" });
  const crlf = manifest.files.filter((f) => { const b = fs.readFileSync(path.join(root, f.path)); return !b.includes(0) && b.includes("\r\n"); }).map((f) => f.path);
  if (crlf.length) console.log(`note: ${crlf.length} text file(s) have CRLF in this working copy (${crlf.join(", ")}); git may store them with LF - harmless, the manifest ignores line endings`);
  if (!current || strip(current) !== strip(manifest)) {
    console.error("!!! bridge-manifest.json is stale: run  npm run build:bridge-manifest  and commit it");
    const now = new Map(manifest.files.map((f) => [f.path, f.sha256]));
    const old = new Map((current?.files || []).map((f) => [f.path, f.sha256]));
    for (const [p, h] of now) if (old.get(p) !== h) console.error(`    ${old.has(p) ? "changed" : "new"}: ${p}`);
    for (const p of old.keys()) if (!now.has(p)) console.error(`    removed: ${p}`);
    process.exit(1);
  }
  console.log(`bridge-manifest.json is current (${manifest.files.length} files, bridge version ${manifest.bridgeVersion})`);
} else {
  fs.writeFileSync(path.join(root, "bridge-manifest.json"), text);
  console.log(`bridge-manifest.json: ${manifest.files.length} files, ${(total / 1024).toFixed(0)} KB, bridge version ${manifest.bridgeVersion}`);
}
