/** Ingest jobs/notices, record history, and alert once per new match. */

import { chunk } from "../lib/http.mjs";
import { formatMatchAlert, sendTelegram } from "../lib/notify.mjs";
import { nowIso } from "../lib/time.mjs";
import { limitText, normalizeJob, normalizeJobId, normalizeNotice } from "../lib/validate.mjs";
import { listUsers } from "./users.mjs";

function safeJson(value, max = 200_000) {
  try {
    return JSON.stringify(value).slice(0, max);
  } catch (_) {
    return null;
  }
}

export async function upsertJobs(db, rawJobs, { now = nowIso() } = {}) {
  const jobs = (Array.isArray(rawJobs) ? rawJobs : [])
    .slice(0, 5000)
    .map((raw) => normalizeJob(raw))
    .filter(Boolean);

  let upserted = 0;
  for (const group of chunk(jobs, 50)) {
    const statements = group.map((job) =>
      db
        .prepare(
          `INSERT INTO jobs
            (id, source, source_id, title, organization, category, location,
             apply_url, detail_url, deadline, published_at, is_match, raw_json,
             first_seen, last_seen, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             source = excluded.source,
             source_id = excluded.source_id,
             title = excluded.title,
             organization = excluded.organization,
             category = excluded.category,
             location = excluded.location,
             apply_url = excluded.apply_url,
             detail_url = excluded.detail_url,
             deadline = excluded.deadline,
             published_at = excluded.published_at,
             is_match = excluded.is_match,
             raw_json = excluded.raw_json,
             last_seen = excluded.last_seen,
             updated_at = excluded.updated_at`
        )
        .bind(
          job.id,
          job.source,
          job.sourceId,
          job.title,
          job.organization,
          job.category,
          job.location,
          job.applyUrl,
          job.detailUrl,
          job.deadline,
          job.publishedAt,
          job.isMatch ? 1 : 0,
          safeJson(job.raw),
          job.raw.firstSeenAt || now,
          now,
          now
        )
    );
    if (statements.length) {
      await db.batch(statements);
      upserted += statements.length;
    }
  }

  return { jobs, upserted };
}

export async function upsertNotices(db, rawNotices, { now = nowIso() } = {}) {
  const notices = (Array.isArray(rawNotices) ? rawNotices : [])
    .slice(0, 5000)
    .map((raw) => normalizeNotice(raw))
    .filter(Boolean);

  let upserted = 0;
  for (const group of chunk(notices, 50)) {
    const statements = group.map((notice) =>
      db
        .prepare(
          `INSERT INTO notices
            (id, source, title, url, published_at, is_match, raw_json,
             first_seen, last_seen, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             source = excluded.source,
             title = excluded.title,
             url = excluded.url,
             published_at = excluded.published_at,
             is_match = excluded.is_match,
             raw_json = excluded.raw_json,
             last_seen = excluded.last_seen,
             updated_at = excluded.updated_at`
        )
        .bind(
          notice.id,
          notice.source,
          notice.title,
          notice.url,
          notice.publishedAt,
          notice.isMatch ? 1 : 0,
          safeJson(notice.raw),
          notice.raw.scrapedAt || now,
          now,
          now
        )
    );
    if (statements.length) {
      await db.batch(statements);
      upserted += statements.length;
    }
  }

  return { notices, upserted };
}

export async function recordHistory(db, entries, { now = nowIso() } = {}) {
  const list = (Array.isArray(entries) ? entries : []).slice(0, 200);
  if (!list.length) return 0;
  const statements = list.map((entry) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO scrape_history
          (source, timestamp, duration_seconds, trigger, stats_json, error)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        entry.source || "unknown",
        entry.timestamp || now,
        Number.isFinite(Number(entry.durationSeconds)) ? Number(entry.durationSeconds) : null,
        entry.trigger || "agent",
        safeJson(entry.stats || entry),
        entry.error ? String(entry.error).slice(0, 2000) : null
      )
  );
  await db.batch(statements);
  return statements.length;
}

/**
 * Insert a seen row for every user/job pair. A row that was just inserted is
 * a genuinely new match for that user; notify once and mark notified_at.
 */
