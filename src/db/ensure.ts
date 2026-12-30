// WeildBuild DB, automatic setup on boot (v1.3.1)
// WHY THIS EXISTS: Render made the Shell tab a paid feature, so
// "deploy then run npm run migrate in the Shell" no longer works
// on the free plan. From v1.3.1 the Main Server sets up the
// database BY ITSELF, in the background, a few seconds after it
// starts:
//   1. `prisma db push` , syncs the schema (safe to re-run: it
//      does nothing when the database is already up to date)
//   2. If the database is COMPLETELY empty (zero user accounts,
//      a brand-new database) it also runs the seed
//      (the official shop items; admin accounts come from
//      ADMIN_USERNAME/ADMIN_PASSWORD env vars, see bootstrapAdmin)
//
// NOTES
//   • Only the MAIN SERVER calls this, never add it to realtime
//     or gamehost, or three services would race each other.
//   • It runs in the background AFTER the port is bound, so the
//     Render health check passes instantly even on a cold start
//     database. Every step is wrapped in try/catch: a database
//     hiccup can never take the server down, it just retries on
//     the next boot.
//   • v2.1 SECURITY: the seed no longer creates a default admin
//     account (no hardcoded passwords in the repo, ever). The
//     first admin is bootstrapped from ENVIRONMENT VARIABLES:
//     ADMIN_USERNAME + ADMIN_PASSWORD. It is created only when the
//     account does not exist yet, an existing account's password
//     is NEVER overwritten, so a password changed in-app stays
//     changed across redeploys and restarts.
//   • NEW in v1.8.1, OFFICIAL ITEM RE-SYNC on every boot: the
//     34 official catalog items from data/items/*.json are
//     upserted on EVERY start (not just empty databases), so a
//     redeploy is all it takes to push catalog edits (names,
//     descriptions, prices, colors) to the live database. It
//     only touches items whose IDs exist in data/items, any
//     user-created/community items are left alone.

import { exec } from "child_process";
import { promisify } from "util";
import { join } from "path";
import { readdirSync, readFileSync, existsSync } from "fs";
import { randomBytes, scryptSync } from "crypto";
import { prisma } from "./client";
import { ITEM_COLORS } from "../shared/item-colors";
import { isBridgeConnected } from "../bridge/render-bridge";

const execAsync = promisify(exec);

// v1.10.1 BRIDGE MODE: with the laptop pull-bridge there is NO database
// Render can reach directly. The two CLI steps below (prisma db push and
// the tsx seed) build their own Prisma client and dial DATABASE_URL - on
// Render that points at no database at all,
// so every boot used to burn ~6 minutes of retries on a guaranteed
// failure (and printed scary errors that were "completely harmless").
// In bridge mode the laptop worker runs `prisma db push` on every start;
// the shop catalog is filled by syncOfficialItems() below through the
// relay, and the admin comes from ADMIN_USERNAME/ADMIN_PASSWORD.
const BRIDGE_MODE = process.env.USE_BRIDGE === "1" || !process.env.DATABASE_URL;

// dist/db/ensure.js → two levels up = repo root (where prisma/
// and package.json live). Using this instead of process.cwd()
// makes it work no matter where the process was started from.
const repoRoot = join(__dirname, "..", "..");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function logTail(text: string | undefined, maxLines: number): void {
  if (!text?.trim()) return;
  const lines = text.trim().split("\n");
  for (const line of lines.slice(-maxLines)) console.log("    " + line);
}

async function runWithRetries(
  cmd: string,
  label: string,
  attempts = 3,
  timeoutMs = 120_000
): Promise<boolean> {
  for (let i = 1; i <= attempts; i++) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd: repoRoot,
        timeout: timeoutMs,
        env: process.env,
      });
      // prisma prints progress to stderr, results to stdout
      logTail(stdout, 4);
      logTail(stderr, 4);
      console.log(`[db-setup] ${label}: OK`);
      return true;
    } catch (err: any) {
      const msg = String(err?.message ?? err).split("\n")[0];
      console.warn(`[db-setup] ${label}: attempt ${i}/${attempts} failed, ${msg}`);
      if (err?.stdout) logTail(err.stdout, 2);
      if (err?.stderr) logTail(err.stderr, 2);
      if (i < attempts) {
        console.log(`[db-setup] retrying in 10 s…`);
        await sleep(10_000);
      }
    }
  }
  return false;
}

