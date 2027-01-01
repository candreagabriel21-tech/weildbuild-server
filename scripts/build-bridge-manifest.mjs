// Build bridge-manifest.json: the list of every file in this
// repository with its sha256. The laptop bridge's auto-updater
// (bridge-updater.mjs) reads it to find out which files to add,
// replace or remove.
//
// Run this after changing any file that lives on the laptop
// (laptop-bridge.mjs, bridge-updater.mjs, *.bat, *.ps1, prisma/,
// package.json, package-lock.json, docs) and commit the result:
//
//     node scripts/build-bridge-manifest.mjs
//
// "remove" lists old bridge files that are not part of the
// repository any more; the updater deletes them from the laptop
// (after backing them up) when it finds them.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const EXCLUDE_DIRS = new Set([".git", "node_modules", "dist", "build", ".local-test", ".bridge-backups", ".bridge-update-staging", "pgdata", "wb-storage"]);
// Runtime files written on the laptop that must never be shipped back.
const EXCLUDE_FILES = new Set(["bridge-manifest.json", "package-lock.json.bak", ".prisma-schema-hash", "install-log.txt", "bridge-log.txt", "bridge-log.old.txt", "pid.txt", "stop-now.flag", "bridge.lock", "supervisor.lock"]);
const EXCLUDE_PREFIXES = [".bridge-", ".env"];

let files = [];
try {
  files = execSync("git ls-files", { cwd: root, encoding: "utf8" }).split("\n").map((s) => s.trim()).filter(Boolean);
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
    return { path: f, sha256: crypto.createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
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
fs.writeFileSync(path.join(root, "bridge-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
const total = manifest.files.reduce((n, f) => n + f.bytes, 0);
console.log(`bridge-manifest.json: ${manifest.files.length} files, ${(total / 1024).toFixed(0)} KB, bridge version ${manifest.bridgeVersion}`);
