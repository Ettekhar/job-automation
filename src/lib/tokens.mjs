/** Random tokens, hashing, and pairing codes. */

const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(token)));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generatePairingCode() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(bytes[0] % 1_000_000).padStart(6, "0");
}

export function normalizeCapabilities(value) {
  const allowed = new Set([
    "playwright",
    "headless",
    "headed",
    "bb",
    "teletalk",
    "http",
    "android-browser",
  ]);
  const list = Array.isArray(value)
    ? value
    : String(value || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  return [...new Set(list.map((s) => String(s).toLowerCase()))]
    .filter((s) => allowed.has(s))
    .join(",");
}

export function generateDeviceId() {
  return `dev_${crypto.randomUUID()}`;
}

export function generateCommandId() {
  return `cmd_${crypto.randomUUID()}`;
}

export function generateScreenshotId() {
  return `shot_${crypto.randomUUID()}`;
}
