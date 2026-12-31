// WeildBuild server, file storage.
// Files (item images, report attachments, backups) live on the computer, in buckets under
// one storage folder. With the bridge they travel as jobs; without it the server writes to
// a local folder directly. Writes are atomic and verified with sha256 on both paths.

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { errors } from "../core/errors";
import type { BridgeQueue } from "./queue";
import { isStorageBucket, type StorageBucket } from "./protocol";

export interface StoredFile {
  bucket: string;
  key: string;
  contentType: string;
  size: number;
  sha256: string;
  modifiedAt: string;
}

export interface Storage {
  put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<{ key: string; sha256: string }>;
  get(bucket: StorageBucket, key: string): Promise<{ body: Buffer; contentType: string; sha256: string } | null>;
  list(bucket: StorageBucket, prefix?: string): Promise<StoredFile[]>;
  delete(bucket: StorageBucket, key: string): Promise<boolean>;
  /** Public download URL for a file (served by /api/storage/download). */
  url(bucket: string, key: string): string;
}

/** Reject keys that could escape their bucket. */
export function safeKey(key: string): string {
  const clean = key.replace(/\\/g, "/").replace(/^\/+/, "");
  if (clean.length === 0 || clean.length > 240) throw errors.badRequest("Invalid file name.");
  if (clean.split("/").some((p) => p === ".." || p === "" || p === ".")) throw errors.badRequest("Invalid file name.");
  return clean;
}

export function guessContentType(key: string): string {
  switch (key.split(".").pop()?.toLowerCase()) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "mp3": return "audio/mpeg";
    case "wav": return "audio/wav";
    case "ogg": return "audio/ogg";
    case "json": return "application/json";
    case "gz": return "application/gzip";
    case "txt": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}

export class BridgeStorage implements Storage {
  constructor(private readonly queue: BridgeQueue, private readonly publicBaseUrl: string) {}

  async put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<{ key: string; sha256: string }> {
    const k = safeKey(key);
    const sha256 = crypto.createHash("sha256").update(body).digest("hex");
    await this.queue.enqueue({ type: "storage.put", bucket, key: k, bodyB64: body.toString("base64"), contentType, sha256 });
    return { key: k, sha256 };
  }

  async get(bucket: StorageBucket, key: string): Promise<{ body: Buffer; contentType: string; sha256: string } | null> {
    const r = (await this.queue.enqueue({ type: "storage.get", bucket, key: safeKey(key) })) as
      | { bodyB64: string; contentType: string; sha256: string }
      | null;
    if (!r) return null;
    return { body: Buffer.from(r.bodyB64, "base64"), contentType: r.contentType, sha256: r.sha256 };
  }

  async list(bucket: StorageBucket, prefix = ""): Promise<StoredFile[]> {
    const r = (await this.queue.enqueue({ type: "storage.list", bucket, prefix })) as StoredFile[];
    return r || [];
  }

  async delete(bucket: StorageBucket, key: string): Promise<boolean> {
    return (await this.queue.enqueue({ type: "storage.delete", bucket, key: safeKey(key) })) as boolean;
  }

  url(bucket: string, key: string): string {
    return `${this.publicBaseUrl}/api/storage/download?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`;
  }
}

/** Writes straight to a folder (local development and tests). */
export class LocalStorage implements Storage {
  constructor(private readonly root: string, private readonly publicBaseUrl: string) {}

  private dir(bucket: StorageBucket): string {
    return path.join(this.root, bucket);
  }

  private file(bucket: StorageBucket, key: string): string {
    return path.join(this.dir(bucket), ...safeKey(key).split("/"));
  }

  async put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<{ key: string; sha256: string }> {
    void contentType;
    const target = this.file(bucket, key);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, target);
    return { key: safeKey(key), sha256: crypto.createHash("sha256").update(body).digest("hex") };
  }

  async get(bucket: StorageBucket, key: string): Promise<{ body: Buffer; contentType: string; sha256: string } | null> {
    try {
      const body = await fs.promises.readFile(this.file(bucket, key));
      return { body, contentType: guessContentType(key), sha256: crypto.createHash("sha256").update(body).digest("hex") };
    } catch {
      return null;
    }
  }

  async list(bucket: StorageBucket, prefix = ""): Promise<StoredFile[]> {
    const out: StoredFile[] = [];
    const walk = async (rel: string): Promise<void> => {
      const abs = path.join(this.dir(bucket), rel);
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(childRel);
        else if (childRel.startsWith(prefix)) {
          const st = await fs.promises.stat(path.join(this.dir(bucket), childRel));
          const body = await fs.promises.readFile(path.join(this.dir(bucket), childRel));
          out.push({
            bucket,
            key: childRel,
            contentType: guessContentType(childRel),
            size: st.size,
            sha256: crypto.createHash("sha256").update(body).digest("hex"),
            modifiedAt: st.mtime.toISOString(),
          });
        }
      }
    };
    await walk("");
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  async delete(bucket: StorageBucket, key: string): Promise<boolean> {
    try {
      await fs.promises.unlink(this.file(bucket, key));
      return true;
    } catch {
      return false;
    }
  }

  url(bucket: string, key: string): string {
    return `${this.publicBaseUrl}/api/storage/download?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`;
  }
}

export function assertBucket(name: string): StorageBucket {
  if (!isStorageBucket(name)) throw errors.badRequest("Unknown storage bucket.");
  return name;
}