/**
 * Official item re-sync (v1.8.1), upserts every item from
 * data/items/*.json. Runs on EVERY boot, so catalog edits deploy
 * with a plain redeploy. Only items whose IDs are listed in
 * data/items are touched; user-created items are never modified.
 */
async function syncOfficialItems(): Promise<void> {
  const itemsDir = join(repoRoot, "data", "items");
  if (!existsSync(itemsDir)) {
    console.warn("! [db-setup] data/items not found, official item re-sync skipped");
    return;
  }
  const files = readdirSync(itemsDir).filter((f) => f.endsWith(".json")).sort();
  let synced = 0;
  const failures: string[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(itemsDir, file), "utf-8"));
      const data = {
        id: raw.item_key,
        displayName: raw.name || raw.display_name || raw.item_key,
        itemType: raw.type || raw.item_type || "",
        price: raw.price ?? 0,
        description: raw.description || "",
        creator: raw.creator || "WeildBuild",
        color: ITEM_COLORS[raw.item_key] || "#888",
        data: raw.data || null,
        ...(raw.date_created ? { dateCreated: new Date(raw.date_created) } : {}),
      };
      await prisma.item.upsert({ where: { id: data.id }, create: data, update: data });
      synced++;
    } catch (err: any) {
      failures.push(`${file}: ${String(err?.message ?? err).split("\n")[0]}`);
    }
  }
  if (failures.length > 0) {
    console.warn(`! [db-setup] Official item re-sync: ${failures.length} file(s) failed:`);
    for (const f of failures) console.warn("    " + f);
  }
  console.log(`[db-setup] Official shop items re-synced (${synced}/${files.length} items).`);
}

