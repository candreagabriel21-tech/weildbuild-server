// Test for bridge-updater.mjs against a local "repository" served
// over HTTP (no GitHub access needed).
// Usage: npm run test:updater   (or: node scripts/updater-test.mjs <serverDir>)
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import { pathToFileURL } from "node:url";

const serverDir = process.argv[2] || ".";

const { checkAndApply, restoreLastBackup, planUpdate, safeRelPath, isProtected, contentHash, normalizeContent } = await import(pathToFileURL(path.join(serverDir, "bridge-updater.mjs")).href);

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { if (ok) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name} ${detail}`); } };
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-updater-"));
const repo = path.join(tmp, "repo");
const laptop = path.join(tmp, "laptop");
fs.mkdirSync(repo, { recursive: true });
fs.mkdirSync(laptop, { recursive: true });
const write = (root, rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");

function buildManifest(extra = {}) {
  const files = [];
  const walk = (dir, rel = "") => {
    for (const n of fs.readdirSync(dir)) {
      const r = rel ? `${rel}/${n}` : n;
      if (fs.statSync(path.join(dir, n)).isDirectory()) walk(path.join(dir, n), r);
      // hashed exactly like scripts/build-bridge-manifest.mjs does
      else if (n !== "bridge-manifest.json") { const buf = fs.readFileSync(path.join(dir, n)); files.push({ path: r, sha256: contentHash(buf), bytes: normalizeContent(buf).length }); }
    }
  };
  walk(repo);
  const m = { format: 1, bridgeVersion: "test", files: files.sort((a, b) => a.path.localeCompare(b.path)), remove: [], ...extra };
  fs.writeFileSync(path.join(repo, "bridge-manifest.json"), JSON.stringify(m));
  return m;
}

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.slice(1));
  if (rel === "corrupt/laptop-bridge.mjs") { res.writeHead(200); res.end("tampered content"); return; }
  const f = path.join(repo, rel);
  if (!fs.existsSync(f)) { res.writeHead(404); res.end("nf"); return; }
  res.writeHead(200); res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const env = { BRIDGE_UPDATE_BASE_URL: `http://127.0.0.1:${server.address().port}`, BRIDGE_UPDATE_REPO: "x/y" };
const quiet = { log: () => {} };
const run = () => checkAndApply({ dir: laptop, env, ...quiet });

