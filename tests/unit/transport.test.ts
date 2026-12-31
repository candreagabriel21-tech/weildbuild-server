import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeValue, decodeValue } from "../../src/bridge/transport";

test("dates, buffers and bigints survive a JSON round trip", () => {
  const date = new Date("2026-12-31T10:00:00.000Z");
  const input = { a: date, b: Buffer.from([1, 2, 3, 255]), c: 10n, d: [date, { e: Buffer.from("hi") }], f: "plain", g: 1.5, h: null, i: true };
  const out = decodeValue(JSON.parse(JSON.stringify(encodeValue(input)))) as typeof input;
  assert.ok(out.a instanceof Date);
  assert.equal(out.a.toISOString(), date.toISOString());
  assert.ok(Buffer.isBuffer(out.b));
  assert.deepEqual([...out.b], [1, 2, 3, 255]);
  assert.equal(typeof out.c, "bigint");
  assert.equal(out.c, 10n);
  assert.ok(out.d[0] instanceof Date);
  assert.equal((out.d[1] as { e: Buffer }).e.toString(), "hi");
  assert.equal(out.f, "plain");
  assert.equal(out.g, 1.5);
  assert.equal(out.h, null);
  assert.equal(out.i, true);
});

test("plain data is untouched (no wrapping for strings/numbers/objects)", () => {
  const plain = { studioState: { objects: [{ id: "a", size: { x: 1 } }], n: 3 } };
  assert.deepEqual(encodeValue(plain), plain);
  assert.deepEqual(decodeValue(plain), plain);
});

test("a user object shaped like a marker is not misread (markers need the exact flag)", () => {
  const tricky = { $date: "not-a-flag", v: 5 };
  assert.deepEqual(decodeValue(tricky), tricky);
});
