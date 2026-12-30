// WeildBuild, world-runtime bundler (v1.2)
// Bundles the server-authoritative game runtime into ONE self-contained
// Node file: dist/gamehost/world-runtime.bundle.js.
//
// Why a bundle: the runtime imports the PLATFORM's actual engine sources
// (studio-store, weildcode-engine, PhysicsWorld, character constants) so
// the server runs the SAME code the client runs - one source of truth,
// zero drift. tsc can't compile those files here, so esbuild follows the
// imports and inlines everything (zustand, cannon-es, three and all).
//
// STANDALONE BUILDS: the engine sources live in `server/engine/`. The
// server keeps ONLY the files listed in ENGINE_FILES below: exactly what
// the world-runtime bundle, the script-sandbox bundle and the tests import
// from the client's engine (computed from the import graph, nothing else).
// When the monorepo sibling `../platform` exists (dev machine), exactly
// those files are re-synced from `platform/src/lib` before bundling, so a
// sync can never resurrect client-only files here. When the server folder
// is deployed ALONE (Render: server folder = repo root), the committed
// copy is used and nothing is overwritten.
//
// If the server starts importing another engine file, add it here too.
// Run by `npm run build` (after tsc) and standalone via
// `node scripts/build-world-runtime.mjs`.

import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(here, "..");
const outFile = join(serverRoot, "dist", "gamehost", "world-runtime.bundle.js");

mkdirSync(dirname(outFile), { recursive: true });

// Step 1: refresh the vendored engine copy from the monorepo sibling
const ENGINE_FILES = [
  "editor-settings.ts",
  "game-engine/character-constants.ts",
  "game-engine/materials.ts",
  "game-engine/physics.ts",
  "netcode-bridge.ts",
  "player-inventory.ts",
  "sounds.ts",
  "studio-project.ts",
  "studio-store.ts",
  "terrain-v2/brushes.ts",
  "terrain-v2/generator.ts",
  "terrain-v2/index.ts",
  "terrain-v2/noise.ts",
  "terrain-v2/trees.ts",
  "terrain-v2/water.ts",
  "weildcode-engine.ts",
  "weildcode-types.ts",
  "welu/bridges.ts",
  "welu/lua-interpreter.ts",
  "welu/lua-lexer.ts",
  "welu/lua-parser.ts",
  "welu/runtime-core.ts",
  "welu/sandbox/agent.ts",
  "welu/sandbox/env.ts",
  "welu/sandbox/gate.ts",
  "welu/sandbox/node-worker.ts",
  "welu/sandbox/web-worker.ts",
  "welu/welu-runtime.ts",
  "welu/welu-types.ts",
  "welu2/libs.ts",
  "welu2/protocol.ts",
  "welu2/studio.ts",
  "welu2/visual-bus.ts",
];
const platformLib = resolve(serverRoot, "..", "platform", "src", "lib");
const vendoredEngine = join(serverRoot, "engine");
if (existsSync(platformLib)) {
  rmSync(vendoredEngine, { recursive: true, force: true });
  for (const rel of ENGINE_FILES) {
    const from = join(platformLib, rel);
    if (!existsSync(from)) {
      console.error(`✗ ${rel} is listed in ENGINE_FILES but missing in ${platformLib}`);
      process.exit(1);
    }
    mkdirSync(dirname(join(vendoredEngine, rel)), { recursive: true });
    cpSync(from, join(vendoredEngine, rel));
  }
  console.log(`✓ synced ${ENGINE_FILES.length} engine file(s) from ../platform/src/lib (monorepo detected)`);
} else {
  console.log("• no ../platform sibling - using the committed engine/ copy (standalone build)");
}
for (const rel of ENGINE_FILES) {
  if (!existsSync(join(vendoredEngine, rel))) {
    console.error(`✗ engine/${rel} is missing and no ../platform/src/lib to sync from`);
    process.exit(1);
  }
}

// Step 2: bundle
const result = await build({
  entryPoints: [join(serverRoot, "src", "gamehost", "runtime", "world-runtime.ts")],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: outFile,
  // node: builtins stay external automatically; everything else inlines.
  external: [],
  minify: false, // keep it debuggable - it runs game logic
  sourcemap: false,
  logLevel: "info",
  allowOverwrite: true,
});

if (!result || (result.errors && result.errors.length > 0)) {
  console.error("✗ world-runtime bundle failed");
  process.exit(1);
}
console.log(`✓ world-runtime bundle -> ${outFile}`);

// Step 3: the script sandbox (game scripts only ever run in this worker)
await build({
  entryPoints: [join(serverRoot, "engine", "welu", "sandbox", "node-worker.ts")],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: join(serverRoot, "dist", "gamehost", "script-sandbox.bundle.js"),
  logLevel: "info",
  allowOverwrite: true,
});
