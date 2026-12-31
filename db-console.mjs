// SQL console for the database on this computer. Run db.bat (or: node db-console.mjs).
// Commands:  any SQL statement ending with ;   |   RESET   |   BACKUP   |   RESTORE <file>   |   STATUS   |   EXIT
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { loadLaptopConfig, databaseUrl } from "./bridge/laptop/config.mjs";
import { runBackup, restoreBackup } from "./bridge/laptop/backup.mjs";

const cfg = loadLaptopConfig();
const pool = new pg.Pool({ connectionString: databaseUrl(cfg), max: 1 });
pool.on("error", (e) => console.log(`! ${e.message}`));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log("WeildBuild database console. Type a SQL statement, or RESET / BACKUP / RESTORE <file> / STATUS / EXIT.");

const ask = () => rl.question("sql> ", async (line) => {
  const t = line.trim();
  if (!t) return ask();
  if (/^exit$/i.test(t)) { await pool.end(); process.exit(0); }
  try {
    if (/^status$/i.test(t)) {
      const r = await pool.query("SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM games)::int AS games, (SELECT count(*) FROM notifications)::int AS notifications");
      console.log(r.rows[0]);
    } else if (/^reset$/i.test(t)) {
      rl.question("This deletes EVERY row. Type RESET again to confirm: ", async (c) => {
        if (c.trim().toUpperCase() !== "RESET") { console.log("cancelled"); return ask(); }
        await pool.query("TRUNCATE users, sessions, items, games, game_worlds, notifications, transaction_logs, reports, vote_ideas, vote_votes, dms, messages RESTART IDENTITY CASCADE");
        console.log("Database emptied. Restart the server to re-seed the catalog.");
        ask();
      });
      return;
    } else if (/^backup$/i.test(t)) {
      const r = await runBackup({ pool, storageDir: cfg.storageDir, keep: 30, reason: "manual", log: console.log });
      console.log(`written ${r.file}`);
    } else if (/^restore\s+(.+)$/i.test(t)) {
      await restoreBackup(pool, t.match(/^restore\s+(.+)$/i)[1].replace(/^"|"$/g, ""), console.log);
      console.log("restored");
    } else {
      const r = await pool.query(t);
      console.log(JSON.stringify(r.rows, null, 2));
      console.log(`(${r.rowCount ?? r.rows.length} row(s))`);
    }
  } catch (e) {
    console.log(`! ${e.message}`);
  }
  ask();
});
ask();
