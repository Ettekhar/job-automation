import test from "node:test";
import assert from "node:assert/strict";
import {
  generateDeviceId,
  generatePairingCode,
  hashToken,
  normalizeCapabilities,
  randomToken,
} from "../src/lib/tokens.mjs";

test("randomToken is url-safe and unique", () => {
  const a = randomToken();
  const b = randomToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.ok(a.length >= 40);
});

test("hashToken is deterministic SHA-256 hex", async () => {
  const hash = await hashToken("hello");
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, await hashToken("hello"));
  assert.notEqual(hash, await hashToken("hello2"));
});

test("generatePairingCode is six digits", () => {
  for (let i = 0; i < 100; i++) {
    assert.match(generatePairingCode(), /^\d{6}$/);
  }
});

test("generateDeviceId has a dev_ prefix", () => {
  assert.match(generateDeviceId(), /^dev_[0-9a-f-]{36}$/);
});

test("normalizeCapabilities keeps known values only", () => {
  assert.equal(
    normalizeCapabilities("playwright, bb ,unknown,PLAYWRIGHT,headed"),
    "playwright,bb,headed"
  );
  assert.equal(normalizeCapabilities(["teletalk", "bad", "http"]), "teletalk,http");
  assert.equal(normalizeCapabilities(null), "");
});
