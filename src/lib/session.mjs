/**
 * Session helpers shared by the Worker entrypoint and the new control API.
 * Kept behavior-compatible with the original worker.js cookie format.
 */

export function parseCookies(header) {
  const map = {};
  if (!header) return map;
  header.split(";").forEach((pair) => {
    const [k, ...v] = pair.trim().split("=");
    if (k) map[k] = decodeURIComponent(v.join("="));
  });
  return map;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value) {
  let base64 = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) base64 += "=";
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export async function signSession(user, secretStr, ttlSeconds = 7 * 24 * 3600) {
  const enc = new TextEncoder();
  const payload = toBase64Url(
    enc.encode(
      JSON.stringify({
        email: user.email,
        name: user.name || user.email,
        picture: user.picture || null,
        exp: Date.now() + ttlSeconds * 1000,
      })
    )
  );

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secretStr || "default-secret-change-in-env-32-chars!"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(sigBuffer))}`;
}

export async function verifySession(token, secretStr) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payloadStr, sigStr] = token.split(".");
  if (!payloadStr || !sigStr) return null;
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secretStr || "default-secret-change-in-env-32-chars!"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(sigStr),
      enc.encode(payloadStr)
    );
    if (!valid) return null;

    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadStr)));
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch (_) {
    return null;
  }
}

export function allowedEmails(env) {
  return String(env?.ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(email, env) {
  const list = allowedEmails(env);
  if (list.length === 0) return true;
  return list.includes(String(email || "").toLowerCase());
}

export async function getSessionUser(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const secret = env?.AUTH_SECRET || "default-session-secret-key-32-bytes";
  let user = cookies["__session"] ? await verifySession(cookies["__session"], secret) : null;

  if (!user) {
    const cfEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
    if (cfEmail) {
      user = { email: cfEmail, name: cfEmail.split("@")[0], picture: null };
    }
  }

  if (!user?.email) return null;
  if (!isEmailAllowed(user.email, env)) return null;
  return user;
}
