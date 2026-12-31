// WeildBuild Bridge - laptop supervisor (the file start.bat and the scheduled task run).
// It starts the worker (bridge/laptop/main.mjs) and keeps it alive:
//   - exit code 0  = clean stop (stop.bat): the supervisor exits too
//   - exit code 10 = the worker installed an update and asks for a restart: restart once
//   - anything else = a crash: restart with a pause; after 4 crashes in a row put the
//     previous update's files back (bridge-updater.mjs restoreLastBackup) and retry once
//
// The database and the files live in THIS folder (pgdata/, wb-storage/). Nothing else
// on the computer is touched.

import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { restoreLastBackup } from "./bridge-updater.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(ROOT, "bridge", "laptop", "main.mjs");
const EXIT_RESTART = 10;
const MAX_RAPID_CRASHES = 4;

let crashes = 0;
let rolledBack = false;
let restarts = 0;

function run() {
  const child = spawn(process.execPath, [WORKER], { cwd: ROOT, stdio: "inherit" });
  child.on("exit", (code) => {
    if (code === 0) process.exit(0);
    if (code === EXIT_RESTART) {
      restarts += 1;
      if (restarts > 3) {
        console.error("✗ The bridge asked to restart too many times after an update. Stopping. Run stop.bat then start.bat.");
        process.exit(1);
      }
      console.log("Restarting the bridge with the new files…");
      crashes = 0;
      run();
      return;
    }
    crashes += 1;
    if (crashes >= MAX_RAPID_CRASHES && !rolledBack) {
      rolledBack = true;
      console.error(`✗ The bridge crashed ${crashes} times in a row. Restoring the previous file set…`);
      try {
        restoreLastBackup(ROOT, console.log);
      } catch (e) {
        console.error(`rollback failed: ${e.message}`);
      }
      crashes = 0;
    }
    console.log(`Bridge exited (code ${code}). Restarting in 5 s…`);
    setTimeout(run, 5000);
  });
}

run();
