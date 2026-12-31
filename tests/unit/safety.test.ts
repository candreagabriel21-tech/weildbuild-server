import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeString, cleanText, validateUsername, isGuestName, smallJson, safeColor, floodLimiter } from "../../src/shared/safety";
import { isAppError } from "../../src/core/errors";

test("sanitising strips tags, script urls and event handlers", () => {
  assert.equal(sanitizeString("<b>hi</b><img src=x onerror=alert(1)>"), "hi");
  assert.equal(sanitizeString("say <script>alert(1)</script> bye"), "say alert(1) bye");
  assert.equal(sanitizeString("javascript:alert(1)"), "alert(1)");
  assert.equal(sanitizeString("click onclick=evil() me"), "click evil() me");
  assert.equal(sanitizeString("x".repeat(500), 10).length, 10);
  assert.equal(sanitizeString(42), "");
});

test("cleanText collapses whitespace and control characters", () => {
  assert.equal(cleanText("  a\n\t b  \u0000 "), "a b");
  assert.equal(cleanText(null), "");
});

test("usernames: 3-20 chars, letters/digits/underscore, not reserved", () => {
  assert.doesNotThrow(() => validateUsername("alice_1"));
  assert.throws(() => validateUsername("ab"), (e: unknown) => isAppError(e) && e.code === "invalid_username");
  assert.throws(() => validateUsername("has space"));
  assert.throws(() => validateUsername("admin"), (e: unknown) => isAppError(e) && e.code === "reserved_username");
});

test("guest names follow Guest-<digits>", () => {
  assert.equal(isGuestName("Guest-123456"), true);
  assert.equal(isGuestName("guest-123456"), false);
  assert.equal(isGuestName("Guest-1"), false);
  assert.equal(isGuestName(null), false);
});

test("smallJson, safeColor, floodLimiter", () => {
  assert.equal(smallJson({ a: 1 }), true);
  assert.equal(smallJson({ a: "x".repeat(20_000) }), false);
  assert.equal(smallJson(undefined), false);
  assert.equal(safeColor("#FF00aa"), "#ff00aa");
  assert.equal(safeColor("red"), undefined);
  const allow = floodLimiter(2, 1000);
  assert.equal(allow("k"), true);
  assert.equal(allow("k"), true);
  assert.equal(allow("k"), false);
  assert.equal(allow("other"), true);
});
