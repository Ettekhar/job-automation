import test from "node:test";
import assert from "node:assert/strict";
import { parseCookies, signSession, verifySession, isEmailAllowed } from "../src/lib/session.mjs";

const SECRET = "test-secret-at-least-32-bytes-long!!";

test("parseCookies handles simple and encoded values", () => {
  assert.deepEqual(parseCookies("a=1; __session=abc%2Edef; empty="), {
    a: "1",
    __session: "abc.def",
    empty: "",
  });
  assert.deepEqual(parseCookies(""), {});
  assert.deepEqual(parseCookies(null), {});
});

test("signSession/verifySession roundtrip", async () => {
  const token = await signSession({ email: "a@example.com", name: "A" }, SECRET);
  const data = await verifySession(token, SECRET);
  assert.equal(data.email, "a@example.com");
  assert.equal(data.name, "A");
  assert.ok(data.exp > Date.now());
});

test("verifySession rejects tampering, wrong secret, and expiry", async () => {
  const token = await signSession({ email: "a@example.com" }, SECRET);
  const [payload, sig] = token.split(".");

  assert.equal(await verifySession(`${payload}x.${sig}`, SECRET), null);
  assert.equal(await verifySession(`${payload}.${sig}x`, SECRET), null);
  assert.equal(await verifySession(token, "another-secret-at-least-32-bytes!!"), null);
  assert.equal(await verifySession("", SECRET), null);
  assert.equal(await verifySession("garbage", SECRET), null);

  const expired = await signSession({ email: "a@example.com" }, SECRET, -1);
  assert.equal(await verifySession(expired, SECRET), null);
});

test("unicode payload survives the roundtrip", async () => {
  const token = await signSession({ email: "a@example.com", name: "তৌফিক 🚀" }, SECRET);
  const data = await verifySession(token, SECRET);
  assert.equal(data.name, "তৌফিক 🚀");
});

test("isEmailAllowed honors ALLOWED_EMAILS", () => {
  assert.equal(isEmailAllowed("a@example.com", {}), true);
  assert.equal(isEmailAllowed("a@example.com", { ALLOWED_EMAILS: "a@example.com,b@example.com" }), true);
  assert.equal(isEmailAllowed("c@example.com", { ALLOWED_EMAILS: "a@example.com,b@example.com" }), false);
  assert.equal(isEmailAllowed("A@Example.com", { ALLOWED_EMAILS: "a@example.com" }), true);
});
