// WeildBuild Laptop Bridge, worker (runs on the computer; started by laptop-bridge.mjs).
//
//   1. boots the local Postgres and applies the schema
//   2. polls the server for jobs (several long polls in parallel) and posts the results
//   3. serves the status page at http://localhost:7878 (also the single-instance lock)
//   4. writes a database backup every day and keeps itself up to date from GitHub
//
// Exit codes for the supervisor (laptop-bridge.mjs):
//   0 = clean stop (stop.bat), 10 = restart requested (an update was applied),
//   any other = crash (the supervisor decides whether to roll back an update).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadLaptopConfig, createLaptopLog } from "./config.mjs";
import { bootDatabase } from "./postgres.mjs";
import { createStorage } from "./storage.mjs";
import { createJobRunner } from "./jobs.mjs";
import { listBackups, runBackup } from "./backup.mjs";
import { checkAndApply } from "../../bridge-updater.mjs";
import { statusPageHtml } from "./status.mjs";

export const BRIDGE_VERSION = "2.0";
export const EXIT_RESTART = 10;
const POLL_HOLD_MS = 25_000;

const cfg = loadLaptopConfig();
const log = createLaptopLog(cfg);
const STOP_FLAG = path.join(cfg.rootDir, "stop-now.flag");

/** Abort controllers of in-flight HTTP requests, so a stop never waits for a long poll to finish. */
const activeRequests = new Set();
function request(url, init) {
  const controller = new AbortController();
  activeRequests.add(controller);
  const timer = setTimeout(() => controller.abort(new Error("timeout")), init.timeoutMs);
  const { timeoutMs, ...rest } = init;
  return fetch(url, { ...rest, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    activeRequests.delete(controller);
  });
}
function abortAllRequests() {
  for (const c of activeRequests) c.abort(new Error("bridge stopping"));
}

/** BRIDGE_DEBUG=1 logs every poll and result post (for diagnosing connection problems). */
const DEBUG = process.env.BRIDGE_DEBUG === "1";
const debug = (...a) => { if (DEBUG) log.info(`[debug] ${a.join(" ")}`); };

const stats = {
  startedAt: Date.now(),
  jobsOk: 0,
  jobsFailed: 0,
  lastJobAt: null,
  lastPollOkAt: null,
  pollsInFlight: 0,
  lastPollError: null,
  lastErrors: [],
  restartRequested: false,
};

function noteError(msg) {
  stats.lastErrors.unshift(`${new Date().toISOString().slice(11, 19)} ${msg}`);
  if (stats.lastErrors.length > 20) stats.lastErrors.length = 20;
}

