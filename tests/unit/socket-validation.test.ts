import { test } from "node:test";
import assert from "node:assert/strict";
import { validPlayerState, validPartsBatch } from "../../src/features/realtime/socket";

test("player transforms must be finite and bounded", () => {
  assert.deepEqual(validPlayerState({ x: 1, y: 2, z: 3, yaw: 0.5 }), { x: 1, y: 2, z: 3, yaw: 0.5, walking: false, jumping: false, sprint: false });
  assert.equal(validPlayerState({ x: NaN, y: 2, z: 3, yaw: 0 }), null);
  assert.equal(validPlayerState({ x: "1", y: 2, z: 3, yaw: 0 }), null);
  assert.equal(validPlayerState({ x: 1e9, y: 2, z: 3, yaw: 0 }), null);
  assert.equal(validPlayerState(null), null);
  assert.equal(validPlayerState({ x: 1, y: 2 }), null);
});

test("parts batches are validated element by element and capped", () => {
  const ok = validPartsBatch([{ id: "a", p: [1, 2, 3], r: [0, 0, 0] }]);
  assert.deepEqual(ok, [{ id: "a", p: [1, 2, 3], r: [0, 0, 0] }]);
  assert.equal(validPartsBatch([{ id: "a", p: [1, NaN, 3], r: [0, 0, 0] }]), null);
  assert.equal(validPartsBatch([{ id: "", p: [1, 2, 3], r: [0, 0, 0] }]), null);
  assert.equal(validPartsBatch([{ id: "a" }]), null);
  assert.equal(validPartsBatch("nope"), null);
  assert.deepEqual(validPartsBatch([]), []);
  assert.equal(validPartsBatch(Array.from({ length: 401 }, (_, i) => ({ id: `p${i}`, p: [0, 0, 0], r: [0, 0, 0] }))), null);
});