export async function alertNewMatches(
  db,
  jobs,
  env,
  { now = nowIso(), notify = true, notifier = sendTelegram } = {}
) {
  const matches = jobs.filter((job) => job.isMatch);
  if (matches.length === 0) return { newMatches: 0, notified: 0 };

  const users = await listUsers(db);
  let newMatches = 0;
  let notified = 0;

  for (const user of users) {
    const fresh = [];
    for (const job of matches) {
      const inserted = await db
        .prepare(
          `INSERT OR IGNORE INTO seen (user_email, job_key, first_seen)
           VALUES (?, ?, ?)`
        )
        .bind(user.email, job.id, now)
        .run();
      if ((inserted.meta?.changes || 0) === 1) {
        fresh.push(job);
      }
    }
    newMatches += fresh.length;
    if (!fresh.length) continue;

    // Backfills seed the seen table without sending a flood of alerts.
    if (!notify) continue;

    const alert = formatMatchAlert(user, fresh);
    const result = await notifier(env, alert);
    if (result.sent) {
      notified += fresh.length;
      for (const job of fresh) {
        await db
          .prepare(
            `UPDATE seen SET notified_at = ? WHERE user_email = ? AND job_key = ?`
          )
          .bind(now, user.email, job.id)
          .run();
      }
    }
  }

  return { newMatches, notified };
}

export async function getOverview(db, email) {
  const [jobs, matched, bb, notices, matchedNotices, seen, last] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM jobs").first(),
    db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE is_match = 1").first(),
    db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE source = 'bb'").first(),
    db.prepare("SELECT COUNT(*) AS n FROM notices").first(),
    db.prepare("SELECT COUNT(*) AS n FROM notices WHERE is_match = 1").first(),
    db.prepare("SELECT COUNT(*) AS n FROM seen WHERE user_email = ?").bind(email).first(),
    db.prepare("SELECT * FROM scrape_history ORDER BY timestamp DESC LIMIT 1").first(),
  ]);

  const lastScrape = last
    ? {
        timestamp: last.timestamp,
        durationSeconds: last.duration_seconds || 0,
        trigger: last.trigger || "agent",
        source: last.source,
        stats: last.stats_json || null,
      }
    : {
        timestamp: new Date().toISOString(),
        durationSeconds: 0,
        trigger: "none-yet",
      };

  return {
    success: true,
    stats: {
      totalJobs: jobs?.n || 0,
      matchedJobs: matched?.n || 0,
      seenCount: seen?.n || 0,
      bbJobs: bb?.n || 0,
      noticesCount: notices?.n || 0,
      matchedNoticesCount: matchedNotices?.n || 0,
      titanStatus: "Ready",
      lastScrape,
      scheduler: {
        enabled: true,
        intervalMinutes: 360,
        nextRun: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
        mode: "Cloudflare Cron + local agents",
      },
    },
  };
}