try {
  console.log("== path safety ==");
  check(".. rejected", safeRelPath("../x") === null);
  check("absolute rejected", safeRelPath("/etc/passwd") === null);
  check("backslash rejected", safeRelPath("a\\b") === null);
  check("drive letter rejected", safeRelPath("C:x") === null);
  check(".env protected", isProtected(".env"));
  check("pgdata protected", isProtected("pgdata/PG_VERSION"));
  check("node_modules protected", isProtected("node_modules/x/y.js"));
  check("logs protected", isProtected("bridge-log.txt"));
  check("normal file allowed", !isProtected("laptop-bridge.mjs") && !isProtected("prisma/schema.prisma"));

  console.log("== first run: everything is added ==");
  write(repo, "laptop-bridge.mjs", "v1");
  write(repo, "prisma/schema.prisma", "model A {}\n");
  write(repo, "package.json", "{\"a\":1}");
  write(laptop, ".env", "SECRET=1\n");
  write(laptop, "my-notes.txt", "keep me\n");
  write(laptop, "bridge-supervisor.mjs", "old junk\n");
  buildManifest({ remove: ["bridge-supervisor.mjs"] });
  let r = await run();
  check("reports applied", !r.error && /3 new/.test(r.summary), JSON.stringify(r));
  check("files added", read(laptop, "laptop-bridge.mjs") === "v1" && read(laptop, "prisma/schema.prisma") === "model A {}\n");
  check(".env untouched", read(laptop, ".env") === "SECRET=1\n");
  check("unmanaged file untouched", read(laptop, "my-notes.txt") === "keep me\n");
  check("legacy file from the remove list is gone", !fs.existsSync(path.join(laptop, "bridge-supervisor.mjs")));
  check("managed list written", JSON.parse(read(laptop, ".bridge-managed.json")).files["laptop-bridge.mjs"] !== undefined);
  check("second run is a no-op", (await run()).summary.startsWith("up to date"));

  console.log("== update: changed, added and removed files ==");
  write(repo, "laptop-bridge.mjs", "v2");
  write(repo, "docs/readme.md", "new doc\n");
  fs.unlinkSync(path.join(repo, "package.json"));
  buildManifest({ remove: ["bridge-supervisor.mjs"] });
  r = await run();
  check("update applied", !r.error && /1 new, 1 changed, 1 obsolete/.test(r.summary), JSON.stringify(r));
  check("changed file replaced", read(laptop, "laptop-bridge.mjs") === "v2");
  check("new file added", read(laptop, "docs/readme.md") === "new doc\n");
  check("file gone from the repo is removed", !fs.existsSync(path.join(laptop, "package.json")));
  check("unmanaged file still untouched", read(laptop, "my-notes.txt") === "keep me\n");
  const backups = fs.readdirSync(path.join(laptop, ".bridge-backups")).filter((n) => n.endsWith(".json"));
  check("a backup set exists", backups.length >= 1);
  const setId = backups.sort().at(-1).replace(".json", "");
  check("backup holds the old version", read(path.join(laptop, ".bridge-backups", setId), "laptop-bridge.mjs") === "v1");
  check("backup holds the removed file", read(path.join(laptop, ".bridge-backups", setId), "package.json") === "{\"a\":1}");

  console.log("== corrupted download changes nothing ==");
  write(repo, "corrupt/laptop-bridge.mjs", "should never arrive\n");
  buildManifest({ remove: ["bridge-supervisor.mjs"] });
  r = await run();
  check("reports the mismatch", !!r.error && /does not match/.test(r.error), JSON.stringify(r));
  check("nothing applied", !fs.existsSync(path.join(laptop, "corrupt")));
  check("staging cleaned", !fs.existsSync(path.join(laptop, ".bridge-update-staging")));

  console.log("== a manifest that names a protected path is refused ==");
  write(repo, ".env", "attacker\n");
  let threw = false;
  try { buildManifest({ remove: [] }); await run(); } catch { threw = true; }
  r = threw ? { error: "refused" } : await run();
  check("refused", !!r.error && /protected/.test(r.error), JSON.stringify(r));
  check(".env still ours", read(laptop, ".env") === "SECRET=1\n");
  fs.unlinkSync(path.join(repo, ".env"));

  console.log("== rollback ==");
  const restored = restoreLastBackup(laptop, () => {});
  check("rollback restores the previous files", restored && read(laptop, "laptop-bridge.mjs") === "v1" && fs.existsSync(path.join(laptop, "package.json")));
  check("rollback removes files the update added", !fs.existsSync(path.join(laptop, "docs/readme.md")));
  check("unmanaged file survives rollback", read(laptop, "my-notes.txt") === "keep me\n");

  console.log("== report-only mode ==");
  buildManifest({ remove: [] });
  r = await checkAndApply({ dir: laptop, env: { ...env, BRIDGE_UPDATE_APPLY: "0" }, ...quiet });
  check("reports without applying", /BRIDGE_UPDATE_APPLY=0/.test(r.summary) && !r.restartNeeded, JSON.stringify(r));

  console.log("== unreachable repository ==");
  r = await checkAndApply({ dir: laptop, env: { ...env, BRIDGE_UPDATE_BASE_URL: "http://127.0.0.1:1" }, ...quiet });
  check("returns an error, nothing changes", !!r.error && !r.restartNeeded);

  console.log("== line endings do not matter (git stores LF, a Windows checkout or a zip may carry CRLF) ==");
  // What refused the 1.2.5 update on 2027-01-02: the manifest carried the hash of
  // CRLF .bat files while git served them with LF. A CRLF download against the
  // LF-folded manifest hash must be accepted, and a CRLF copy on the laptop must
  // not look "changed" forever.
  fs.rmSync(path.join(repo, "corrupt"), { recursive: true, force: true }); // leftover of the corruption scenario above
  const lf = Buffer.from("@echo off\necho stop> stop-now.flag\n");
  const crlf = Buffer.from("@echo off\r\necho stop> stop-now.flag\r\n");
  write(repo, "stop.bat", crlf);
  buildManifest({ remove: [] });
  check("manifest hash is the LF-folded hash, size the LF size", contentHash(crlf) === sha(lf) && normalizeContent(crlf).length === lf.length);
  r = await run();
  check("a CRLF file matching the LF hash is applied", !r.error, JSON.stringify(r));
  check("installed as delivered", fs.readFileSync(path.join(laptop, "stop.bat")).equals(crlf));
  r = await run();
  check("a CRLF copy on the laptop is 'up to date', not re-downloaded forever", !r.error && /up to date/.test(r.summary), JSON.stringify(r));
  fs.writeFileSync(path.join(laptop, "stop.bat"), lf);
  r = await run();
  check("an LF copy is 'up to date' too", !r.error && /up to date/.test(r.summary), JSON.stringify(r));
  write(repo, "stop.bat", Buffer.from("@echo off\r\necho other\r\n"));
  buildManifest({ remove: [] });
  r = await run();
  check("real content change is still applied", !r.error && fs.readFileSync(path.join(laptop, "stop.bat")).equals(Buffer.from("@echo off\r\necho other\r\n")), JSON.stringify(r));
  const bin = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])]);
  write(repo, "img.dat", bin);
  buildManifest({ remove: [] });
  r = await run();
  check("a binary file is added", !r.error && fs.readFileSync(path.join(laptop, "img.dat")).equals(bin), JSON.stringify(r));
  fs.unlinkSync(path.join(laptop, "img.dat")); // force a download of the changed file
  write(repo, "img.dat", Buffer.concat([bin.subarray(0, 6), Buffer.from([0x03])]));
  r = await run(); // manifest still holds the old hash: one changed byte must be refused
  check("a binary file with one changed byte is refused (byte-exact)", !!r.error && /does not match/.test(r.error), JSON.stringify(r));
  fs.unlinkSync(path.join(repo, "img.dat")); fs.unlinkSync(path.join(repo, "stop.bat"));
  buildManifest({ remove: [] }); await run();
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
