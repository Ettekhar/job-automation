/** Encrypted user profile storage. */

import { decryptJson, encryptJson } from "../lib/crypto.mjs";
import { nowIso } from "../lib/time.mjs";

export async function getProfile(db, email, env) {
  const row = await db
    .prepare("SELECT * FROM profiles WHERE user_email = ?")
    .bind(email)
    .first();
  if (!row) return null;
  if (!env?.PROFILE_ENC_KEY) return null;
  try {
    return await decryptJson(row.data_enc, env.PROFILE_ENC_KEY);
  } catch (err) {
    console.error("Profile decrypt failed:", err.message);
    return null;
  }
}

export async function saveProfile(db, email, profile, env) {
  if (!env?.PROFILE_ENC_KEY) {
    const err = new Error("PROFILE_ENC_KEY is not configured");
    err.code = "profile_encryption_not_configured";
    throw err;
  }
  const encrypted = await encryptJson(profile, env.PROFILE_ENC_KEY);
  await db
    .prepare(
      `INSERT INTO profiles (user_email, data_enc, version, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(user_email) DO UPDATE SET
         data_enc = excluded.data_enc,
         version = profiles.version + 1,
         updated_at = excluded.updated_at`
    )
    .bind(email, encrypted, nowIso())
    .run();
  return profile;
}

export async function deleteProfile(db, email) {
  await db.prepare("DELETE FROM profiles WHERE user_email = ?").bind(email).run();
}