export async function searchJobs(db, { filter = "matched", search = "", limit = 300 } = {}) {
  const where = [];
  const binds = [];
  if (filter === "matched") where.push("is_match = 1");
  else if (filter === "bb") where.push("source = 'bb'");
  else if (filter === "other") where.push("is_match = 0 AND source != 'bb'");

  const term = String(search || "").trim();
  if (term) {
    where.push("(title LIKE ? OR organization LIKE ? OR category LIKE ? OR raw_json LIKE ?)");
    const like = `%${term}%`;
    binds.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM jobs ${whereSql}`)
    .bind(...binds)
    .first();
  const rows = await db
    .prepare(
      `SELECT id, source, title, organization, category, apply_url, detail_url,
              deadline, is_match, raw_json, first_seen, last_seen
       FROM jobs ${whereSql}
       ORDER BY last_seen DESC
       LIMIT ?`
    )
    .bind(...binds, Math.max(1, Math.min(1000, limit)))
    .all();

  const jobs = (rows.results || []).map((row) => {
    let raw = {};
    try {
      raw = JSON.parse(row.raw_json || "{}");
    } catch (_) {}
    return {
      ...raw,
      id: raw.id || row.id,
      source: raw.source || row.source,
      title: raw.title || row.title,
      category: raw.category || row.category || row.organization,
      applyUrl: raw.applyUrl || row.apply_url,
      pdfUrl: raw.pdfUrl || row.detail_url,
      deadline: raw.deadline || row.deadline,
      isMatch: Boolean(row.is_match),
      firstSeenAt: row.first_seen,
      lastScrapedAt: row.last_seen,
    };
  });

  return {
    success: true,
    jobs,
    total: count?.n || jobs.length,
    page: 1,
  };
}

export async function listNotices(db, { limit = 300 } = {}) {
  const rows = await db
    .prepare(
      `SELECT id, source, title, url, published_at, is_match, raw_json,
              first_seen, last_seen
       FROM notices ORDER BY last_seen DESC LIMIT ?`
    )
    .bind(Math.max(1, Math.min(1000, limit)))
    .all();
  const notices = (rows.results || []).map((row) => {
    let raw = {};
    try {
      raw = JSON.parse(row.raw_json || "{}");
    } catch (_) {}
    return {
      ...raw,
      id: raw.id || row.id,
      source: raw.source || row.source,
      title: raw.title || row.title,
      pdfUrl: raw.pdfUrl || row.url,
      publishDate: raw.publishDate || row.published_at,
      isMatch: Boolean(row.is_match),
      scrapedAt: row.last_seen,
    };
  });
  return { success: true, notices, total: notices.length };
}

export async function getKeywords(db, email) {
  const row = await db
    .prepare("SELECT keywords FROM user_settings WHERE user_email = ?")
    .bind(email)
    .first();
  if (!row?.keywords) return { include: [], exclude: [] };
  try {
    const parsed = JSON.parse(row.keywords);
    return {
      include: Array.isArray(parsed.include) ? parsed.include : [],
      exclude: Array.isArray(parsed.exclude) ? parsed.exclude : [],
    };
  } catch (_) {
    return { include: [], exclude: [] };
  }
}

export async function saveKeywords(db, email, keywords) {
  const clean = {
    include: Array.isArray(keywords?.include)
      ? keywords.include.map((s) => String(s).trim()).filter(Boolean).slice(0, 200)
      : [],
    exclude: Array.isArray(keywords?.exclude)
      ? keywords.exclude.map((s) => String(s).trim()).filter(Boolean).slice(0, 200)
      : [],
  };
  await db
    .prepare(
      `INSERT INTO user_settings (user_email, keywords, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_email) DO UPDATE SET
         keywords = excluded.keywords, updated_at = excluded.updated_at`
    )
    .bind(email, JSON.stringify(clean), new Date().toISOString())
    .run();
  return clean;
}

// ------------------------------------------------------------- applied jobs

function normalizeAppliedJob(raw, { now = nowIso() } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const jobId = limitText(raw.jobId ?? raw.job_id ?? "", 200).trim();
  const title = limitText(raw.title || "", 500).trim();
  if (!jobId && !title) return null;
  const source = limitText(raw.source || "bb", 30).toLowerCase() || "bb";
  const applied = raw.applied === undefined ? true : Boolean(raw.applied);
  const paid = Boolean(raw.paid);
  return {
    id: limitText(raw.id || `applied_${jobId || Date.now()}`, 200),
    jobId,
    source,
    title: title || "Job Post",
    organization: limitText(raw.organization || "", 300) || null,
    rollNo: limitText(raw.rollNo ?? raw.roll_no ?? "", 100) || null,
    trackingNo: limitText(raw.trackingNo ?? raw.tracking_no ?? "", 100) || null,
    appliedDate: limitText(raw.appliedDate ?? raw.applied_date ?? "", 50) || null,
    notes: limitText(raw.notes || "", 4000) || null,
    applied,
    paid,
    paidAt: paid ? limitText(raw.paidAt ?? raw.paid_at ?? "", 50) || null : null,
    createdAt: limitText(raw.createdAt ?? raw.created_at ?? "", 50) || null,
    updatedAt: limitText(raw.updatedAt ?? raw.updated_at ?? "", 50) || now,
    raw,
  };
}

function mapAppliedRow(row) {
  let raw = {};
  try {
    raw = JSON.parse(row.raw_json || "{}");
  } catch (_) {}
  return {
    ...raw,
    id: row.id,
    jobId: row.job_id || raw.jobId || "",
    title: row.title || raw.title || "",
    organization: row.organization || raw.organization || "",
    rollNo: row.roll_no || "",
    trackingNo: row.tracking_no || "",
    appliedDate: row.applied_date || "",
    notes: row.notes || "",
    source: row.source || "bb",
    applied: Boolean(row.applied),
    paid: Boolean(row.paid),
    paidAt: row.paid_at || null,
    createdAt: row.created_at || raw.createdAt || null,
    updatedAt: row.updated_at || null,
  };
}

export async function upsertAppliedJobs(db, rawJobs, { email, now = nowIso() } = {}) {
  const userEmail = String(email || "").trim().toLowerCase();
  if (!userEmail) throw new Error("email is required");
  const jobs = (Array.isArray(rawJobs) ? rawJobs : [])
    .slice(0, 5000)
    .map((raw) => normalizeAppliedJob(raw, { now }))
    .filter(Boolean);

  let upserted = 0;
  for (const group of chunk(jobs, 50)) {
    const statements = group.map((job) =>
      db
        .prepare(
          `INSERT INTO applied_jobs
             (user_email, id, job_id, source, title, organization, roll_no,
              tracking_no, applied_date, notes, applied, paid, paid_at,
              created_at, updated_at, raw_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_email, id) DO UPDATE SET
             job_id = excluded.job_id,
             source = excluded.source,
             title = excluded.title,
             organization = excluded.organization,
             roll_no = excluded.roll_no,
             tracking_no = excluded.tracking_no,
             applied_date = excluded.applied_date,
             notes = excluded.notes,
             applied = excluded.applied,
             paid = excluded.paid,
             paid_at = excluded.paid_at,
             updated_at = excluded.updated_at,
             raw_json = excluded.raw_json`
        )
        .bind(
          userEmail,
          job.id,
          job.jobId,
          job.source,
          job.title,
          job.organization,
          job.rollNo,
          job.trackingNo,
          job.appliedDate,
          job.notes,
          job.applied ? 1 : 0,
          job.paid ? 1 : 0,
          job.paidAt,
          job.createdAt,
          job.updatedAt,
          safeJson(job.raw)
        )
    );
    if (statements.length) {
      await db.batch(statements);
      upserted += statements.length;
    }
  }

  return { jobs, upserted };
}

export async function listAppliedJobs(db, email, { source = "", limit = 500 } = {}) {
  const userEmail = String(email || "").trim().toLowerCase();
  const where = ["user_email = ?"];
  const binds = [userEmail];
  if (source) {
    where.push("source = ?");
    binds.push(String(source));
  }
  const rows = await db
    .prepare(
      `SELECT * FROM applied_jobs
       WHERE ${where.join(" AND ")}
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .bind(...binds, Math.max(1, Math.min(2000, limit)))
    .all();
  const appliedJobs = (rows.results || []).map(mapAppliedRow);
  return { appliedJobs, total: appliedJobs.length };
}

export async function getAppliedJob(db, email, idOrJobId) {
  const userEmail = String(email || "").trim().toLowerCase();
  const key = String(idOrJobId || "").trim();
  if (!userEmail || !key) return null;
  const row = await db
    .prepare(
      `SELECT * FROM applied_jobs
       WHERE user_email = ? AND (id = ? OR job_id = ?)
       LIMIT 1`
    )
    .bind(userEmail, key, key)
    .first();
  return row ? mapAppliedRow(row) : null;
}

export async function saveAppliedJob(db, email, raw, { now = nowIso() } = {}) {
  const { jobs } = await upsertAppliedJobs(db, [raw], { email, now });
  if (!jobs.length) {
    const err = new Error("jobId or title is required");
    err.code = "validation_error";
    err.status = 400;
    throw err;
  }
  return getAppliedJob(db, email, jobs[0].id);
}

export async function updateAppliedJob(
  db,
  email,
  idOrJobId,
  updates = {},
  { now = nowIso() } = {}
) {
  const current = await getAppliedJob(db, email, idOrJobId);
  if (!current) return null;

  const next = { ...current };
  if (updates.applied !== undefined) next.applied = Boolean(updates.applied);
  if (updates.paid !== undefined) {
    next.paid = Boolean(updates.paid);
    next.paidAt = next.paid ? current.paidAt || now : null;
  }
  for (const field of [
    "title",
    "organization",
    "rollNo",
    "trackingNo",
    "appliedDate",
    "notes",
    "source",
  ]) {
    if (updates[field] !== undefined) next[field] = updates[field];
  }
  next.updatedAt = now;
  await upsertAppliedJobs(db, [next], { email, now });
  return getAppliedJob(db, email, current.id);
}

export async function deleteAppliedJob(db, email, idOrJobId) {
  const userEmail = String(email || "").trim().toLowerCase();
  const key = String(idOrJobId || "").trim();
  if (!userEmail || !key) return false;
  const result = await db
    .prepare(
      `DELETE FROM applied_jobs
       WHERE user_email = ? AND (id = ? OR job_id = ?)`
    )
    .bind(userEmail, key, key)
    .run();
  return (result.meta?.changes || 0) > 0;
}

// ----------------------------------------------------------------- seen data

function normalizeSeenJobKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (raw.includes(":")) return limitText(raw, 200);
  const source = raw.startsWith("GJOB")
    ? "teletalk"
    : raw.startsWith("BB-")
      ? "bb"
      : "unknown";
  return normalizeJobId(raw, source);
}

