// WeildBuild Laptop Bridge, wire protocol (Render side).
// The computer polls `GET /__bridge/poll` (long poll) and receives envelopes; it executes
// each job and posts the results to `POST /__bridge/result`. Render NEVER contacts the
// computer first, so no port forwarding or public IP is ever needed.
// The laptop side (bridge/laptop/*.mjs) implements the same vocabulary; tests/e2e/bridge-e2e.ts
// proves both ends agree.

import type { Statement } from "../db/client";

export const BRIDGE_PROTOCOL_VERSION = "wb-bridge-2.0";

export type Job =
  | { type: "query"; sql: string; params?: unknown[] }
  | { type: "tx"; statements: Statement[] }
  | { type: "storage.put"; bucket: string; key: string; bodyB64: string; contentType: string; sha256: string }
  | { type: "storage.get"; bucket: string; key: string }
  | { type: "storage.list"; bucket: string; prefix: string }
  | { type: "storage.delete"; bucket: string; key: string }
  /** Write a JSON backup of every table to the backups folder. */
  | { type: "backup"; reason: "scheduled" | "manual" }
  | { type: "ping" };

export interface JobEnvelope {
  id: string;
  job: Job;
}

export type JobResult =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; code: string; error: string };

/** Buckets the computer will accept writes for. Anything else is rejected on both ends. */
export const STORAGE_BUCKETS = ["weildbuild", "weildbuild-gamefiles", "weildbuild-reports", "weildbuild-backups"] as const;
export type StorageBucket = (typeof STORAGE_BUCKETS)[number];

export function isStorageBucket(name: string): name is StorageBucket {
  return (STORAGE_BUCKETS as readonly string[]).includes(name);
}
