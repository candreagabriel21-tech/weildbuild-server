// WeildBuild Laptop Bridge, local database lifecycle.
// Boots the embedded Postgres that ships in node_modules (or connects to an external
// DATABASE_URL), applies the schema, and exposes a `pg` pool. Robust against an unclean
// previous stop (Windows can keep the old shared-memory block for a few seconds).

import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { databaseUrl } from "./config.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function bootDatabase(cfg, log) {
  const url = databaseUrl(cfg);
  process.env.DATABASE_URL = url;
  let embedded = null;

  if (cfg.useEmbeddedPg) {
    const needsInit = !fs.existsSync(path.join(cfg.pgDataDir, "PG_VERSION"));
    if (needsInit && !cfg.pgPassword) {
      throw new Error("PG_PASSWORD is missing in .env but the local database is not initialised yet. Run install.bat (it writes PG_PASSWORD).");
    }
    let EmbeddedPostgres;
    try {
      ({ default: EmbeddedPostgres } = await import("embedded-postgres"));
    } catch {
      throw new Error("embedded-postgres is not installed. Run:  npm install  (inside the server folder)");
    }
    embedded = new EmbeddedPostgres({
      databaseDir: cfg.pgDataDir,
      user: cfg.pgUser,
      password: cfg.pgPassword,
      port: cfg.pgPort,
      persistent: true,
      postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
      onLog: () => {},
      onError: (m) => { if (String(m).includes("ERROR")) log.warn(String(m).split("\n")[0]); },
    });
    if (needsInit) {
      log.info(`initialising local Postgres cluster at ${cfg.pgDataDir} (first run only)`);
      await embedded.initialise();
    }
    log.info(`starting local Postgres on 127.0.0.1:${cfg.pgPort} (data: ${cfg.pgDataDir})`);
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        await embedded.start();
        break;
      } catch (e) {
        const msg = String(e?.message || e);
        if (!/shared memory|address already in use|pre-existing/i.test(msg) || attempt === 10) throw e;
        log.warn(`Postgres not ready yet (attempt ${attempt}/10), retrying in 3 s`);
        await sleep(3000);
      }
    }
    try {
      await embedded.createDatabase(cfg.dbName);
      log.info(`database "${cfg.dbName}" created`);
    } catch {
      /* already exists */
    }
  } else {
    log.info("USE_EMBEDDED_PG=0, connecting to the external DATABASE_URL");
  }

  const pool = new pg.Pool({ connectionString: url, max: 8 });
  // Without an 'error' listener an idle client's error (for example Postgres shutting down
  // under us) would crash the process; log it instead.
  pool.on("error", (e) => log.warn(`database connection: ${e.message}`));
  await pool.query("SELECT 1");

  const schemaFile = path.join(cfg.rootDir, "src", "db", "schema.sql");
  if (!fs.existsSync(schemaFile)) throw new Error(`schema file missing: ${schemaFile}`);
  const sql = fs.readFileSync(schemaFile, "utf8");
  const statements = sql
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const s of statements) await client.query(s);
    await client.query("COMMIT");
    log.info(`schema is up to date (${statements.length} statements)`);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw new Error(`could not apply the database schema: ${e.message}`);
  } finally {
    client.release();
  }

  return {
    pool,
    /**
     * Stop Postgres with a FAST shutdown (SIGTERM): sessions are terminated and a checkpoint
     * is written. The library's own stop() uses SIGINT (smart shutdown), which waits for every
     * session to end and can hang forever behind one stuck client. Never takes longer than `limitMs`.
     */
    async close(limitMs = 10_000) {
      await Promise.race([pool.end().catch(() => {}), sleep(3000)]);
      const proc = embedded ? embedded.process : null;
      if (!proc || proc.exitCode !== null) return;
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      try {
        proc.kill("SIGTERM");
      } catch (e) {
        log.warn(`Postgres stop: ${e.message}`);
      }
      const done = await Promise.race([exited.then(() => true), sleep(limitMs).then(() => false)]);
      if (done) log.info("local Postgres stopped cleanly");
      else {
        log.warn("Postgres did not stop in time; ending it (it recovers on the next start)");
        try { proc.kill("SIGKILL"); } catch {}
      }
    },
  };
}
