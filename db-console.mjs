// WeildBuild DB console - opens with db.bat
// A small REPL against the local embedded Postgres. Uses the
// bridge's own prisma client (so it works on a laptop that has
// ONLY the bridge's npm deps installed, no psql binary needed).
//
// Commands (case-insensitive):
//   RESET           wipe the database folder. Asks twice.
//   UNPACK-WORLDS   convert every compressed game world (v1.3 storage)
//                   back to plain JSON in games.extra_data. Only needed
//                   before running an OLDER server version. Asks twice.
//   TABLES          list every table.
//   HELP            show a few safe examples.
//   EXIT|QUIT       close.
//   <anything else>  run as SQL against the database.
//
// v1.3: Render keeps a copy of recently used rows in memory (the
// "fast store"). After a confirmed mutating statement this console
// tells Render to drop that copy, so it re-reads everything from
// this database.
//
// Why this exists: the old local-sql.mjs was a $queryRawUnsafe
// passthrough with a HELP text that literally coached the operator
// toward `UPDATE users SET admin_role = 'top_admin' WHERE
// username = 'WeildBuild'` - a privilege-escalation tutorial in
// the source tree. This one is read-only by default; any mutating
// statement (INSERT/UPDATE/DELETE/ALTER/DROP/TRUNCATE) requires
// you to type CONFIRM on a second line. The HELP examples are
// read-only.

import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import zlib from "node:zlib";
import crypto from "node:crypto";
import readline from "node:readline";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

// .env loader (same as the bridge)
function loadDotEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    const hash = v.indexOf(" #");
    if (hash >= 0) v = v.slice(0, hash);
    v = v.trim().replace(/^["']|["']$/g, "");
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
}
loadDotEnv();

const DATABASE_URL = process.env.DATABASE_URL;
const PG_DATA_DIR = process.env.PG_DATA_DIR || path.join(__dirname, "pgdata");
const RENDER_URL = (process.env.RENDER_URL || "").replace(/\/$/, "");
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "";

/** Tell Render its in-memory copy of the rows is out of date. */
async function resetRenderView() {
  if (!RENDER_URL || !INTERNAL_TOKEN) return;
  try {
    const res = await fetch(`${RENDER_URL}/__bridge/view/reset`, {
      method: "POST", headers: { "x-internal-token": INTERNAL_TOKEN }, signal: AbortSignal.timeout(8000),
    });
    console.log(res.ok ? "  ✓ Render will re-read the rows it changed here" : `  ! Render answered HTTP ${res.status}; its cached rows may be stale for a moment`);
  } catch (e) {
    console.log(`  ! Render could not be reached (${e.message}); its cached rows may be stale until it restarts`);
  }
}

/** sha256 of a value's JSON, the same way the server stores worlds. */
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

async function unpackWorlds(prisma) {
  console.log("\n  ⚠ UNPACK-WORLDS rewrites every game world from the compressed v1.3 format");
  console.log("  back to plain JSON inside games.extra_data (what older servers expect).");
  console.log("  Nothing is deleted until the plain copy has been read back and verified.");
  const c1 = (await ask("\n  Type YES to continue: ")).trim().toUpperCase();
  if (c1 !== "YES") { console.log("  cancelled."); return; }
  const c2 = (await ask("  Type YES once more to be sure: ")).trim().toUpperCase();
  if (c2 !== "YES") { console.log("  cancelled."); return; }
  let unpacked = 0, skipped = 0, failed = 0;
  const rows = await prisma.$queryRawUnsafe(`SELECT game_id, world FROM game_worlds`);
  for (const r of rows) {
    const buf = Buffer.from(r.world);
    if (buf.subarray(0, 5).toString("ascii") !== "WBGZ1") { skipped++; continue; }
    try {
      const expected = buf.subarray(5, 37).toString("hex");
      const raw = zlib.gunzipSync(buf.subarray(37));
      if (sha256(raw) !== expected) throw new Error("checksum mismatch");
      const studioState = JSON.parse(raw.toString("utf8"));
      await prisma.$executeRawUnsafe(
        `UPDATE games SET extra_data = COALESCE(extra_data, '{}'::jsonb) || jsonb_build_object('studioState', $1::jsonb) WHERE id = $2`,
        JSON.stringify(studioState), r.game_id
      );
      const back = await prisma.$queryRawUnsafe(`SELECT extra_data->'studioState' AS s FROM games WHERE id = $1`, r.game_id);
      if (!back[0]?.s || JSON.stringify(back[0].s) !== JSON.stringify(studioState)) throw new Error("plain copy did not read back");
      await prisma.$executeRawUnsafe(`DELETE FROM game_worlds WHERE game_id = $1`, r.game_id);
      unpacked++;
    } catch (e) {
      failed++;
      console.error(`  ✗ ${r.game_id}: ${e.message} (left as it was)`);
    }
  }
  console.log(`  ✓ ${unpacked} world(s) unpacked, ${skipped} not in compressed format, ${failed} failed.`);
  await resetRenderView();
}

if (!DATABASE_URL) {
  console.error("\n✗ DATABASE_URL is not set. Run install.bat first (it writes .env).\n");
  process.exit(1);
}

const HELP = `
  WeildBuild DB console  (read-only by default; mutating statements ask twice)

  Commands:
    TABLES          list every table
    RESET           wipe the whole database (asks twice)
    UNPACK-WORLDS   convert compressed game worlds back to plain JSON
                    (only needed before running an older server version)
    HELP            show this help
    EXIT/QUIT       close the console

  Read-only examples:
    SELECT COUNT(*) FROM users;
    SELECT username, admin_role, "isGuest", created_at FROM users ORDER BY created_at DESC LIMIT 20;
    SELECT id, name, creator, plays, created_at FROM games ORDER BY plays DESC LIMIT 20;
    SELECT id, type, reporter, target_id, status, created_at FROM report ORDER BY created_at DESC LIMIT 20;

  Mutating examples (the console will ask for CONFIRM first):
    UPDATE users SET admin_role = 'admin' WHERE username = 'someone';
    DELETE FROM session WHERE username = 'someone';
    -- NEVER run DROP TABLE here. Use RESET to wipe everything in one go.
`;

function printRows(rows) {
  if (!rows || rows.length === 0) { console.log("  (no rows)"); return; }
  const keys = Object.keys(rows[0]);
  const widths = keys.map((k) => Math.max(k.length, ...rows.map((r) => String(r[k] ?? "null").length)));
  console.log("  " + keys.map((k, i) => k.padEnd(widths[i])).join("  |  "));
  console.log("  " + widths.map((w) => "-".repeat(w)).join("--+--"));
  for (const r of rows) {
    console.log("  " + keys.map((k, i) => String(r[k] ?? "null").padEnd(widths[i])).join("  |  "));
  }
  console.log(`  (${rows.length} row${rows.length === 1 ? "" : "s"})`);
}

async function runSql(prisma, sql) {
  const trimmed = sql.trim().replace(/;$/, "");
  if (!trimmed) { console.log("  (empty)"); return; }
  const upper = trimmed.toUpperCase();
  const isMutating = /\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE|GRANT|REVOKE)\b/.test(upper);
  if (isMutating) {
    console.log("\n  ⚠ That statement mutates data. Type CONFIRM (or anything else to cancel):");
    const confirm = await ask("  > ");
    if (confirm.trim().toUpperCase() !== "CONFIRM") {
      console.log("  cancelled.\n");
      return;
    }
  }
  try {
    const rows = await prisma.$queryRawUnsafe(trimmed);
    if (Array.isArray(rows)) printRows(rows);
    else console.log("  ok");
    await resetRenderView();
  } catch (e) {
    console.error("  ✗ " + (e.message || e).split("\n")[0]);
  }
}

