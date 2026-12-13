import test from "node:test";
import assert from "node:assert/strict";
import { decryptJson, encryptJson } from "../src/lib/crypto.mjs";

const KEY = Buffer.alloc(32, 7).toString("base64");

test("encryptJson/decryptJson roundtrip including unicode", async () => {
  const value = { name: "তৌফিক", skills: ["JS", "SQL"], nested: { ok: true } };
  const encrypted = await encryptJson(value, KEY);
  assert.match(encrypted, /^v1\./);
  assert.ok(!encrypted.includes("তৌফিক"));
  assert.notEqual(encrypted, await encryptJson(value, KEY)); // random IV
  assert.deepEqual(await decryptJson(encrypted, KEY), value);
});

test("decryptJson rejects tampering and wrong keys", async () => {
  const encrypted = await encryptJson({ a: 1 }, KEY);
  const parts = encrypted.split(".");

  const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
  await assert.rejects(() => decryptJson(tampered, KEY));

  const wrongKey = Buffer.alloc(32, 9).toString("base64");
  await assert.rejects(() => decryptJson(encrypted, wrongKey));

  await assert.rejects(() => decryptJson("not-a-payload", KEY), /Invalid encrypted payload/);
  await assert.rejects(() => encryptJson({}, "short"), /32 bytes/);
});
