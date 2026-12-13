/** Command queue: create, claim, log, complete, expire. */

import { addSeconds, nowIso } from "../lib/time.mjs";
import {
  generateCommandId,
  generateScreenshotId,
} from "../lib/tokens.mjs";

const TERMINAL = new Set(["ready_for_review", "done", "failed", "cancelled", "expired"]);

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

export function publicCommand(row, { includeResult = true, includePayload = true } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    payload: includePayload ? parseJson(row.payload, {}) : undefined,
    requiredCapability: row.required_capability,
    preferredDevice: row.preferred_device,
    claimedBy: row.claimed_by,
    leaseUntil: row.lease_until,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    error: row.error || null,
    result: includeResult ? parseJson(row.result, null) : undefined,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createCommand(
  db,
  { email, type, payload, requiredCapability, preferredDevice, idempotencyKey, ttlSeconds }
) {
  if (idempotencyKey) {
    const existing = await db
      .prepare("SELECT * FROM commands WHERE user_email = ? AND idempotency_key = ?")
      .bind(email, idempotencyKey)
      .first();
    if (existing) return { command: publicCommand(existing), created: false };
  }

  const id = generateCommandId();
  const now = nowIso();
  const expiresAt = ttlSeconds ? addSeconds(ttlSeconds) : null;

  try {
    await db
      .prepare(
        `INSERT INTO commands
          (id, user_email, type, payload, required_capability, status,
           preferred_device, idempotency_key, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        email,
        type,
        JSON.stringify(payload || {}),
        requiredCapability || null,
        preferredDevice || null,
        idempotencyKey || null,
        expiresAt,
        now,
        now
      )
      .run();
  } catch (err) {
    // A concurrent request may have won the idempotency race.
    if (idempotencyKey) {
      const existing = await db
        .prepare("SELECT * FROM commands WHERE user_email = ? AND idempotency_key = ?")
        .bind(email, idempotencyKey)
        .first();
      if (existing) return { command: publicCommand(existing), created: false };
    }
    throw err;
  }

  const row = await db.prepare("SELECT * FROM commands WHERE id = ?").bind(id).first();
  return { command: publicCommand(row), created: true };
}

export async function getCommand(db, id, { email, includeResult = true } = {}) {
  const row = email
    ? await db
        .prepare("SELECT * FROM commands WHERE id = ? AND user_email = ?")
        .bind(id, email)
        .first()
    : await db.prepare("SELECT * FROM commands WHERE id = ?").bind(id).first();
  return publicCommand(row, { includeResult });
}

export async function listCommands(db, email, { limit = 20 } = {}) {
  const result = await db
    .prepare(
      `SELECT * FROM commands WHERE user_email = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .bind(email, Math.max(1, Math.min(100, limit)))
    .all();
  return (result.results || []).map((row) =>
    publicCommand(row, { includeResult: false })
  );
}

/** Statuses that mean a command is finished and safe to prune. */
export const FINISHED_STATUSES = [
  "ready_for_review",
  "done",
  "failed",
  "cancelled",
  "expired",
];

/**
 * Delete finished commands for one account. Queued/claimed/running commands
 * are never touched. With keep > 0, the newest `keep` finished commands are
 * retained so the recent list still has context.
 */
export async function pruneCommands(db, email, { keep = 0 } = {}) {
  const statuses = FINISHED_STATUSES;
  const placeholders = statuses.map(() => "?").join(", ");
  const keepCount = Math.max(0, Number(keep) || 0);
  const result = await db
    .prepare(
      `DELETE FROM commands
       WHERE user_email = ? AND status IN (${placeholders})
         AND id NOT IN (
           SELECT id FROM commands
           WHERE user_email = ? AND status IN (${placeholders})
           ORDER BY created_at DESC LIMIT ?
         )`
    )
    .bind(email, ...statuses, email, ...statuses, keepCount)
    .run();
  return { deleted: result.meta?.changes || 0 };
}

/**
 * Bound command history for every account. Called from the 5-minute cron so
 * the Recent commands list cannot grow without limit.
 */
export async function pruneAllCommands(db, { keep = 50 } = {}) {
  const users = await db.prepare("SELECT email FROM users").all();
  let deleted = 0;
  for (const row of users.results || []) {
    const result = await pruneCommands(db, row.email, { keep });
    deleted += result.deleted;
  }
  return { deleted };
}

export async function claimCommand(db, device, { leaseSeconds = 120 } = {}) {
  const now = nowIso();
  const capability = device.capabilities || "";
  const sql = `
    SELECT c.* FROM commands c
    WHERE c.status = 'queued'
      AND (c.expires_at IS NULL OR c.expires_at > ?)
      AND (c.preferred_device IS NULL OR c.preferred_device = ?)
      AND (
        c.required_capability IS NULL
        OR instr(',' || ? || ',', ',' || c.required_capability || ',') > 0
      )
    ORDER BY c.created_at ASC
    LIMIT 1`;

  let candidate = await db
    .prepare(sql)
    .bind(now, device.id, capability)
    .first();
  if (!candidate) return null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const updated = await db
      .prepare(
        `UPDATE commands
         SET status = 'claimed', claimed_by = ?, lease_until = ?,
             attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND status = 'queued'`
      )
      .bind(device.id, addSeconds(leaseSeconds), now, candidate.id)
      .run();

    if ((updated.meta?.changes || 0) === 1) {
      const row = await db.prepare("SELECT * FROM commands WHERE id = ?").bind(candidate.id).first();
      return publicCommand(row);
    }

    // Another agent claimed it first — try the next candidate.
    candidate = await db
      .prepare(sql)
      .bind(now, device.id, capability)
      .first();
    if (!candidate) return null;
  }
  return null;
}

export async function appendEvents(db, { commandId, deviceId, events }) {
  const row = await db.prepare("SELECT * FROM commands WHERE id = ?").bind(commandId).first();
  if (!row || row.claimed_by !== deviceId) {
    const err = new Error("Command is not claimed by this device");
    err.code = "command_not_claimed";
    throw err;
  }

  const clean = (Array.isArray(events) ? events : [])
    .slice(0, 100)
    .map((event) => ({
      level: ["info", "warn", "error"].includes(event?.level) ? event.level : "info",
      message: String(event?.message ?? "").slice(0, 2000),
    }))
    .filter((event) => event.message);

  if (clean.length === 0) return { nextSeq: null, inserted: 0 };

  const maxRow = await db
    .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM command_events WHERE command_id = ?")
    .bind(commandId)
    .first();
  let seq = Number(maxRow?.maxSeq || 0);

  const statements = clean.map((event) => {
    seq += 1;
    return db
      .prepare(
        `INSERT INTO command_events (command_id, seq, level, message)
         VALUES (?, ?, ?, ?)`
      )
      .bind(commandId, seq, event.level, event.message);
  });

  await db.batch(statements);
  await db
    .prepare("UPDATE commands SET status = 'running', updated_at = ? WHERE id = ? AND status = 'claimed'")
    .bind(nowIso(), commandId)
    .run();

  return { nextSeq: seq, inserted: clean.length };
}

export async function completeCommand(
  db,
  { commandId, deviceId, status, result, error, retryable = false }
) {
  const row = await db.prepare("SELECT * FROM commands WHERE id = ?").bind(commandId).first();
  if (!row) {
    const err = new Error("Command not found");
    err.code = "command_not_found";
    throw err;
  }
  if (TERMINAL.has(row.status)) {
    return { command: publicCommand(row), alreadyFinal: true };
  }
  if (row.claimed_by !== deviceId) {
    const err = new Error("Command is not claimed by this device");
    err.code = "command_not_claimed";
    throw err;
  }

  const allowed = new Set(["ready_for_review", "done", "failed", "needs_login", "cancelled"]);
  if (!allowed.has(status)) {
    const err = new Error("Invalid final status");
    err.code = "invalid_status";
    throw err;
  }

  const now = nowIso();
  const resultJson = result === undefined || result === null ? null : JSON.stringify(result).slice(0, 500_000);
  const errorText = error ? String(error).slice(0, 4000) : null;

  if (status === "needs_login") {
    await db
      .prepare(
        `UPDATE commands SET status = ?, result = ?, error = ?, claimed_by = NULL,
           lease_until = NULL, updated_at = ? WHERE id = ?`
      )
      .bind(status, resultJson, errorText, now, commandId)
      .run();
  } else if (status === "failed" && retryable && row.attempts < row.max_attempts) {
    await db
      .prepare(
        `UPDATE commands SET status = 'queued', error = ?, claimed_by = NULL,
           lease_until = NULL, updated_at = ? WHERE id = ?`
      )
      .bind(errorText, now, commandId)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE commands SET status = ?, result = ?, error = ?,
           claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`
      )
      .bind(status, resultJson, errorText, now, commandId)
      .run();
  }

  const updated = await db.prepare("SELECT * FROM commands WHERE id = ?").bind(commandId).first();
  return { command: publicCommand(updated), alreadyFinal: false };
}

export async function cancelCommand(db, email, commandId) {
  const now = nowIso();
  const result = await db
    .prepare(
      `UPDATE commands SET status = 'cancelled', claimed_by = NULL,
         lease_until = NULL, updated_at = ?
       WHERE id = ? AND user_email = ?
         AND status IN ('queued', 'claimed', 'running', 'needs_login')`
    )
    .bind(now, commandId, email)
    .run();
  if ((result.meta?.changes || 0) === 0) return null;
  return getCommand(db, commandId, { email });
}

export async function expireLeases(db) {
  const now = nowIso();
  const stale = await db
    .prepare(
      `SELECT * FROM commands
       WHERE status IN ('claimed', 'running')
         AND lease_until IS NOT NULL AND lease_until < ?`
    )
    .bind(now)
    .all();

  let requeued = 0;
  let failed = 0;
  const statements = [];
  for (const row of stale.results || []) {
    if (row.attempts < row.max_attempts) {
      statements.push(
        db
          .prepare(
            `UPDATE commands SET status = 'queued', claimed_by = NULL,
               lease_until = NULL, updated_at = ? WHERE id = ?`
          )
          .bind(now, row.id)
      );
      requeued += 1;
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE commands SET status = 'failed', error = 'lease_expired',
               claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`
          )
          .bind(now, row.id)
      );
      failed += 1;
    }
  }

  const expired = await db
    .prepare(
      `SELECT id FROM commands
       WHERE status = 'queued' AND expires_at IS NOT NULL AND expires_at < ?`
    )
    .bind(now)
    .all();
  let expiredCount = 0;
  for (const row of expired.results || []) {
    statements.push(
      db
        .prepare(
          `UPDATE commands SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'queued'`
        )
        .bind(now, row.id)
    );
    expiredCount += 1;
  }

  if (statements.length) await db.batch(statements);
  return { requeued, failed, expired: expiredCount };
}

export async function getCommandEvents(db, commandId, { limit = 100 } = {}) {
  const result = await db
    .prepare(
      `SELECT seq, level, message, created_at FROM command_events
       WHERE command_id = ? ORDER BY seq ASC LIMIT ?`
    )
    .bind(commandId, Math.max(1, Math.min(500, limit)))
    .all();
  return (result.results || []).map((row) => ({
    seq: row.seq,
    level: row.level,
    message: row.message,
    createdAt: row.created_at,
  }));
}

export async function recordScreenshot(
  db,
  { commandId, r2Key = "", dataBase64 = null, contentType, bytes, ttlSeconds = 30 * 24 * 3600 }
) {
  const id = generateScreenshotId();
  await db
    .prepare(
      `INSERT INTO screenshots (id, command_id, r2_key, data_base64, content_type, bytes, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, commandId, r2Key, dataBase64, contentType, bytes, nowIso(), addSeconds(ttlSeconds))
    .run();
  return { id, r2Key };
}

export async function getScreenshot(db, id) {
  return db.prepare("SELECT * FROM screenshots WHERE id = ?").bind(id).first();
}