// v1.3.0: move game worlds to COMPRESSED storage
// Two older formats can be on the laptop:
//   A) v1.x: an encrypted .wbworld blob in game_worlds (starts with WBWD1)
//   B) v2.0: plain JSON in games.extra_data.studioState
// Both end up as gzip'd JSON with a checksum in game_worlds (WBGZ1,
// see shared/world-store.ts). The migration is idempotent and runs
// one game at a time. Every copy is read BACK from the laptop and
// verified before an older copy is removed, so at every moment the
// laptop holds at least one verified copy of the world:
//
//   A) decrypt -> write plain copy -> read back + compare -> drop encrypted row
//   B) pack -> write side row -> read back + checksum -> drop plain copy
//
// Set WB_SKIP_WORLD_MIGRATION=1 to postpone step B (reads keep working).
async function migrateWorlds(): Promise<void> {
  const { decryptWbworldBuffer } = await import("../shared/wbworld");
  const { packWorld, unpackWorld, isPackedWorld } = await import("../shared/world-store");
  const { readThrough } = await import("../bridge/fast-store");
  const problems: string[] = [];

  // A) legacy encrypted side rows -> plain copy in extra_data
  let worldRows: any[] = [];
  try {
    worldRows = await prisma.gameWorld.findMany({ select: { gameId: true, world: true }, take: 500 });
  } catch {
    return; // table doesn't exist (fresh install): nothing to migrate
  }
  let decrypted = 0;
  for (const worldRow of worldRows) {
    try {
      if (isPackedWorld(worldRow.world)) continue;
      const game = await prisma.game.findUnique({ where: { id: worldRow.gameId }, select: { extraData: true } });
      if (!game) {
        await prisma.gameWorld.deleteMany({ where: { gameId: worldRow.gameId } }); // orphan
        continue;
      }
      const extra = (game.extraData as any) || {};
      if (!extra.studioState) {
        const payload = decryptWbworldBuffer(Buffer.from(worldRow.world));
        const studioState = payload?.studioState;
        if (!studioState || typeof studioState !== "object") {
          problems.push(`${worldRow.gameId}: unreadable legacy world blob, left untouched`);
          continue;
        }
        await prisma.game.update({ where: { id: worldRow.gameId }, data: { extraData: { ...extra, studioState } as any } });
        const back = await readThrough("game", "findUnique", { where: { id: worldRow.gameId }, select: { extraData: true } });
        if (!back || JSON.stringify((back as any).extraData?.studioState) !== JSON.stringify(studioState)) {
          problems.push(`${worldRow.gameId}: plain copy did not read back, encrypted row kept`);
          continue;
        }
        decrypted++;
      }
      // A verified plain copy exists now: the encrypted row is redundant.
      await prisma.gameWorld.deleteMany({ where: { gameId: worldRow.gameId } });
    } catch (err: any) {
      problems.push(`${worldRow.gameId}: ${String(err?.message ?? err).split("\n")[0]}`);
    }
  }
  if (decrypted > 0) console.log(`[db-setup] world migration: ${decrypted} encrypted world(s) decrypted.`);

  if (process.env.WB_SKIP_WORLD_MIGRATION === "1") {
    console.log("[db-setup] world migration step B skipped (WB_SKIP_WORLD_MIGRATION=1)");
    return;
  }

  // B) plain copies -> compressed side rows
  const pageSize = 50;
  let packed = 0;
  let plainLeft = 0;
  for (let offset = 0; ; offset += pageSize) {
    const games = await prisma.game.findMany({ select: { id: true, extraData: true }, take: pageSize, skip: offset });
    if (games.length === 0) break;
    for (const game of games) {
      const extra = (game.extraData as any) || {};
      const studioState = extra.studioState;
      if (!studioState || typeof studioState !== "object") continue;
      try {
        const buf = packWorld(studioState);
        if (!buf) { problems.push(`${game.id}: world cannot be serialized, plain copy kept`); plainLeft++; continue; }
        await prisma.gameWorld.upsert({
          where: { gameId: game.id },
          create: { gameId: game.id, world: buf, bytesLen: buf.length },
          update: { world: buf, bytesLen: buf.length },
        });
        const back = await readThrough("gameWorld", "findUnique", { where: { gameId: game.id }, select: { world: true } });
        const unpacked = back ? unpackWorld((back as any).world) : null;
        if (!unpacked || JSON.stringify(unpacked.studioState) !== JSON.stringify(studioState)) {
          problems.push(`${game.id}: compressed world did not verify, plain copy kept`);
          plainLeft++;
          continue;
        }
        const { studioState: _drop, ...rest } = extra;
        await prisma.game.update({ where: { id: game.id }, data: { extraData: rest as any } });
        packed++;
      } catch (err: any) {
        problems.push(`${game.id}: ${String(err?.message ?? err).split("\n")[0]}`);
        plainLeft++;
      }
    }
    if (games.length < pageSize) break;
  }
  if (packed > 0) console.log(`[db-setup] world migration: ${packed} game world(s) moved to compressed storage.`);
  if (plainLeft > 0) console.log(`[db-setup] world migration: ${plainLeft} world(s) still in plain storage (retried next start).`);
  if (problems.length > 0) {
    console.warn(`[db-setup] world migration reported ${problems.length} problem(s):`);
    for (const p of problems.slice(0, 20)) console.warn("    " + p);
  }
}