async function listTables(prisma) {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT tablename AS table FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    printRows(rows);
  } catch (e) { console.error("  ✗ " + (e.message || e).split("\n")[0]); }
}

async function resetDatabase() {
  console.log("\n  ⚠ RESET wipes the ENTIRE local database. All accounts, games,");
  console.log("  files-in-DB will be gone. Uploaded files in wb-storage are NOT touched.");
  console.log("  The bridge must be STOPPED first (run stop.bat in another window).");
  const c1 = (await ask("\n  Type YES to continue: ")).trim().toUpperCase();
  if (c1 !== "YES") { console.log("  cancelled."); return; }
  const c2 = (await ask("  Type YES once more to be sure: ")).trim().toUpperCase();
  if (c2 !== "YES") { console.log("  cancelled."); return; }
  // The bridge should be stopped first; if it is not, the
  // pgdata folder is locked by the embedded Postgres and the
  // rmdir below fails with "directory in use".
  if (fs.existsSync(PG_DATA_DIR)) {
    try {
      fs.rmSync(PG_DATA_DIR, { recursive: true, force: true });
      console.log("  ✓ deleted " + PG_DATA_DIR);
    } catch (e) {
      console.error("  ✗ could not delete " + PG_DATA_DIR + ": " + e.message);
      console.error("    Stop the bridge first (stop.bat), then run db.bat and try RESET again.");
      return;
    }
  }
  console.log("  ✓ database wiped. Start the bridge again (start.bat) - it rebuilds the");
  console.log("    schema automatically on the next boot.");
  console.log("  (Close this console and re-open db.bat after the bridge has booted.)");
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
function ask(p) { return new Promise((r) => rl.question(p, r)); }

async function main() {
  let prisma;
  try {
    const { PrismaClient } = await import("@prisma/client");
    prisma = new PrismaClient({ log: ["error"] });
  } catch (e) {
    console.error("\n✗ Prisma client is not built yet. Run install.bat first (or start.bat once).\n");
    process.exit(1);
  }
  // quick connectivity check
  try { await prisma.$queryRaw`SELECT 1`; }
  catch (e) {
    console.error("\n✗ Cannot connect to the local database. Is the bridge running?");
    console.error("  Start it with start.bat, then re-open db.bat.\n");
    process.exit(1);
  }
  console.log("\n  Connected to the local WeildBuild database.\n");
  console.log(HELP);
  let buf = "";
  while (true) {
    const prompt = buf ? "  ... > " : "  wb-db > ";
    const line = await ask(prompt);
    const cmd = line.trim();
    if (!buf) {
      if (cmd === "" ) continue;
      const up = cmd.toUpperCase();
      if (up === "EXIT" || up === "QUIT") { console.log("  bye."); break; }
      if (up === "HELP") { console.log(HELP); continue; }
      if (up === "TABLES") { await listTables(prisma); continue; }
      if (up === "RESET") { await resetDatabase(); continue; }
      if (up === "UNPACK-WORLDS" || up === "UNPACK WORLDS") { await unpackWorlds(prisma); continue; }
    }
    // multi-line SQL: accumulate until a `;` ends a statement
    buf += (buf ? "\n" : "") + line;
    if (/[;]\s*$/.test(line) || /^\\g$/i.test(line.trim())) {
      await runSql(prisma, buf);
      buf = "";
    }
  }
  await prisma.$disconnect();
  rl.close();
}

main().catch((e) => { console.error("✗", e.message || e); process.exit(1); });
