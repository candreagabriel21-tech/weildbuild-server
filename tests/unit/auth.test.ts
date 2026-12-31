import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { hashPassword, verifyPassword, newSalt, pickGuestName } from "../../src/features/auth";

test("scrypt hashes verify and differ per salt", () => {
  const salt = newSalt();
  const h = hashPassword("correct horse", salt);
  assert.equal(h.length, 128);
  assert.equal(verifyPassword("correct horse", h, salt, 1), true);
  assert.equal(verifyPassword("wrong", h, salt, 1), false);
  assert.notEqual(hashPassword("correct horse", newSalt()), h);
});

test("legacy sha256 passwords (64 hex, no version) still verify", () => {
  const salt = "abc";
  const legacy = crypto.createHash("sha256").update("pw" + salt).digest("hex");
  assert.equal(verifyPassword("pw", legacy, salt, 0), true);
  assert.equal(verifyPassword("nope", legacy, salt, 0), false);
});

test("garbage input never throws", () => {
  assert.equal(verifyPassword("x", "zzzz", "salt", 1), false);
  assert.equal(verifyPassword("x", "", "salt"), false);
});

test("guest names: valid wanted number is kept, invalid gets a random one, previous name can be kept", () => {
  assert.equal(pickGuestName("123456", null), "Guest-123456");
  // the number is now taken by that guest; a different guest asking for it gets another one
  assert.match(pickGuestName("123456", null), /^Guest-\d{6}$/);
  // but the same guest re-joining (previous === wanted) keeps its number
  assert.equal(pickGuestName("777777", "Guest-777777"), "Guest-777777");
  assert.match(pickGuestName("abc", null), /^Guest-\d{6}$/);
  assert.match(pickGuestName(undefined, null), /^Guest-\d{6}$/);
});