// v2.1 ADMIN BOOTSTRAP (from environment variables)
// The old seed baked a default admin (WeildBuild / a fixed
// password) into the repository, anyone reading the code could
// log into every deployment that forgot to change it. The admin
// now comes exclusively from env vars:
//
//   ADMIN_USERNAME  e.g. "WeildBuild"
//   ADMIN_PASSWORD  a strong password you choose
//
// Semantics (runs on EVERY boot, not just empty databases):
//   • account missing  → created as top_admin with that password
//   • account exists    → role re-asserted as top_admin, but the
//                         PASSWORD IS NEVER OVERWRITTEN, so a
//                         password changed in Settings stays
//                         changed (the "password resets itself"
//                         bug).
//   • env vars unset    → nothing happens; a clear one-line hint
//                         is printed once for the operator.
function bootstrapAdminFromEnv(): void {
  const adminUsername = (process.env.ADMIN_USERNAME || "").trim();
  const adminPassword = process.env.ADMIN_PASSWORD || "";

  if (!adminUsername || !adminPassword) {
    console.log(
      "[db-setup] No ADMIN_USERNAME/ADMIN_PASSWORD set, no admin bootstrapped.\n" +
        "    To create the first admin: set both env variables on your host\n" +
        "    (Render → Environment) and restart the server. The account is only\n" +
        "    created if it doesn't exist yet; its password is never overwritten."
    );
    return;
  }

  prisma.user
    .findUnique({ where: { username: adminUsername }, select: { username: true } })
    .then(async (existing) => {
      if (existing) {
        // Re-assert the ROLE only, never the password (Settings must win).
        await prisma.user.update({
          where: { username: adminUsername },
          data: { adminRole: "top_admin" },
        });
        console.log(
          `[db-setup] Admin account "${adminUsername}" already exists, top_admin role re-asserted (password untouched).`
        );
        return;
      }

      if (adminPassword.length < 6) {
        console.warn(
          "[db-setup] ADMIN_PASSWORD is shorter than 6 characters, admin account NOT created. Set a stronger one and restart."
        );
        return;
      }

      // Same hashing as src/db/users.ts secureHashPassword.
      const salt = randomBytes(16).toString("hex");
      const key = scryptSync(adminPassword, salt, 64, { N: 16384, r: 8, p: 1 });
      const hash = key.toString("hex");
      const userKey = "Admin" + randomBytes(3).toString("hex");
      await prisma.user.create({
        data: {
          username: adminUsername,
          password: hash,
          salt,
          hashVersion: 1,
          userKey,
          avatar: { shirt: "SHIRT-1", left_leg: "PANTS-1", right_leg: "PANTS-1", face: "FACE-1", skin: "#f8ff6d" } as any,
          webuy: 999999,
          itemsOwned: ["FACE-1", "SHIRT-1", "PANTS-1"],
          description: "Official WeildBuild admin account.",
          adminRole: "top_admin",
          banned: { is_banned: false, reason: "" } as any,
          notifications: [] as any,
          visualSettings: { dark_mode: true, ui_scale: 1, animations: true, reduce_motion: false } as any,
        },
      });
      console.log(`[db-setup] Admin account "${adminUsername}" created (top_admin) from ADMIN_USERNAME/ADMIN_PASSWORD env vars.`);
    })
    .catch((err: any) => {
      console.warn(`[db-setup] Admin bootstrap failed (non-fatal, retried on next boot): ${String(err?.message ?? err).split("\n")[0]}`);
    });
}

// v1.10.2 BRIDGE BOOT TASKS - fully non-blocking.
// The laptop is NOT part of the deploy: Render must bind its port and
// answer /health instantly even when the laptop is off. These tasks
// (admin bootstrap, item re-sync, world migration) therefore run on a
// setTimeout chain that simply polls isBridgeConnected() every 5 s and
// starts working the moment the laptop dials in. NOTHING here is ever
// awaited from the boot path, so nothing can delay the deploy.
function scheduleBridgeBootTasks(): void {
  const taskList: Array<[string, () => Promise<unknown> | void]> = [
    ["admin bootstrap", () => bootstrapAdminFromEnv()],
    ["official shop item re-sync", () => syncOfficialItems()],
    ["world storage migration (compressed)", () => migrateWorlds()],
  ];
  let index = 0;
  const runNext = (): void => {
    if (index >= taskList.length) {
      console.log("[db-setup] All bridge boot tasks done (admin, items, worlds).");
      return;
    }
    if (!isBridgeConnected()) {
      // Laptop not dialed in yet - check again shortly. Zero blocking.
      setTimeout(runNext, 5000);
      return;
    }
    const [label, run] = taskList[index];
    Promise.resolve()
      .then(run)
      .then(() => {
        console.log(`[db-setup] Bridge boot task "${label}": done.`);
        index += 1;
        runNext();
      })
      .catch((err: any) => {
        console.warn(
          `[db-setup] Bridge boot task "${label}" failed (non-fatal, retried on next restart): ${String(err?.message ?? err).split("\n")[0]}`
        );
        index += 1;
        runNext();
      });
  };
  setTimeout(runNext, 3000);
}