export async function seedSeenJobs(db, email, keys, { now = nowIso() } = {}) {
  const userEmail = String(email || "").trim().toLowerCase();
  if (!userEmail) throw new Error("email is required");
  const unique = Array.from(
    new Set((Array.isArray(keys) ? keys : []).map(normalizeSeenJobKey).filter(Boolean))
  ).slice(0, 5000);
  if (!unique.length) return 0;
  for (const group of chunk(unique, 100)) {
    await db.batch(
      group.map((key) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO seen (user_email, job_key, first_seen)
             VALUES (?, ?, ?)`
          )
          .bind(userEmail, key, now)
      )
    );
  }
  return unique.length;
}

export async function seedSeenNotices(db, email, keys, { now = nowIso() } = {}) {
  const userEmail = String(email || "").trim().toLowerCase();
  if (!userEmail) throw new Error("email is required");
  const unique = Array.from(
    new Set(
      (Array.isArray(keys) ? keys : [])
        .map((key) => limitText(key, 300).trim())
        .filter(Boolean)
    )
  ).slice(0, 5000);
  if (!unique.length) return 0;
  for (const group of chunk(unique, 100)) {
    await db.batch(
      group.map((key) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO seen_notices (user_email, notice_key, first_seen)
             VALUES (?, ?, ?)`
          )
          .bind(userEmail, key, now)
      )
    );
  }
  return unique.length;
}