async function main() {
  if (!cfg.renderUrl || !cfg.internalToken) {
    console.error("✗ Set RENDER_URL and INTERNAL_TOKEN in .env first (run install.bat to do this for you).");
    process.exit(1);
  }

  // SINGLE-INSTANCE LOCK = the status port. The OS releases it the instant this process dies.
  const statusServer = http.createServer(statusHandler);
  await new Promise((resolve, reject) => {
    statusServer.once("error", (e) => {
      if (e.code === "EADDRINUSE") {
        console.error(`✗ Another WeildBuild bridge is already running (status port ${cfg.statusPort} is taken). Stop it with stop.bat first.`);
        process.exit(3);
      }
      reject(e);
    });
    statusServer.listen(cfg.statusPort, "127.0.0.1", resolve);
  });

  const database = await bootDatabase(cfg, log);
  const storage = createStorage(cfg.storageDir);
  const execute = createJobRunner({ pool: database.pool, storage, log, backupKeep: cfg.backupKeep });

  log.info(`WeildBuild bridge ${BRIDGE_VERSION} ready, polling ${cfg.renderUrl} (${cfg.pollConcurrency} pollers)`);
  log.info(`Status page: http://localhost:${cfg.statusPort}`);

  let stopping = false;
  const stop = (reason, code = 0) => {
    if (stopping) return;
    stopping = true;
    log.info(`stopping (${reason})`);
    shutdown(code).catch((e) => {
      log.error(`shutdown problem: ${e.message}`);
      process.exit(1);
    });
  };

  /** Never let a step hang the exit: each one is capped, and the process always leaves. */
  const withLimit = (promise, ms, what) =>
    Promise.race([promise, sleep(ms).then(() => log.warn(`${what} did not finish in ${ms / 1000} s, continuing`))]);

  async function shutdown(code) {
    abortAllRequests();
    clearInterval(ticker);
    clearInterval(backupTicker);
    await withLimit(inFlight, 5_000, "poll loops");
    statusServer.close();
    statusServer.closeAllConnections?.();
    await withLimit(database.close(), 10_000, "database shutdown");
    // Flush the console before leaving (piped stdout is written asynchronously).
    await Promise.race([new Promise((r) => process.stdout.write("", r)), sleep(500)]);
    process.exit(code);
  }

  // ---- poll loop -------------------------------------------------------------------------
  const inFlight = (async () => {
    const workers = Array.from({ length: cfg.pollConcurrency }, (_, i) => pollLoop(i));
    await Promise.all(workers);
  })();

  async function pollLoop(index) {
    let backoff = 1000;
    while (!stopping) {
      try {
        stats.pollsInFlight += 1;
        const jobs = await fetchJobs();
        stats.pollsInFlight -= 1;
        stats.lastPollOkAt = new Date().toISOString();
        stats.lastPollError = null;
        backoff = 1000;
        if (jobs.length > 0) {
          const results = [];
          for (const job of jobs) {
            const r = await execute(job);
            if (r.ok) stats.jobsOk++;
            else stats.jobsFailed++;
            stats.lastJobAt = new Date().toISOString();
            results.push(r);
          }
          await postResults(results);
        } else if (cfg.pollIdleGapMs > 0) {
          await sleep(cfg.pollIdleGapMs);
        }
      } catch (e) {
        stats.pollsInFlight = Math.max(0, stats.pollsInFlight - 1);
        if (stopping) return;
        stats.lastPollError = String(e?.message || e);
        noteError(`poll: ${stats.lastPollError}`);
        log.warn(`cannot reach the server (${stats.lastPollError}); retrying in ${Math.round(backoff / 1000)} s`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  async function fetchJobs() {
    debug(`poll start (in flight ${stats.pollsInFlight})`);
    const res = await request(`${cfg.renderUrl}/__bridge/poll`, {
      headers: { "x-internal-token": cfg.internalToken, "accept-encoding": "gzip", "x-wb-bridge": BRIDGE_VERSION },
      timeoutMs: POLL_HOLD_MS + 15_000,
    });
    if (res.status === 401) throw new Error("the server rejected INTERNAL_TOKEN (it must be the same on both sides)");
    if (!res.ok) throw new Error(`poll answered HTTP ${res.status}`);
    // fetch decompresses gzip bodies by itself; never gunzip again here or a job would be lost.
    const body = JSON.parse(Buffer.from(await res.arrayBuffer()).toString("utf8"));
    debug(`poll answered ${res.status}: ${Array.isArray(body.jobs) ? body.jobs.length : 0} job(s)`);
    return Array.isArray(body.jobs) ? body.jobs : [];
  }

  async function postResults(results) {
    debug(`posting ${results.length} result(s)`);
    const res = await request(`${cfg.renderUrl}/__bridge/result`, {
      method: "POST",
      headers: { "x-internal-token": cfg.internalToken, "content-type": "application/json" },
      body: JSON.stringify({ results }),
      timeoutMs: 30_000,
    });
    if (!res.ok && res.status !== 204) throw new Error(`result answered HTTP ${res.status}`);
    debug(`results accepted (${res.status})`);
  }

  // ---- stop flag + backups + updater ------------------------------------------------------
  const ticker = setInterval(() => {
    if (fs.existsSync(STOP_FLAG)) {
      try { fs.unlinkSync(STOP_FLAG); } catch {}
      stop("stop flag");
    }
  }, 1000);

  let lastBackupDay = null;
  const backupTicker = setInterval(async () => {
    const hour = String(new Date().getHours());
    const day = new Date().toISOString().slice(0, 10);
    if (cfg.backupHour === "" || hour !== cfg.backupHour || lastBackupDay === day) return;
    lastBackupDay = day;
    try {
      await runBackup({ pool: database.pool, storageDir: storage.dir, keep: cfg.backupKeep, reason: "scheduled", log });
    } catch (e) {
      noteError(`scheduled backup: ${e.message}`);
    }
  }, 60_000);

  async function updateCheck() {
    if (!cfg.updateCheck) return;
    try {
      const r = await checkAndApply({ dir: cfg.rootDir, log: log.info, env: process.env });
      if (r.error) log.warn(r.error);
      else log.info(`update check: ${r.summary}`);
      if (r.restartNeeded) {
        stats.restartRequested = true;
        stop("an update was installed", EXIT_RESTART);
      }
    } catch (e) {
      log.warn(`update check failed: ${e.message}`);
    }
  }
  setTimeout(updateCheck, 15_000);
  if (cfg.updateIntervalHours > 0) setInterval(updateCheck, cfg.updateIntervalHours * 3600_000);

  // ---- status page ------------------------------------------------------------------------
  function statusHandler(req, res) {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Cache-Control", "no-store");
    if (url.pathname === "/status.json") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ...publicStatus(), backups: listBackups(storage.dir).slice(0, 10) }));
      return;
    }
    if (url.pathname === "/backup" && req.method === "POST") {
      runBackup({ pool: database.pool, storageDir: storage.dir, keep: cfg.backupKeep, reason: "manual", log })
        .then((r) => res.end(JSON.stringify({ ok: true, ...r })))
        .catch((e) => res.end(JSON.stringify({ ok: false, error: e.message })));
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(statusPageHtml(publicStatus()));
      return;
    }
    res.statusCode = 404;
    res.end("Not found");
  }

  function publicStatus() {
    const age = (iso) => (iso ? Math.round((Date.now() - Date.parse(iso)) / 1000) : null);
    return {
      version: BRIDGE_VERSION,
      uptimeSeconds: Math.round((Date.now() - stats.startedAt) / 1000),
      database: "ok",
      serverReachable: stats.pollsInFlight > 0 || (stats.lastPollOkAt !== null && age(stats.lastPollOkAt) < 90),
      lastPollSecondsAgo: age(stats.lastPollOkAt),
      jobsOk: stats.jobsOk,
      jobsFailed: stats.jobsFailed,
      lastJobSecondsAgo: age(stats.lastJobAt),
      lastError: stats.lastPollError,
      recentErrors: stats.lastErrors.slice(0, 8),
      renderUrl: cfg.renderUrl,
      storageDir: storage.dir,
      pgDataDir: cfg.useEmbeddedPg ? cfg.pgDataDir : "(external database)",
      backupHour: cfg.backupHour === "" ? "off" : `${cfg.backupHour}:00`,
      updateCheck: cfg.updateCheck ? `every ${cfg.updateIntervalHours} h` : "off",
    };
  }

  process.on("SIGINT", () => stop("Ctrl+C"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("uncaughtException", (e) => {
    log.error(`unexpected error: ${e?.stack || e}`);
    noteError(`uncaught: ${e?.message || e}`);
  });
  process.on("unhandledRejection", (e) => {
    log.error(`unhandled rejection: ${e?.stack || e}`);
    noteError(`rejection: ${e?.message || e}`);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

main().catch((e) => {
  log.error(String(e?.stack || e));
  process.exit(1);
});
