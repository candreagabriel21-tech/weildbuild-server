import { test } from "node:test";
import assert from "node:assert/strict";
import { packWorld, unpackWorld, isPackedWorld, assertValidWorld } from "../../src/db/repos/games";
import { isAppError } from "../../src/core/errors";

const world = { objects: Array.from({ length: 500 }, (_, i) => ({ id: `p${i}`, position: { x: i, y: 0, z: 0 }, size: { x: 2, y: 1, z: 2 }, color: "#ff0000" })), worldSettings: { gravity: -35 } };

test("pack -> unpack returns the same world with the WBGZ1 layout", () => {
  const packed = packWorld(world)!;
  assert.equal(packed.subarray(0, 5).toString("ascii"), "WBGZ1");
  assert.equal(isPackedWorld(packed), true);
  const out = unpackWorld(packed)!;
  assert.deepEqual(out.studioState, world);
  assert.equal(out.sha256.length, 64);
  assert.ok(packed.length < JSON.stringify(world).length / 3, "compressed copy should be much smaller");
});

test("a damaged copy fails the checksum instead of loading garbage", () => {
  const packed = packWorld(world)!;
  packed[packed.length - 10] ^= 0xff;
  assert.equal(unpackWorld(packed), null);
});

test("non-worlds are rejected", () => {
  assert.equal(packWorld(undefined), null);
  assert.equal(packWorld(() => 1), null);
  assert.equal(unpackWorld(Buffer.from("hello")), null);
  assert.equal(isPackedWorld(Buffer.from("WBGZ1")), false);
});

test("oversized or non-object worlds are refused with a typed error", () => {
  assert.throws(() => assertValidWorld([1, 2]), (e: unknown) => isAppError(e) && e.code === "invalid_world");
  const big = { data: "x".repeat(8_000_001) };
  assert.throws(() => assertValidWorld(big), (e: unknown) => isAppError(e) && e.code === "too_large");
  assert.equal(packWorld(big), null);
});