export async function listSeenJobKeys(db, email, { limit = 5000 } = {}) {
  const rows = await db
    .prepare(
      `SELECT job_key FROM seen WHERE user_email = ? ORDER BY first_seen DESC LIMIT ?`
    )
    .bind(String(email || "").trim().toLowerCase(), Math.max(1, Math.min(10000, limit)))
    .all();
  return (rows.results || []).map((row) => row.job_key);
}

// ---------------------------------------------------------------- settings

export async function getSettings(db, email) {
  const row = await db
    .prepare("SELECT * FROM user_settings WHERE user_email = ?")
    .bind(String(email || "").trim().toLowerCase())
    .first();
  return {
    notifyEmail: row?.notify_email || "",
    autoScan: row ? Boolean(row.auto_scan) : true,
    scanIntervalMinutes: row?.scan_interval_min || 360,
  };
}

export async function saveSettings(db, email, settings = {}, { now = nowIso() } = {}) {
  const userEmail = String(email || "").trim().toLowerCase();
  if (!userEmail) throw new Error("email is required");
  const current = await getSettings(db, userEmail);
  const next = {
    notifyEmail:
      settings.notifyEmail !== undefined
        ? limitText(settings.notifyEmail, 200)
        : current.notifyEmail,
    autoScan:
      settings.autoScan !== undefined
        ? Boolean(settings.autoScan)
        : settings.autoScrapeEnabled !== undefined
          ? Boolean(settings.autoScrapeEnabled)
          : current.autoScan,
    scanIntervalMinutes:
      settings.scanIntervalMinutes !== undefined
        ? Number(settings.scanIntervalMinutes)
        : settings.autoScrapeIntervalMinutes !== undefined
          ? Number(settings.autoScrapeIntervalMinutes)
          : current.scanIntervalMinutes,
  };

  await db
    .prepare(
      `INSERT INTO user_settings
         (user_email, keywords, notify_email, auto_scan, scan_interval_min, updated_at)
       VALUES (?, '{}', ?, ?, ?, ?)
       ON CONFLICT(user_email) DO UPDATE SET
         notify_email = excluded.notify_email,
         auto_scan = excluded.auto_scan,
         scan_interval_min = excluded.scan_interval_min,
         updated_at = excluded.updated_at`
    )
    .bind(
      userEmail,
      next.notifyEmail || null,
      next.autoScan ? 1 : 0,
      Math.max(0, Math.min(10080, Math.round(Number(next.scanIntervalMinutes) || 360))),
      now
    )
    .run();

  return next;
}
