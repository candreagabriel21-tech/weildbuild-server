// Builds bridge-manifest.json: every file that lives on the COMPUTER (the laptop side of the
// bridge) with its sha256. The self-updater on the computer reads it to find out what to add,
// replace or remove. Run this after changing any of those files and commit the result:
//     node scripts/build-bridge-manifest.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

/** Files the computer needs to run the bridge. Nothing else is shipped to laptops. */
const INCLUDE = [
  "laptop-bridge.mjs",
  "bridge-updater.mjs",
  "bridge/laptop/main.mjs",
  "bridge/laptop/config.mjs",
  "bridge/laptop/postgres.mjs",
  "bridge/laptop/jobs.mjs",
  "bridge/laptop/storage.mjs",
  "bridge/laptop/backup.mjs",
  "bridge/laptop/status.mjs",
  "src/db/schema.sql",
  "package.json",
  "package-lock.json",
  "db-console.mjs",
  "db.bat",
  "install.bat",
  "install-on-laptop.ps1",
  "start.bat",
  "stop.bat",
  "update-bridge.bat",
  "scripts/restore-backup.mjs",
];

/** Files an earlier version installed on computers that are gone now; the updater removes them (after backing them up). */
const REMOVE = [
  "prisma/schema.prisma",
  "prisma/seed.ts",
  "smoke-test.mjs",
  "db.bat",
  "scripts/build-bridge-manifest.mjs",
  "scripts/build-world-runtime.mjs",
  "scripts/local.mjs",
  "scripts/stack.mjs",
  "scripts/verify-world-runtime-bundle.mjs",
  "scripts/bridge-e2e-test.mjs",
  "scripts/test-bridge-upgrade.mjs",
  "scripts/upgrade-probe.mjs",
  "bridge-manifest.json",
];

const files = [];
for (const rel of INCLUDE) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) throw new Error(`missing file for the bridge manifest: ${rel}`);
  const buf = fs.readFileSync(full);
  files.push({ path: rel, sha256: crypto.createHash("sha256").update(buf).digest("hex"), bytes: buf.length });
}
files.sort((a, b) => a.path.localeCompare(b.path));
const manifest = { format: 1, bridgeVersion: pkg.version, builtAt: new Date().toISOString(), files, remove: REMOVE.filter((r) => r !== "db.bat" && r !== "bridge-manifest.json" && !INCLUDE.includes(r)) };
fs.writeFileSync(path.join(root, "bridge-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`bridge-manifest.json: ${files.length} files, ${manifest.remove.length} obsolete entries, bridge ${pkg.version}`);
