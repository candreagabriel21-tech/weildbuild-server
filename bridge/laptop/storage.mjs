// WeildBuild Laptop Bridge, file storage (runs on the computer).
// Bucket folders under one storage dir. Writes go to a temp file, are fsync'ed and renamed,
// so a crash can never leave a half-written file behind. A sha256 in the job is verified
// before anything is written.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ALLOWED_BUCKETS = new Set(["weildbuild", "weildbuild-gamefiles", "weildbuild-reports", "weildbuild-backups"]);
const MAX_PUT_BYTES = 50 * 1024 * 1024;

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function safeStoragePath(storageDir, bucket, key) {
  if (!ALLOWED_BUCKETS.has(bucket)) throw new Error(`bad bucket ${bucket}`);
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) throw new Error("bad key");
  if (key.includes("\0") || key.includes("\\") || key.includes("//")) throw new Error("bad key");
  const root = path.resolve(storageDir, bucket);
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("bad storage key");
  return full;
}

export function atomicWrite(full, buf) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, full);
}

export function guessContentType(key) {
  const ext = key.split(".").pop()?.toLowerCase();
  const map = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", json: "application/json", gz: "application/gzip",
  };
  return map[ext] || "application/octet-stream";
}

export function createStorage(storageDir) {
  return {
    dir: storageDir,
    put(job) {
      const buf = Buffer.from(job.bodyB64 || "", "base64");
      if (buf.length > MAX_PUT_BYTES) throw new Error("file too large for the storage");
      if (job.sha256 && sha256(buf) !== job.sha256) throw new Error("uploaded bytes do not match their checksum, nothing was written");
      atomicWrite(safeStoragePath(storageDir, job.bucket, job.key), buf);
      return { key: job.key, sha256: sha256(buf), bytes: buf.length };
    },
    get(job) {
      const full = safeStoragePath(storageDir, job.bucket, job.key);
      if (!fs.existsSync(full)) return null;
      const buf = fs.readFileSync(full);
      return { bodyB64: buf.toString("base64"), contentType: guessContentType(job.key), sha256: sha256(buf), size: buf.length };
    },
    list(job) {
      const root = path.resolve(storageDir, job.bucket);
      if (!ALLOWED_BUCKETS.has(job.bucket)) throw new Error(`bad bucket ${job.bucket}`);
      const prefix = typeof job.prefix === "string" ? job.prefix : "";
      const out = [];
      const walk = (rel) => {
        const abs = path.join(root, rel);
        let entries = [];
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const child = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) walk(child);
          else if (child.startsWith(prefix) && !child.includes(".tmp-")) {
            const st = fs.statSync(path.join(root, child));
            out.push({ key: child, size: st.size, modifiedAt: st.mtime.toISOString(), contentType: guessContentType(child) });
          }
        }
      };
      walk("");
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },
    delete(job) {
      const full = safeStoragePath(storageDir, job.bucket, job.key);
      if (!fs.existsSync(full)) return false;
      fs.unlinkSync(full);
      return true;
    },
  };
}