export async function ensureDatabase(): Promise<void> {
  console.log("=".repeat(58));
  if (BRIDGE_MODE) {
    console.log("[db-setup] BRIDGE MODE (USE_BRIDGE=1 or no DATABASE_URL): the laptop");
    console.log("[db-setup] worker owns the database - it runs `prisma db push` on every start.");
    console.log("[db-setup] Skipping the CLI schema sync and CLI seed (they cannot reach the");
    console.log("[db-setup] laptop's Postgres from Render). Items/admin still sync via the relay.");
    // v1.10.2: schedule the relay-dependent work in the background and
    // RETURN AT ONCE. The deploy/port detection must never wait for the
    // laptop, and with the relay's offline fast-fail no request can hang.
    scheduleBridgeBootTasks();
    console.log("[db-setup] Bridge boot tasks scheduled (they start once the laptop dials in).");
    console.log("=".repeat(58));
    return;
  }
  console.log("[db-setup] Automatic database setup started");
  console.log("[db-setup] Step 1/4, syncing database schema…");

  const pushed = await runWithRetries(
    "npx prisma db push --skip-generate",
    "schema sync"
  );

  if (!pushed) {
    console.error(
      "!! [db-setup] Could not sync the database schema after 3 attempts.\n" +
        "    The server keeps running and will try again on the next restart.\n" +
        "    Until it succeeds, the v1.3 admin features may not work (the\n" +
        "    version gate falls back to the environment variables)."
    );
    console.log("=".repeat(58));
    return;
  }

  console.log("[db-setup] Step 2/4, checking whether seeding is needed…");
  try {
    const users = await prisma.user.count();
    if (users === 0) {
      console.log(
        "[db-setup] Empty database detected, seeding the official shop items…"
      );
      const seeded = await runWithRetries("npx tsx prisma/seed.ts", "seed");
      if (seeded) {
        console.log("[db-setup] Seed complete (shop items only).");
      }
    } else {
      console.log(
        `[db-setup] Database ready, ${users} user account(s) found, seed skipped.`
      );
    }
  } catch (err: any) {
    const msg = String(err?.message ?? err).split("\n")[0];
    console.warn(`[db-setup] Could not check for seeding (non-fatal): ${msg}`);
  }

  // v2.1: admin bootstrap from ADMIN_USERNAME/ADMIN_PASSWORD env vars.
  // Create-if-missing (role re-asserted, password NEVER overwritten).
  bootstrapAdminFromEnv();

  // v1.8.1: ALWAYS re-sync the official catalog (idempotent upserts).
  // This is what pushes catalog edits (names/descriptions/prices/colors)
  // to an EXISTING database, a redeploy is all it takes.
  console.log("[db-setup] Step 3/4, re-syncing the official shop items…");
  try {
    await syncOfficialItems();
  } catch (err: any) {
    const msg = String(err?.message ?? err).split("\n")[0];
    console.warn(`[db-setup] Official item re-sync failed (non-fatal, retried on next boot): ${msg}`);
  }

  // v1.3.0: move worlds to compressed storage (idempotent).
  console.log("[db-setup] Step 4/4, moving game worlds to compressed storage…");
  try {
    await migrateWorlds();
  } catch (err: any) {
    const msg = String(err?.message ?? err).split("\n")[0];
    console.warn(`[db-setup] world migration failed (non-fatal, retried on next boot): ${msg}`);
  }

  console.log("=".repeat(58));
}
