import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signSession } from "../../src/lib/session.mjs";
import { MockR2, SqliteD1 } from "./sqlite-d1.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const MIGRATIONS_DIR = join(ROOT, "migrations");
export const MIGRATION_PATH = join(MIGRATIONS_DIR, "0001_init.sql");
export const PROFILE_ENC_KEY = Buffer.alloc(32, 3).toString("base64");

export function createDb() {
  const db = new SqliteD1();
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }
  return db;
}

export function createEnv(overrides = {}) {
  return {
    DB: createDb(),
    BUCKET: new MockR2(),
    AUTH_SECRET: "test-session-secret-at-least-32-bytes!!",
    ALLOWED_EMAILS: "test@example.com",
    PROFILE_ENC_KEY,
    INGEST_TOKEN: "test-ingest-token",
    ...overrides,
  };
}

export async function sessionCookie(env, user = { email: "test@example.com", name: "Test User" }) {
  return signSession(user, env.AUTH_SECRET);
}

export function request(path, { method = "GET", body, cookie, token, origin, headers = {} } = {}) {
  const h = new Headers(headers);
  if (body !== undefined && !h.has("Content-Type")) {
    h.set("Content-Type", "application/json");
  }
  if (cookie) h.set("Cookie", `__session=${encodeURIComponent(cookie)}`);
  if (token) h.set("Authorization", `Bearer ${token}`);
  if (origin) h.set("Origin", origin);

  let payload = body;
  if (
    body !== undefined &&
    typeof body !== "string" &&
    !(body instanceof Uint8Array) &&
    !(body instanceof ArrayBuffer)
  ) {
    payload = JSON.stringify(body);
  }

  return new Request(`https://app.test${path}`, {
    method,
    headers: h,
    body: payload,
  });
}

export async function call(handler, env, path, options) {
  const response = await handler(request(path, options), env, {});
  const text = await response.text();
  let jsonBody = null;
  try {
    jsonBody = text ? JSON.parse(text) : null;
  } catch (_) {
    jsonBody = null;
  }
  return { response, status: response.status, body: jsonBody, text };
}
