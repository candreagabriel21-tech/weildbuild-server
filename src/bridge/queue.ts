// WeildBuild Laptop Bridge, job queue (Render side).
// Statements become jobs; the computer's long poll takes them; results resolve the waiting
// caller. Nothing is persisted: a job that was not picked up before a restart simply fails
// with "bridge offline" and the client is told so. There is deliberately NO replay journal.

import { randomUUID } from "crypto";
import { errors } from "../core/errors";
import { createLogger } from "../core/logger";
import type { Job, JobEnvelope, JobResult } from "./protocol";

const log = createLogger("bridge:queue");
/** BRIDGE_DEBUG=1 logs every hand-off; useful when diagnosing a connection, quiet otherwise. */
const DEBUG = process.env.BRIDGE_DEBUG === "1";
const debug = (msg: string, data?: Record<string, unknown>) => { if (DEBUG) log.info(msg, data); };

/** A computer is "connected" while it polled within this window (shorter in tests). Read lazily so tests can set it. */
function connectedWindowMs(): number {
  return Number(process.env.BRIDGE_CONNECTED_WINDOW_MS) || 60_000;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  enqueuedAt: number;
}

export interface QueueStats {
  pending: number;
  queued: number;
  connected: boolean;
  /** Long polls currently held open by the computer. */
  activePolls: number;
  lastPollSecondsAgo: number;
  /** Rolling count of jobs finished in the last 60 s (for /health). */
  doneLastMinute: number;
  averageLatencyMs: number;
}

export class BridgeQueue {
  private pending = new Map<string, Pending>();
  private queue: JobEnvelope[] = [];
  private waiters: Array<() => void> = [];
  private lastPollAt = 0;
  /** Long polls currently held open by the computer. */
  private activePolls = 0;
  private finished: number[] = [];
  /** Called whenever the computer (re)connects; lets the app retry first-run work that needed the database. */
  onConnected: (() => void) | null = null;
  private latencies: number[] = [];

  constructor(private readonly jobTimeoutMs: number) {}

  /** Connected while a long poll is open, or when the computer polled within the window. */
  isConnected(): boolean {
    return this.activePolls > 0 || (this.lastPollAt > 0 && Date.now() - this.lastPollAt < connectedWindowMs());
  }

  /** Called when a long poll starts. Returns true when this poll (re)established the connection. */
  notePoll(): boolean {
    const was = this.isConnected();
    this.lastPollAt = Date.now();
    this.activePolls += 1;
    if (!was) queueMicrotask(() => this.onConnected?.());
    return !was;
  }

  /** Called when a long poll ends (answered, timed out or the client went away). */
  pollEnded(): void {
    this.activePolls = Math.max(0, this.activePolls - 1);
  }

  /** Queue a job. Rejects immediately (bridge_offline) when no computer is connected. */
  enqueue(job: Job): Promise<unknown> {
    if (!this.isConnected()) return Promise.reject(errors.bridgeOffline());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(errors.unavailable("The computer did not answer in time. Please try again.", "bridge_timeout"));
      }, this.jobTimeoutMs);
      this.pending.set(id, { resolve, reject, timer, enqueuedAt: Date.now() });
      this.queue.push({ id, job });
      debug("enqueued", { id, type: job.type, queued: this.queue.length, waiters: this.waiters.length });
      this.waiters.shift()?.();
    });
  }

  /**
   * Take up to `max` queued jobs, waiting up to `holdMs` for the first one (long poll).
   * When `signal` aborts (the computer's connection dropped) the wait ends at once and no
   * job is handed to a dead connection; the jobs stay queued for the next poll.
   */
  async take(max: number, holdMs: number, signal?: AbortSignal): Promise<JobEnvelope[]> {
    debug("poll waiting", { queued: this.queue.length, waiters: this.waiters.length });
    if (this.queue.length === 0 && holdMs > 0) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          const i = this.waiters.indexOf(done);
          if (i >= 0) this.waiters.splice(i, 1);
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, holdMs);
        this.waiters.push(done);
        signal?.addEventListener("abort", done);
      });
    }
    debug("poll answered", { jobs: Math.min(this.queue.length, max), queued: this.queue.length, waiters: this.waiters.length });
    if (signal?.aborted) return [];
    return this.queue.splice(0, Math.max(1, max));
  }

  /** Deliver results from the computer. Unknown ids are ignored (already timed out). */
  complete(results: JobResult[]): void {
    const now = Date.now();
    for (const r of results) {
      const p = this.pending.get(r.id);
      if (!p) continue;
      this.pending.delete(r.id);
      clearTimeout(p.timer);
      this.finished.push(now);
      this.latencies.push(now - p.enqueuedAt);
      if (r.ok) p.resolve(r.data);
      else {
        const e = new Error(r.error || "bridge error");
        (e as Error & { code?: string }).code = r.code || "bridge_error";
        p.reject(e);
      }
    }
    if (this.finished.length > 2000) this.finished = this.finished.filter((t) => now - t < 60_000);
    if (this.latencies.length > 500) this.latencies.splice(0, this.latencies.length - 500);
  }

  /** Forget every queued job and fail its caller; used on shutdown so no request hangs. */
  drain(): void {
    const queued = this.queue.splice(0, this.queue.length);
    for (const env of queued) {
      const p = this.pending.get(env.id);
      if (!p) continue;
      this.pending.delete(env.id);
      clearTimeout(p.timer);
      p.reject(errors.bridgeOffline());
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(errors.bridgeOffline());
    }
    this.pending.clear();
  }

  stats(): QueueStats {
    const now = Date.now();
    const recent = this.finished.filter((t) => now - t < 60_000).length;
    const avg = this.latencies.length ? Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length) : 0;
    return {
      pending: this.pending.size,
      queued: this.queue.length,
      connected: this.isConnected(),
      activePolls: this.activePolls,
      lastPollSecondsAgo: this.lastPollAt ? Math.round((now - this.lastPollAt) / 1000) : -1,
      doneLastMinute: recent,
      averageLatencyMs: avg,
    };
  }

  /** Wait until a computer connects or the timeout passes. */
  async waitForConnection(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.isConnected()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.isConnected();
  }
}
