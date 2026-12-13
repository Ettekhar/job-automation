/** Device registration, pairing, and agent authentication. */

import { addSeconds, nowIso } from "../lib/time.mjs";
import {
  generateDeviceId,
  generatePairingCode,
  hashToken,
  normalizeCapabilities,
  randomToken,
} from "../lib/tokens.mjs";

function publicDevice(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    priority: row.priority,
    capabilities: String(row.capabilities || "")
      .split(",")
      .filter(Boolean),
    status: row.status,
    online: row.status === "online",
    lastSeen: row.last_seen,
    agentVersion: row.agent_version,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

export async function createPairingCode(db, email, { ttlSeconds = 600, maxPerHour = 5 } = {}) {
  const hourAgo = addSeconds(-3600);
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM pairing_codes WHERE user_email = ? AND created_at > ?")
    .bind(email, hourAgo)
    .first();
  if ((recent?.n || 0) >= maxPerHour) {
    const err = new Error("Too many pairing codes. Try again later.");
    err.code = "pairing_rate_limited";
    throw err;
  }

  // Best-effort cleanup of codes that expired more than an hour ago. Recent
  // codes stay so the hourly rate limit counts used codes too.
  const cleanupBefore = addSeconds(-3600);
  await db
    .prepare("DELETE FROM pairing_codes WHERE user_email = ? AND expires_at < ?")
    .bind(email, cleanupBefore)
    .run();

  const code = generatePairingCode();
  const codeHash = await hashToken(code);
  const expiresAt = addSeconds(ttlSeconds);
  await db
    .prepare("INSERT INTO pairing_codes (code_hash, user_email, expires_at) VALUES (?, ?, ?)")
    .bind(codeHash, email, expiresAt)
    .run();

  return { code, expiresAt, ttlSeconds };
}

export async function registerDevice(db, input) {
  const codeHash = await hashToken(String(input.code || "").trim());
  const now = nowIso();
  const pairing = await db
    .prepare(
      `SELECT * FROM pairing_codes
       WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`
    )
    .bind(codeHash, now)
    .first();
  if (!pairing) {
    const err = new Error("Pairing code is invalid, expired, or already used");
    err.code = "pairing_code_invalid";
    throw err;
  }

  const used = await db
    .prepare("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
    .bind(now, codeHash)
    .run();
  if ((used.meta?.changes || 0) !== 1) {
    const err = new Error("Pairing code was already used");
    err.code = "pairing_code_used";
    throw err;
  }

  const deviceId = generateDeviceId();
  const token = randomToken(32);
  const tokenHash = await hashToken(token);
  const capabilities = normalizeCapabilities(input.capabilities);

  await db
    .prepare(
      `INSERT INTO devices
        (id, user_email, name, platform, token_hash, priority, capabilities,
         status, last_seen, agent_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)`
    )
    .bind(
      deviceId,
      pairing.user_email,
      input.name,
      input.platform,
      tokenHash,
      input.priority,
      capabilities,
      now,
      input.agentVersion || null
    )
    .run();

  const row = await db.prepare("SELECT * FROM devices WHERE id = ?").bind(deviceId).first();
  return { deviceId, token, device: publicDevice(row) };
}

export async function authenticateAgent(db, token) {
  if (!db || !token) return null;
  const tokenHash = await hashToken(token);
  const row = await db
    .prepare("SELECT * FROM devices WHERE token_hash = ? AND status != 'revoked'")
    .bind(tokenHash)
    .first();
  return row || null;
}

export async function touchDevice(db, deviceId, { agentVersion, commandId } = {}) {
  const now = nowIso();
  await db
    .prepare("UPDATE devices SET status = 'online', last_seen = ?, agent_version = COALESCE(?, agent_version) WHERE id = ?")
    .bind(now, agentVersion || null, deviceId)
    .run();

  if (commandId) {
    await db
      .prepare(
        `UPDATE commands SET lease_until = ?, updated_at = ?
         WHERE id = ? AND claimed_by = ? AND status IN ('claimed', 'running')`
      )
      .bind(addSeconds(120), now, commandId, deviceId)
      .run();
  }
}

export async function listDevices(db, email) {
  const now = nowIso();
  const result = await db
    .prepare(
      `SELECT *,
         CASE WHEN status = 'online' AND last_seen > ? THEN 1 ELSE 0 END AS is_online
       FROM devices
       WHERE user_email = ? AND status != 'revoked'
       ORDER BY priority ASC, created_at ASC`
    )
    .bind(addSeconds(-90), email)
    .all();
  return (result.results || []).map((row) => ({
    ...publicDevice(row),
    online: Boolean(row.is_online),
  }));
}

export async function updateDevice(db, email, deviceId, changes = {}) {
  const name = changes.name !== undefined ? String(changes.name).trim().slice(0, 80) : null;
  const priority =
    changes.priority !== undefined && Number.isFinite(Number(changes.priority))
      ? Math.max(1, Math.min(1000, Math.round(Number(changes.priority))))
      : null;
  if (name) {
    await db
      .prepare("UPDATE devices SET name = ? WHERE id = ? AND user_email = ?")
      .bind(name, deviceId, email)
      .run();
  }
  if (priority !== null) {
    await db
      .prepare("UPDATE devices SET priority = ? WHERE id = ? AND user_email = ?")
      .bind(priority, deviceId, email)
      .run();
  }
  const row = await db
    .prepare("SELECT * FROM devices WHERE id = ? AND user_email = ?")
    .bind(deviceId, email)
    .first();
  return publicDevice(row);
}

export async function revokeDevice(db, email, deviceId) {
  const now = nowIso();
  const result = await db
    .prepare(
      `UPDATE devices SET status = 'revoked', revoked_at = ?
       WHERE id = ? AND user_email = ? AND status != 'revoked'`
    )
    .bind(now, deviceId, email)
    .run();
  return (result.meta?.changes || 0) > 0;
}

export async function markStaleDevicesOffline(db, { staleSeconds = 90 } = {}) {
  const cutoff = addSeconds(-staleSeconds);
  await db
    .prepare("UPDATE devices SET status = 'offline' WHERE status = 'online' AND last_seen < ?")
    .bind(cutoff)
    .run();
}
