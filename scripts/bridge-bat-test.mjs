// Bridge launcher test - the real .bat files on a real Windows.
//
// Runs start.bat (the bridge comes up: status page, database), then
// stop.bat (the bridge exits, the lock goes, Postgres is gone), then
// start.bat TWICE at once (the second one takes over from the first).
// Only meaningful on Windows; everywhere else it prints "skipped".
//
//   node scripts/bridge-bat-test.mjs
//
// Used by the Windows CI job (.github/workflows/ci.yml).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? " - " + detail : ""}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.platform !== "win32") { console.log("bridge-bat-test: Windows only - skipped"); process.exit(0); }

// A tiny "server": answers /__bridge/poll with no jobs so the bridge is connected.
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/__bridge/status")) { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"connected":true,"fastStore":{"pending":0}}'); return; }
  res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"jobs":[]}');
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bat-"));
const statusPort = 7961 + Math.floor(Math.random() * 30);
const pgPort = 5800 + Math.floor(Math.random() * 100);
const env = {
  ...process.env,
  RENDER_URL: `http://127.0.0.1:${server.address().port}`, INTERNAL_TOKEN: "bat-test-token",
  USE_EMBEDDED_PG: "1", PG_USER: "postgres", PG_PASSWORD: "battest", PG_DB_NAME: "weildbuild",
  PG_DATA_DIR: path.join(tmp, "pgdata"), PG_PORT: String(pgPort), STORAGE_DIR: path.join(tmp, "storage"),
  WB_STATUS_PORT: String(statusPort), BRIDGE_UPDATE_CHECK: "0",
};
delete env.DATABASE_URL;
const lockFile = path.join(root, "bridge.lock");
const stopFlag = path.join(root, "stop-now.flag");
const lock = () => { try { return JSON.parse(fs.readFileSync(lockFile, "utf8")); } catch { return null; } };
const status = async () => { try { return await (await fetch(`http://127.0.0.1:${statusPort}/api/status`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; } };
const waitStatus = async (pred, ms) => { const t0 = Date.now(); let last = null; while (Date.now() - t0 < ms) { last = await status(); if (last && pred(last)) return last; await sleep(250); } return last; };
const alive = (pid) => {
  // tasklist exits 0 even when nothing matches: read its answer.
  try { const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); return !/INFO: No tasks/i.test(out) && /node\.exe/i.test(out); }
  catch { return false; }
};
const postgresOn = (dir) => execFileSync("powershell.exe", ["-NoProfile", "-Command",
  `(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'postgres.exe' -and $_.CommandLine -like '*${dir.replace(/'/g, "''")}*' }).ProcessId`], { encoding: "utf8" }).trim() !== "";
/** Run a .bat the way a double-click does; `keys` feeds its pause prompts. Returns { code, output }. */
function runBat(name, keys = "\r\n") {
  return new Promise((resolve) => {
    // cmd.exe reads batch files in OEM code page; the files are ASCII, so output is readable.
    const child = spawn("cmd.exe", ["/d", "/c", name], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString("latin1"); });
    child.stderr.on("data", (d) => { out += d.toString("latin1"); });
    child.on("exit", (code) => resolve({ code, output: out }));
    // feed the pause prompts, then keep stdin open
    child.stdin.write(keys);
  });
}
/** Start the bridge in the background like a double-click (the window would stay open). */
const windows_ = [];
function startBridgeWindow() {
  const child = spawn("cmd.exe", ["/d", "/c", "start.bat"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: true });
  child.stdout.on("data", () => {}); child.stderr.on("data", () => {});
  child.unref();
  windows_.push(child);
  return child;
}
const cleanup = () => { for (const w of windows_) { try { w.stdin.end("\r\n"); w.kill(); } catch {} } try { server.close(); } catch {} try { fs.unlinkSync(stopFlag); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };

try {
  for (const f of [stopFlag, lockFile]) { try { fs.unlinkSync(f); } catch {} }
  console.log("== start.bat: the bridge comes up ==");
  const started = startBridgeWindow();
  const st = await waitStatus((s) => s.dbUp, 180_000);
  check("start.bat brings the bridge and its database up", !!st && st.dbUp, st ? `dbState=${st.dbState} reason=${st.dbReason}` : "no status page");
  check("bridge.lock names the running bridge", !!lock() && lock().pid === (st && st.pid), JSON.stringify(lock()));
  check("Postgres runs on our data folder", postgresOn(env.PG_DATA_DIR));
  check("stop flag not left behind by start", !fs.existsSync(stopFlag));

  console.log("== stop.bat: it stops, cleanly, and leaves nothing behind ==");
  const t0 = Date.now();
  const stopped = await runBat("stop.bat", "\r\n\r\n");
  const took = (Date.now() - t0) / 1000;
  check("stop.bat finishes", stopped.code === 0, `code=${stopped.code}`);
  check("stop.bat reports a stop", /Stopped/i.test(stopped.output), stopped.output.split(/\r?\n/).filter(Boolean).slice(-4).join(" | "));
  console.log(`  stop.bat took ${took.toFixed(1)} s`);
  check("lock file removed", !lock(), JSON.stringify(lock()));
  check("stop flag removed", !fs.existsSync(stopFlag));
  check("the bridge process is gone", !st || !alive(st.pid));
  check("Postgres is stopped", !postgresOn(env.PG_DATA_DIR));
  check("a second stop.bat is harmless", (await runBat("stop.bat", "\r\n\r\n")).code === 0);

  console.log("== start.bat twice: the second one takes over from the first ==");
  startBridgeWindow();
  const first = await waitStatus((s) => s.dbUp, 180_000);
  check("first bridge up", !!first && first.dbUp, first ? first.dbReason : "");
  startBridgeWindow();
  const second = await waitStatus((s) => s.pid !== (first && first.pid) && s.dbUp, 180_000);
  check("second bridge took over the status page", !!second && first && second.pid !== first.pid, second ? `pid ${second.pid}` : "no status");
  check("takeover recorded (from the first pid)", !!second && second.takeover && second.takeover.fromPids.includes(first.pid), JSON.stringify(second && second.takeover));
  check("the first bridge is gone", !first || !alive(first.pid));
  check("the second bridge's database is up", !!second && second.dbUp);
  const stopped2 = await runBat("stop.bat", "\r\n\r\n");
  check("stop.bat ends the surviving bridge too", stopped2.code === 0 && !lock() && !postgresOn(env.PG_DATA_DIR));
} finally {
  cleanup();
}
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
