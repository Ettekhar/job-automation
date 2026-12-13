/** AES-GCM encryption for profile data at rest (D1). */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value) {
  let base64 = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) base64 += "=";
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

async function importKey(keyBase64) {
  let raw;
  try {
    raw = Uint8Array.from(atob(String(keyBase64 || "")), (c) => c.charCodeAt(0));
  } catch (_) {
    throw new Error("PROFILE_ENC_KEY must be 32 bytes, base64 encoded");
  }
  if (raw.byteLength !== 32) {
    throw new Error("PROFILE_ENC_KEY must be 32 bytes, base64 encoded");
  }
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptJson(value, keyBase64) {
  const key = await importKey(keyBase64);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(JSON.stringify(value))
  );
  return `v1.${base64Url(iv)}.${base64Url(new Uint8Array(cipher))}`;
}

export async function decryptJson(payload, keyBase64) {
  const parts = String(payload || "").split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted payload");
  }
  const key = await importKey(keyBase64);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(parts[1]) },
    key,
    fromBase64Url(parts[2])
  );
  return JSON.parse(decoder.decode(plain));
}
