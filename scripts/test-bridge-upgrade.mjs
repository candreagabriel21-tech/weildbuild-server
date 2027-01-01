#!/usr/bin/env node
// Regression test for the 2026-12-30 outage.
//
// WHAT HAPPENED: the laptop's Prisma client had been generated from an
// older schema (before the 1.2.2 invite fields gameId / instanceId).
// The bridge booted anyway - its check only replaced a MISSING client,
// never an OUTDATED one - and then every announcement letter failed
// with "Unknown argument gameId". The journal on Render jammed behind
// the failed hand-offs, every read waited behind the journal, and the
// whole site hung on a loading loop.
//
// WHAT THIS TEST DOES - it recreates the laptop's exact state:
//   1. generate the Prisma client from a schema WITHOUT the new fields
//      (this is the stale laptop)
//   2. prove the failure the same way production failed (the probe)
//   3. run the bridge's own ensurePrismaClient()
//   4. prove the same write now passes client validation
//
// No database and no network are needed: the guarded error is thrown by
// the Prisma client itself, before any query is sent. Runs on the Linux
// CI and on the Windows runner (the laptop's platform).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const schemaPath = path.join(root, "prisma", "schema.prisma");
const oldSchemaPath = path.join(root, "prisma", ".schema-upgrade-sim.prisma");

// Fields that did not exist when the laptop's client was generated. If
// this pattern stops matching (the fields were renamed or removed),
// fail loudly: the test must be kept in step with the schema.
const NEW_FIELD = /^[ \t]*(gameId|instanceId)[ \t]+String[ \t]+@default\(""\)[ \t]*$/gm;

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (ok) pass++; else fail++;
};

const run = (cmd, args) =>
  execFileSync(cmd, args, { cwd: root, stdio: ["ignore", "ignore", "ignore"], shell: process.platform === "win32" });

const probe = () =>
  execFileSync(process.execPath, [path.join("scripts", "upgrade-probe.mjs")], { cwd: root, encoding: "utf8" }).trim().split("\n").pop();

const squeeze = (s) => s.replace(/\s+/g, "");
const clientSchemaCopy = path.join(root, "node_modules", ".prisma", "client", "schema.prisma");

try {
  // 1. The stale laptop: a client generated from the older schema.
  const text = fs.readFileSync(schemaPath, "utf8");
  const stripped = text.replace(NEW_FIELD, "");
  if (stripped === text) throw new Error("test setup: no removable new fields found in schema.prisma - update NEW_FIELD");
  fs.writeFileSync(oldSchemaPath, stripped);
  console.log("== building the stale client (the state the laptop was in) ==");
  run("npx", ["prisma", "generate", "--schema", oldSchemaPath]);

  // 2. Reproduce the outage, exactly as production hit it.
  console.log("== the letter write against the stale client ==");
  const before = probe();
  check("outage reproduced: the stale client rejects the letter (Unknown argument gameId)", before === "STALE", `probe said: ${before}`);

  // 3. The bridge's own boot fix must notice and regenerate.
  console.log("== running the bridge's ensurePrismaClient() ==");
  process.env.WB_BRIDGE_NO_START = "1";          // import without starting the bridge
  process.env.RENDER_URL = "http://127.0.0.1:9"; // the unref'd status timer fails harmlessly
  process.env.INTERNAL_TOKEN = "upgrade-test";   // the bridge refuses to import without these
  const bridge = await import(pathToFileURL(path.join(root, "laptop-bridge.mjs")).href);
  // Bridge 2.0: the boot helper is async (it regenerates with a timeout and
  // reports instead of exiting), so the test waits for it like the bridge does.
  await bridge.ensurePrismaClient();

  // 4. The same write must now pass client validation.
  console.log("== the same letter write after the fix ==");
  const after = probe();
  check("the same write now passes client validation", after === "FRESH" || after === "CREATED", `probe said: ${after}`);
  check(
    "the regenerated client matches the current schema",
    squeeze(fs.readFileSync(schemaPath, "utf8")) === squeeze(fs.readFileSync(clientSchemaCopy, "utf8")),
  );
} finally {
  // Never leave a stale client or the simulated schema behind, even on
  // failure: regenerate from the real schema and clean up.
  try { run("npx", ["prisma", "generate"]); } catch {}
  try { fs.unlinkSync(oldSchemaPath); } catch {}
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
