-- D1 schema for the Cloudflare control plane + local agent architecture.
-- Apply with:
--   npx wrangler d1 migrations apply job-automation --remote

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  email       TEXT PRIMARY KEY,
  name        TEXT,
  picture     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS devices (
  id            TEXT PRIMARY KEY,
  user_email    TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  platform      TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  priority      INTEGER NOT NULL DEFAULT 100,
  capabilities  TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'offline',
  last_seen     TEXT,
  agent_version TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_devices_route
  ON devices(user_email, status, priority);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash   TEXT PRIMARY KEY,
  user_email  TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_pairing_user
  ON pairing_codes(user_email, created_at);

CREATE TABLE IF NOT EXISTS commands (
  id                  TEXT PRIMARY KEY,
  user_email          TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  type                TEXT NOT NULL,
  payload             TEXT NOT NULL DEFAULT '{}',
  required_capability TEXT,
  status              TEXT NOT NULL DEFAULT 'queued',
  preferred_device    TEXT,
  claimed_by          TEXT,
  lease_until         TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  max_attempts        INTEGER NOT NULL DEFAULT 3,
  idempotency_key     TEXT,
  result              TEXT,
  error               TEXT,
  expires_at          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_commands_idem
  ON commands(user_email, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_commands_queue
  ON commands(status, preferred_device, created_at);
CREATE INDEX IF NOT EXISTS idx_commands_user
  ON commands(user_email, created_at DESC);

CREATE TABLE IF NOT EXISTS command_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id  TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  level       TEXT NOT NULL DEFAULT 'info',
  message     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_seq
  ON command_events(command_id, seq);

CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  source_id    TEXT,
  title        TEXT NOT NULL,
  organization TEXT,
  category     TEXT,
  location     TEXT,
  apply_url    TEXT,
  detail_url   TEXT,
  deadline     TEXT,
  published_at TEXT,
  is_match     INTEGER NOT NULL DEFAULT 0,
  raw_json     TEXT,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_match
  ON jobs(is_match, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_source
  ON jobs(source, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_deadline
  ON jobs(deadline);

CREATE TABLE IF NOT EXISTS notices (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL DEFAULT 'bb',
  title        TEXT NOT NULL,
  url          TEXT,
  published_at TEXT,
  is_match     INTEGER NOT NULL DEFAULT 0,
  raw_json     TEXT,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_source
  ON notices(source, last_seen DESC);

CREATE TABLE IF NOT EXISTS scrape_history (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  source           TEXT,
  timestamp        TEXT NOT NULL,
  duration_seconds INTEGER,
  trigger          TEXT,
  stats_json       TEXT,
  error            TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_time
  ON scrape_history(timestamp DESC);

CREATE TABLE IF NOT EXISTS seen (
  user_email  TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  job_key     TEXT NOT NULL,
  first_seen  TEXT NOT NULL,
  notified_at TEXT,
  PRIMARY KEY (user_email, job_key)
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_email        TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
  keywords          TEXT NOT NULL DEFAULT '{}',
  notify_email      TEXT,
  auto_scan         INTEGER NOT NULL DEFAULT 1,
  scan_interval_min INTEGER NOT NULL DEFAULT 360,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  user_email  TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
  data_enc    TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS screenshots (
  id           TEXT PRIMARY KEY,
  command_id   TEXT NOT NULL REFERENCES commands(id) ON DELETE CASCADE,
  r2_key       TEXT NOT NULL,
  content_type TEXT,
  bytes        INTEGER,
  created_at   TEXT NOT NULL,
  expires_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_screenshots_command
  ON screenshots(command_id);

CREATE TABLE IF NOT EXISTS sync_state (
  device_id   TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  cursor      TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT,
  device_id  TEXT,
  action     TEXT NOT NULL,
  detail     TEXT,
  ip         TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_time
  ON audit_log(created_at DESC);
