// Starts and stops ONE local test stack for CI and for scripts.
// The stack is `scripts/local.mjs` (main + realtime + game host + the
// laptop bridge with its own embedded Postgres in .local-test/).
//
//   node scripts/stack.mjs up <name>     start it and wait until every
//                                        service reports ready
//   node scripts/stack.mjs down <name>   stop it and remove .local-test/
//
// The stack runs in a process group of its own. `down` signals that group
// only after checking that it was started from THIS checkout, so a bridge
// running from another folder (the real one on the laptop) can never be
// hit by mistake. `down` for a stack that was never started does nothing.
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = join(root, ".local-test");
const MAIN = "http://localhost:8765";
const REALTIME = "http://localhost:8766";
const GAMEHOST = "http://localhost:8767";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return await res.json();
  } catch { return null; }
}
const mainUp = async () => (await getJson(`${MAIN}/health`)) !== null;

/** What the end-to-end tests need before they start: database connected,
 *  a game host registered with Main, realtime allowed to deliver, and
 *  the game host's physics bundle in place. */
async function ready() {
  const [main, rt, gh] = await Promise.all([
    getJson(`${MAIN}/health`), getJson(`${REALTIME}/health`), getJson(`${GAMEHOST}/health`),
  ]);
  return !!(
    main?.bridge?.connected === true && (main.hosts?.registered ?? 0) >= 1 &&
    rt?.mainGate?.status === "ok" &&
    gh?.registered === true && gh.physicsWorkerBundle === true
  );
}

/** All processes whose process group is `pgid` (null when `ps` is
 *  unavailable). The leader is the one whose pid equals the pgid. */
function groupMembers(pgid) {
  let out;
  try {
    out = execFileSync("ps", ["-A", "-o", "pid=,pgid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
  const members = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[2]) === pgid) members.push({ pid: Number(m[1]), cmd: m[3] });
  }
  return members;
}
const fromThisCheckout = (cmd) => cmd.includes(root + sep);

/** Deletes a directory; retries a few times (Windows can still hold a
 *  handle right after a kill) and warns instead of failing the run. */
async function remove(path) {
  if (!existsSync(path)) return;
  for (let i = 0; i < 5; i++) {
    try { rmSync(path, { recursive: true, force: true }); return; } catch {}
    await sleep(1000);
  }
  console.error(`  (could not remove ${path}; remove it by hand)`);
}

async function up(name) {
  if (await mainUp()) {
    console.error(`!!! something already answers on ${MAIN}. Stop it first; it may be a stack from an earlier run.`);
    process.exit(1);
  }
  // Nothing is running: a database left behind by an interrupted run goes,
  // so every stack starts from a fresh one.
  await remove(stateDir);
  await remove(join(tmpdir(), "wb-faststore"));
  mkdirSync(stateDir, { recursive: true });

  const log = join(tmpdir(), `wb-stack-${name}.log`);
  const out = openSync(log, "w");
  // detached: the stack gets a process group (and session) of its own, so
  // it survives this script and can be stopped as a unit.
  const child = spawn(process.execPath, [join(root, "scripts", "local.mjs")], {
    cwd: root, detached: true, stdio: ["ignore", out, out], windowsHide: true,
  });
  child.unref();
  closeSync(out);
  writeFileSync(join(stateDir, `stack-${name}.pid`), String(child.pid));

  console.log(`--- starting a fresh stack for: ${name} (log: ${log}) ---`);
  // local.mjs builds first, then boots Postgres; give that room.
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    if (await ready()) {
      // Registration and the bridge's first warm-up settle in this second;
      // it keeps the first test from racing them.
      await sleep(1000);
      console.log(`--- stack for ${name} is up ---`);
      return;
    }
    if (child.exitCode !== null) break;
    await sleep(1000);
  }
  console.error(`!!! the stack for ${name} did not come up; last log lines:`);
  try { console.error(readFileSync(log, "utf8").split("\n").slice(-60).join("\n")); } catch {}
  process.exitCode = 1;
}

async function down(name) {
  const pidFile = join(stateDir, `stack-${name}.pid`);
  if (!existsSync(pidFile)) return;
  const pgid = Number(readFileSync(pidFile, "utf8"));

  if (process.platform === "win32") {
    if (Number.isInteger(pgid) && pgid > 0) {
      try { execFileSync("taskkill", ["/PID", String(pgid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    }
  } else if (Number.isInteger(pgid) && pgid > 0) {
    const members = groupMembers(pgid);
    if (members === null) {
      console.error("!!! `ps` is not available, so the stack cannot be stopped safely; stop it by hand.");
      process.exitCode = 1;
      return;
    }
    const leader = members.find((m) => m.pid === pgid);
    // The group is ours when its leader is this checkout's local.mjs, or
    // (leader already gone) when every remaining member was started from
    // this checkout. Anything else is some other program's process group.
    const ours = leader
      ? fromThisCheckout(leader.cmd) && leader.cmd.includes(`scripts${sep}local.mjs`)
      : members.every((m) => fromThisCheckout(m.cmd));
    if (!ours) {
      console.error(`!!! process group ${pgid} was not started from ${root}; refusing to signal it.`);
      process.exitCode = 1;
      return;
    }
    if (members.length) {
      // Ctrl+C to the stack: local.mjs stops its services, the bridge
      // stops Postgres. Anything still alive after the grace period
      // (Postgres ignored the signal, a service stuck in shutdown) is
      // forced out.
      // Without its leader (local.mjs already gone) the rest only gets TERM.
      try { process.kill(leader ? pgid : -pgid, leader ? "SIGINT" : "SIGTERM"); } catch {}
      for (let i = 0; i < 60; i++) { await sleep(250); if (!groupMembers(pgid)?.length) break; }
      try { process.kill(-pgid, "SIGKILL"); } catch {}
      for (let i = 0; i < 20; i++) { await sleep(250); if (!groupMembers(pgid)?.length) break; }
    }
  }

  for (let i = 0; i < 20 && await mainUp(); i++) await sleep(500);
  if (await mainUp()) {
    console.error(`!!! something still answers on ${MAIN} after the stop; stop it by hand.`);
    process.exitCode = 1;
    return;
  }
  await remove(stateDir);
  await remove(join(tmpdir(), "wb-faststore"));
}

const [cmd, name] = process.argv.slice(2);
if ((cmd === "up" || cmd === "down") && name) await (cmd === "up" ? up(name) : down(name));
else {
  console.error("usage: node scripts/stack.mjs up|down <name>");
  process.exitCode = 2;
}
