# Cloudflare Control Plane + Local Execution Agents

**Status:** Proposed
**Date:** 2026-11-10
**Repo:** `Ettekhar/job-automation`
**Related:** `docs/home-server-update.md`, `worker.js`, `server.mjs`, `scripts/bb-local-run.ps1`

---

## 1. Summary

Move the system from "several machines pushing JSON files to git" to a
hub-and-spoke model:

- **Cloudflare is the control plane and the source of truth.**
  It hosts the dashboard, login, API, command queue, and database.
- **Local agents do the browser work.**
  A small Node/Playwright service runs on the home server, the Windows PC, or
  (in a limited way) an Android phone. It connects **outbound** to Cloudflare,
  claims work, executes it on a real residential IP, and posts the result back.
- **Every device reads the same data.**
  The phone, laptop, and PC all see the same jobs, application status, and
  screenshots because they read the same D1 database.

This removes the current git-as-database design (and its rebase conflicts),
and gives the phone a usable fallback when the server/PC is offline.

### Why the PC must call Cloudflare, not the other way around

A home PC is behind NAT and has no public address. Cloudflare cannot open a
connection into it. The agent therefore makes only **outbound HTTPS** requests:

```
agent  ──HTTPS──►  Cloudflare Worker  ──►  D1 / R2
```

No port forwarding, no static IP, no Cloudflare Tunnel required, and nothing
in the home network is exposed to the internet.

---

## 2. Goals

1. One dashboard URL usable from PC, laptop, and Android phone.
2. Scans and application form filling run on a Bangladeshi residential IP.
3. Device priority:
   - home server (always on) first,
   - Windows PC second,
   - Android phone as an assisted fallback.
4. Central data: jobs, notices, seen list, command status, screenshots.
5. Stay inside Cloudflare's free plan for normal single-user usage.
6. Human approval before an application is submitted.
7. No portal passwords or browser cookies stored in Cloudflare.

## 3. Non-goals

- Fully unattended headless automation on Android. It is unreliable and is not
  the recommended fallback.
- Storing Teletalk/BB portal passwords in the cloud.
- Auto-submitting applications without an explicit confirmation step.
- Multi-tenant SaaS. The schema allows it later, but v1 is single-user.

---

## 4. Current state

| Piece | Where | What it does today |
|---|---|---|
| `worker.js` + `src/app.mjs` | Cloudflare Worker (live at `job-automation.taion16240.workers.dev`) | Password/Google login, control-plane API, D1-backed dashboard, device pairing, command queue, ingest/snapshot sync |
| `server.mjs` | Local PC / home server | Express dashboard, Playwright autofill, live logs |
| `scripts/bb-local-run.ps1` | Windows Task Scheduler | Scans BB every 6 hours, commits and pushes data to git |
| `.github/workflows/check-jobs.yml` | GitHub Actions | Scans Teletalk every 6 hours, commits and pushes data |
| `data/*.json` + `public/data/*` | Git | The de-facto database |
| Home server (`server-live`) | Docker | View/apply station; pulls git every 3 hours |

Pain points this design fixes:

- Data is duplicated through git and can conflict on every push.
- Two schedulers can send the same alert twice.
- Cloudflare cannot scan BB/Teletalk directly (IP/CAPTCHA blocks).
- The phone has no way to trigger or follow a local autofill.
- The current `AUTOFILL_RELAY_URL` is a one-way call to one fixed server.

The control plane is now deployed. Every local store (jobs, notices, scrape
history, applied/paid records, seen lists, keywords, settings) is pushed to D1
with `npm run sync:d1`. The local dashboard auto-pushes changed files every 5
minutes, and agents pull the cloud snapshot on startup and every 30 minutes.

---

## 5. Target architecture

```
        Phone / laptop / PC browser
                    │ HTTPS
                    ▼
   ┌──────────────────────────────────────────────┐
   │  CLOUDFLARE WORKER  (free plan)              │
   │                                              │
   │  • Google login + session cookie             │
   │  • Dashboard + search                        │
   │  • Command queue                             │
   │  • D1: jobs, devices, commands, seen         │
   │  • R2: screenshots, nightly exports          │
   │  • Cron: schedule scans, expire leases       │
   └───────────────┬──────────────────────────────┘
                   │  outbound poll / heartbeat
                   │  (no inbound ports)
                   ▼
   ┌──────────────────────────────────────────────┐
   │  LOCAL AGENT  (Node 20 + Playwright)         │
   │                                              │
   │  • home server  (priority 10, always on)     │
   │  • Windows PC   (priority 20, BB + headed)   │
   │  • Android      (priority 90, assisted only) │
   │                                              │
   │  • claims commands                           │
   │  • drives real Chromium on a BD IP           │
   │  • posts logs, results, screenshots          │
   └───────────────┬──────────────────────────────┘
                   ▼
        Teletalk / BB e-recruitment portal
```

Side paths:

- **GitHub Actions → Worker API**: the existing Teletalk cron can keep running
  independently and post results to `POST /api/ingest/jobs` instead of
  committing to git.
- **Phone PWA**: reads the same D1 data; for apply it queues `apply.prepare`
  and the paired PC fills the form. The phone never downloads or stores the
  profile.
- **Git**: code only, plus an optional nightly JSON export for backup.

---

## 6. Components

### 6.1 Cloudflare Worker

One Worker serves both the API and the static dashboard (the current
`wrangler.toml` already uses `[assets]`). Keep it that way.

Responsibilities:

- Google OAuth callback and session cookie (already implemented).
- User APIs: jobs, notices, keywords, profile, devices, commands.
- Agent APIs: register, heartbeat, claim, events, result, screenshot.
- Cron: enqueue scheduled scans, release expired leases, check agent health.
- Optional: serve `/data/*.json` dynamically from D1 so the existing
  `app.js` fallback paths stay fresh.

### 6.2 D1 database

D1 is the single source of truth for:

- jobs and BB notices,
- per-user seen list and keywords,
- devices and their online status,
- commands and command events,
- encrypted profile,
- screenshot metadata.

### 6.3 R2 bucket

- Application screenshots (`screenshots/<commandId>/<timestamp>.jpg`).
- Nightly JSON snapshots for backup.
- Private only; the Worker streams objects after session auth.

### 6.4 Local agent

A Node 20 process with Playwright. It:

- registers once with a pairing code,
- polls every 5-10 seconds,
- claims one command at a time,
- runs the matching executor,
- posts progress, result, and screenshot,
- survives network drops and restarts.

The agent is the replacement for both `scripts/bb-local-run.ps1` and the
autofill part of `server.mjs`. It can reuse the existing scraper and
`scripts/lib/autofillCore.mjs` code.

### 6.5 Android PWA

The phone is not a headless Playwright worker. It is:

- an installable dashboard with cached data,
- a command viewer,
- an **assisted apply** tool: open the portal, run a fill script in the phone
  browser, then confirm the result.

See section 12 for the browser options and limitations.

### 6.6 GitHub Actions

Keep the Teletalk workflow as an independent fallback. Change its final step
from "commit data to git" to:

```
POST https://<worker>/api/ingest/jobs
Authorization: Bearer <INGEST_TOKEN>
```

The Worker upserts and computes new matches, so alerts are sent once.

### 6.7 Git

- Code, docs, and infrastructure only.
- Optional nightly export of D1 data to `data/*.json` and/or R2 for history.
- No more per-scan data commits, no more rebase conflicts.

---

## 7. Device priority and routing

Each device has a numeric `priority` (lower wins) and a capability list.

| Priority | Device | Capabilities | Notes |
|---:|---|---|---|
| 10 | Home server | `playwright,headless,bb,teletalk` | Always on; best default |
| 20 | Windows PC | `playwright,headed,bb,teletalk` | Headed login; BD residential IP |
| 50 | Old Android + Termux | `http` (optional) | No Playwright; limited |
| 90 | Android PWA | `android-browser` | Assisted fill only |

Routing rules:

1. An explicit `preferredDevice` on the command always wins.
2. Otherwise pick the online device with the lowest priority that has the
   command's `requiredCapability`.
3. If no device is online, leave the command `queued`.
4. When an agent reconnects, it claims the oldest eligible queued command.
5. Apply commands expire after 24 hours; scan commands after 6 hours, unless
   `catchUp: true`.

Priority is configurable in the Devices page, so the user can make the PC
primary and the home server secondary if preferred.

---

## 8. End-to-end flows

### 8.1 Login

- Dashboard login: Google OAuth in the Worker (existing).
- Portal login: performed only on the device that runs the browser.
  - PC/home server: `portal.login` command opens a headed Chromium, the user
    logs in, and the Playwright storage state is saved locally
    (`agent/state/teletalk.json`, `agent/state/bb.json`).
  - Phone: the user logs in normally in the phone browser; nothing is synced.
- If a portal session expires during `apply.prepare`, the agent returns
  `needs_login`; the dashboard shows a "Log in on the PC" action.

Optional later: transfer an encrypted Playwright storage state from the PC to
the headless home server. Default is **off**.

### 8.2 Search

Search is a pure database query against D1. It does not need the PC to be
online.

- `/api/jobs?q=...&filter=matched|bb|all`
- Results include title, organization, deadline, match flag, apply URL, and
  last-seen time.
- The dashboard keeps the existing `/data/*.json` fallback for when the API is
  unreachable. The Worker can also serve those paths from D1 (recommended) so
  they are not stale.

### 8.3 Apply

1. User taps **Apply** on any device.
2. Worker creates `apply.prepare` with an idempotency key
   (`apply:<jobId>:<yyyy-mm-dd>`).
3. Router picks an online agent (home server → PC → phone).
4. Agent claims the command, fills the form with Playwright, captures a
   screenshot, and **stops before submit**.
5. Agent posts `ready_for_review` and the screenshot.
6. All devices show the live log and screenshot.
7. The user reviews and submits manually in the portal. If the user wants the
   agent to click submit later, that is a separate `apply.submit` command that
   requires an explicit confirmation code.

### 8.4 Scheduled scan

- Cloudflare Cron at `45 23,5,11,17 * * *` UTC
  (= 05:45, 11:45, 17:45, 23:45 Asia/Dhaka) enqueues `scan.bb`.
- Cron at `0 0,6,12,18 * * *` UTC can enqueue `scan.teletalk`, or GitHub
  Actions can continue to handle Teletalk and post to `/api/ingest/jobs`.
- If no agent is online, the command waits. When the PC/server comes back, it
  runs; no scan is silently lost.
- The agent runs with `JOB_ALERTS_DISABLED=1`; the Worker sends alerts after
  ingest, using the central `seen` table.

### 8.5 Offline and fallback

```
PC/server offline?
  ├─ command stays queued
  ├─ dashboard shows "No agent online — last seen 12:40"
  ├─ Telegram/ntfy alert after 15 minutes
  └─ phone offers "Run on this phone"
        ├─ open portal in phone browser
        ├─ run fill userscript/bookmarklet
        └─ user marks command done / uploads screenshot
```

When the PC returns, queued scans run automatically. The phone fallback is
assisted, not headless, which is the only reliable option on Android without
root.

### 8.6 Alerts

- One sender: the Worker (or a `notify.email` command to a local agent).
- After ingest, for each new `(user_email, job_key)`:
  - insert into `seen`,
  - send Telegram (free, recommended) and/or Resend email,
  - optionally queue an SMTP send on the local agent if SMTP credentials must
    stay on the PC.
- Rate-limit and batch alerts; never alert for jobs already in `seen`.

---

## 9. Command protocol

### 9.1 Command types

| Type | Required capability | Payload (example) | Result |
|---|---|---|---|
| `scan.bb` | `playwright` + `bb` | `{ "notify": false }` | `{ jobs, notices, history }` |
| `scan.teletalk` | `playwright` + `teletalk` | `{}` | `{ jobs, history }` |
| `portal.login` | `headed` | `{ "portal": "teletalk" }` | `{ hasSession: true }` |
| `apply.prepare` | `playwright` | `{ jobId, url, postTitle }` | `{ filledFields, screenshotId, readyForReview: true }` |
| `apply.submit` | `playwright` + `confirm` | `{ jobId, confirmationCode }` | `{ submitted: true }` |
| `apply.manual` | `android-browser` | `{ jobId, url, postTitle }` | `{ filledByUser: true }` |
| `health.ping` | any | `{}` | `{ ok: true, version }` |

### 9.2 Lifecycle

```
queued ──claim──► claimed ──start──► running
                                      │
                    ┌─────────────────┼──────────────────┐
                    ▼                 ▼                  ▼
             ready_for_review     needs_login          failed
                    │                 │                  │
                    ▼                 ▼                  ▼
                  done          queued (after login)   retry/queued
```

Additional terminal states: `cancelled`, `expired`.

### 9.3 Lease, retry, idempotency

- Claim sets `lease_until = now + 120s`; heartbeat extends it.
- A cron sweeper every 5 minutes:
  - requeues commands whose lease expired and `attempts < max_attempts`,
  - fails the rest with a clear error.
- `attempts` increments on each claim.
- Creating a command with the same `(user_email, idempotency_key)` returns the
  existing command instead of creating a duplicate.
- Posting a result for an already-terminal command returns the stored result
  (safe to retry).
- Ingest upserts by stable job ID (`bb:<id>`, `teletalk:<GJOB id>`).

---

## 10. Data model (D1)

```sql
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
  platform      TEXT NOT NULL,              -- windows | linux | android | ios
  token_hash    TEXT NOT NULL UNIQUE,       -- sha256(agent token)
  priority      INTEGER NOT NULL DEFAULT 100,
  capabilities  TEXT NOT NULL DEFAULT '',   -- comma list: playwright,bb,headed
  status        TEXT NOT NULL DEFAULT 'offline', -- online | offline | revoked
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
  id           TEXT PRIMARY KEY,            -- bb:12345 | teletalk:GJOB123
  source       TEXT NOT NULL,               -- bb | teletalk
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

CREATE TABLE IF NOT EXISTS seen (
  user_email  TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  job_key     TEXT NOT NULL,
  first_seen  TEXT NOT NULL,
  notified_at TEXT,
  PRIMARY KEY (user_email, job_key)
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_email        TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
  keywords          TEXT NOT NULL DEFAULT '{}', -- JSON { include: [], exclude: [] }
  notify_email      TEXT,
  auto_scan         INTEGER NOT NULL DEFAULT 1,
  scan_interval_min INTEGER NOT NULL DEFAULT 360,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  user_email  TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
  data_enc    TEXT NOT NULL,               -- AES-GCM ciphertext, base64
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
```

### 10.1 Atomic claim query

```sql
UPDATE commands
SET status       = 'claimed',
    claimed_by   = ?1,
    lease_until  = strftime('%Y-%m-%dT%H:%M:%fZ','now','+120 seconds'),
    attempts     = attempts + 1,
    updated_at   = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id = (
  SELECT c.id
  FROM commands c
  JOIN devices d ON d.id = ?1
  WHERE c.status = 'queued'
    AND (c.preferred_device IS NULL OR c.preferred_device = d.id)
    AND (c.expires_at IS NULL OR c.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    AND (
      c.required_capability IS NULL
      OR instr(',' || d.capabilities || ',', ',' || c.required_capability || ',') > 0
    )
  ORDER BY c.created_at
  LIMIT 1
)
RETURNING *;
```

If a D1 version does not support `RETURNING`, wrap the select + update in a
batch and retry on conflict.

---

## 11. API

### 11.1 User session APIs (cookie auth)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/devices/pair-code` | Create a 6-digit pairing code (10 min) |
| `GET` | `/api/devices` | List devices, status, priority |
| `PATCH` | `/api/devices/:id` | Rename, change priority, revoke |
| `POST` | `/api/commands` | Create scan/apply command |
| `GET` | `/api/commands/:id` | Status + recent events |
| `POST` | `/api/commands/:id/cancel` | Cancel a queued/running command |
| `GET` | `/api/screenshots/:id` | Stream a private R2 screenshot |
| `GET` | `/api/jobs` | Search D1 jobs |
| `GET` | `/api/overview` | Dashboard stats |
| `GET` | `/api/bb/notices` | BB notices |

### 11.2 Agent APIs (Bearer token)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/agent/register` | Exchange pairing code for a device token |
| `POST` | `/api/agent/heartbeat` | Online status + lease extension |
| `POST` | `/api/agent/claim` | Atomically claim one command |
| `POST` | `/api/agent/commands/:id/events` | Append log lines (batched) |
| `POST` | `/api/agent/commands/:id/result` | Final result |
| `PUT` | `/api/agent/commands/:id/screenshot` | Binary JPEG upload |
| `GET` | `/api/sync` | Delta of keywords/profile/settings since a cursor |

### 11.3 Ingest API (service token)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/ingest/jobs` | GitHub Actions / external scanner pushes jobs |
| `POST` | `/api/ingest/notices` | BB notices |

### 11.4 Example: create an apply command

```http
POST /api/commands
Content-Type: application/json
Cookie: __session=...

{
  "type": "apply.prepare",
  "payload": {
    "jobId": "bb:12345",
    "url": "https://erecruitment.bb.org.bd/onlineapp/...",
    "postTitle": "Assistant Director"
  },
  "prefer": "auto",
  "idempotencyKey": "apply:bb:12345:2026-11-10"
}
```

```json
{
  "success": true,
  "command": {
    "id": "cmd_01J...",
    "status": "queued",
    "type": "apply.prepare",
    "createdAt": "2026-11-10T04:12:00.000Z"
  }
}
```

### 11.5 Example: agent claim response

```json
{
  "command": {
    "id": "cmd_01J...",
    "type": "apply.prepare",
    "payload": { "jobId": "bb:12345", "url": "https://...", "postTitle": "Assistant Director" },
    "leaseUntil": "2026-11-10T04:14:00.000Z",
    "attempt": 1
  }
}
```

No command available:

```json
{ "command": null, "pollAfterMs": 8000 }
```

---

## 12. Local agent design

### 12.1 Layout

```
agent/
  agent.mjs                 # register, heartbeat, poll, dispatch
  config.mjs                # load/save config, token storage
  api.mjs                   # fetch wrapper with retry + timeout
  executors/
    scan.mjs                # wraps scripts/lib/scraperCore.mjs or spawns scrape.mjs
    autofill.mjs            # wraps scripts/lib/autofillCore.mjs
    login.mjs               # headed portal login, saves storageState
    ping.mjs
  state/
    teletalk.json           # Playwright storageState (local only, gitignored)
    bb.json
  logs/
    agent.log
  install-windows-task.ps1
  job-agent.service         # systemd unit for the home server
```

### 12.2 Config

`agent/config.json` (never committed):

```json
{
  "workerUrl": "https://job-automation.<account>.workers.dev",
  "deviceId": "dev_01J...",
  "token": "agt_...",
  "name": "Home PC",
  "priority": 20,
  "capabilities": ["playwright", "headed", "bb", "teletalk"],
  "pollMs": 8000,
  "concurrency": 1,
  "headless": true
}
```

Storage:

- Linux: `~/.config/job-agent/config.json`, `chmod 600`.
- Windows: `%APPDATA%\job-agent\config.json`, ACL limited to the user.
- Token is a random 32-byte value; only its SHA-256 hash is stored in D1.
- Never put the token in git, logs, or screenshots.

### 12.3 Pairing

1. Logged-in user opens **Devices → Add device**, gets a 6-digit code.
2. On the PC/server:

   ```bash
   npm run agent:pair -- --url https://job-automation.<account>.workers.dev \
     --code 123456 --name "Home PC" --priority 20
   ```

3. Agent calls `/api/agent/register`, receives `deviceId` + `token` once.
4. Pairing code is marked used; it cannot be reused.

### 12.4 Main loop

```js
while (true) {
  await heartbeat();                    // every 30s
  const cmd = await claim();            // every 8s when idle
  if (!cmd) continue;

  const lease = setInterval(() => heartbeat(cmd.id), 30_000);
  try {
    const result = await execute(cmd);  // dispatch by cmd.type
    await postResult(cmd.id, result);
  } catch (err) {
    await postResult(cmd.id, { status: "failed", error: err.message });
  } finally {
    clearInterval(lease);
  }
}
```

Rules:

- One command at a time by default. Apply commands must never run concurrently.
- Exponential backoff on network errors (1s → 2s → 4s … max 60s).
- On startup, resume any local command marked `running` by re-posting its
  result (idempotent) or marking it failed if unrecoverable.
- Log rotation: 5 MB × 3 files.

### 12.5 Executors

**`scan`**

- Phase 1: spawn the existing scraper with alerts disabled, then read the
  resulting JSON files and post them:

  ```bash
  JOB_ALERTS_DISABLED=1 node scripts/scrape.mjs --bb-only
  ```

  Post `data/bb-notices.json`, BB rows from `data/jobs.json`, and
  `data/scrape-history.json` to `/api/ingest/*` (or return them as the command
  result).

- Phase 2: refactor `runScraper` to accept a storage/report adapter so the
  agent can run it in-process and streams progress events directly.

**`autofill`**

- Import `runAutofillPipeline` from `scripts/lib/autofillCore.mjs`.
- Launch `chromium.launchPersistentContext(profileDir, { headless })`.
- Fill, screenshot, close.
- **Never call `findAndClickSubmit`** in `apply.prepare`.
- `apply.submit` is a separate, explicit command with a confirmation code.

**`login`**

- Launch headed Chromium (PC only), navigate to the portal, wait for the user
  to finish, then save `storageState` locally. No credentials leave the device.

### 12.6 Running as a service

Windows (Task Scheduler at logon, restart on failure):

```powershell
$action = New-ScheduledTaskAction -Execute "node" `
  -Argument '"C:\Users\toufi_qicjadj\job-automation\agent\agent.mjs"'
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "Job Agent" -Action $action -Trigger $trigger `
  -Settings (New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1))
```

Linux (home server):

```ini
[Unit]
Description=Job Automation Agent
After=network-online.target

[Service]
WorkingDirectory=/opt/job-automation
ExecStart=/usr/bin/node agent/agent.mjs
Restart=always
RestartSec=5
EnvironmentFile=/opt/job-automation/agent/.env

[Install]
WantedBy=multi-user.target
```

The existing `server-live` Docker deployment can run the agent in the same
container, or as a second service. Reuse its proven headless autofill.

---

## 13. Android fallback (second priority)

Android is the chosen phone platform. The reliable fallback is **PWA +
in-browser fill**, not headless Playwright.

### 13.1 PWA

Add:

```
public/manifest.webmanifest
public/sw.js
public/icons/...
```

Behavior:

- Installable from Chrome.
- Service worker caches the dashboard shell and the last `/api/overview`,
  `/api/jobs` snapshot for offline viewing.
- Shows device status: "Home PC offline — last seen 12:40".
- "Run on this phone" button on an `apply.manual` command.

### 13.2 Assisted fill flow

1. PC/server offline; command is queued.
2. Phone opens the PWA → job card → **Run on this phone**.
3. PWA shows:
   - **Open application** (opens the portal in the phone browser),
   - **Copy fill script** (generated from the profile stored on the phone),
   - step-by-step instructions.
4. User runs the fill script in the portal tab.
5. User returns to the PWA and taps **Filled — mark for review** (or uploads a
   screenshot).
6. Command becomes `ready_for_review`, visible on all devices.

### 13.3 Browser options on Android

| Browser | Support | Recommendation |
|---|---|---|
| **Kiwi Browser** | Chromium + Chrome extensions (Tampermonkey) | Best for repeat use |
| **Firefox for Android** | Tampermonkey / bookmarklets | Good alternative |
| **Chrome for Android** | No extensions; `javascript:` URLs in the address bar are blocked | Not reliable for bookmarklets |
| **Samsung Internet** | Bookmarklets partially supported | Test before relying |

Autofill no longer uses a userscript or bookmarklet: both would embed the
complete profile in the phone browser. The phone queues `apply.prepare`; the
paired PC loads the encrypted profile from D1 and fills the form.

### 13.4 What the phone cannot do

- Run Playwright/Chromium headless reliably in the background.
- Inject JavaScript into another site from the PWA (same-origin policy).
- Keep a long-running process alive when the screen is off (Android kills it).

### 13.5 Optional Android agent (Termux)

For advanced users only:

```bash
pkg install nodejs
node agent/agent.mjs --capabilities http --priority 50
```

This can handle `health.ping` and simple HTTP ingest, but **not** BB/Teletalk
browser automation. Treat it as an experiment, not the primary fallback.

---

## 14. Cloudflare deployment and free-tier budget

### 14.1 `wrangler.toml` additions

```toml
name = "job-automation"
main = "worker.js"
compatibility_date = "2024-09-01"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api/*"]   # never serve stale public/api/*.json

[[d1_databases]]
binding = "DB"
database_name = "job-automation-db"
database_id = "64c63a31-12db-4dce-8220-7cbdd8a14cce"

# R2 is optional; leave commented until the bucket is enabled.
# [[r2_buckets]]
# binding = "BUCKET"
# bucket_name = "job-automation"

[triggers]
crons = [
  "45 23,5,11,17 * * *",  # BB scans: 05:45, 11:45, 17:45, 23:45 Dhaka
  "0 0,6,12,18 * * *",    # Teletalk scans (or leave to GitHub Actions)
  "*/5 * * * *"           # lease sweeper + agent health
]
```

Commands:

```bash
npx wrangler d1 migrations apply job-automation-db --remote
npx wrangler deploy
```

If the database does not exist yet, create it first and paste the returned
UUID into `wrangler.toml`:

```bash
npx wrangler d1 create job-automation-db
```

Secrets:

```bash
npx wrangler secret put AUTH_SECRET
npx wrangler secret put DASHBOARD_USER
npx wrangler secret put DASHBOARD_PASS
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put PROFILE_ENC_KEY      # 32 random bytes, base64
npx wrangler secret put INGEST_TOKEN         # for GitHub Actions + local sync
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

`ALLOWED_EMAILS` is a `[vars]` entry in `wrangler.toml`.

### 14.2 Free-tier budget (verify current limits)

| Service | Free-plan allowance (approx.) | This design |
|---|---|---|
| Workers | 100k requests/day | 2 agents × 8s poll ≈ 21.6k/day; UI on demand |
| D1 | 5 GB, 5M reads/day, 100k writes/day | ~1k jobs; scans write hundreds of rows |
| R2 | 10 GB, no egress fees | Screenshots ~200 KB; 30-day lifecycle |
| Cron Triggers | Included | 4 scans/day + 288 lease checks/day |
| Workers AI | Daily free allocation | Not required |
| Browser Rendering | Plan-dependent; blocked by some portals | Not required for v1 |

Use 8-10 second polling. If request volume becomes a concern, add a
long-poll (25s) or a Durable Object WebSocket later. Avoid paid Queues.

### 14.3 Screenshot lifecycle

- R2 key: `screenshots/<commandId>/<timestamp>.jpg`.
- R2 lifecycle rule: delete after 30 days.
- UI fetches through the Worker, never a public bucket URL.
- Optional: allow the user to pin/download a screenshot before expiry.

### 14.4 Local → Cloud full data sync

The local dashboard is the producer; D1 is the shared read model. Every store
is pushed with an idempotent snapshot:

```bash
npm run sync:d1                 # push all stores
npm run sync:d1 -- --dry-run    # print counts only
npm run sync:d1 -- --notify     # also alert on new matches
```

Configure the local `.env`:

```env
WORKER_URL=https://job-automation.taion16240.workers.dev
INGEST_TOKEN=<same value as the Worker secret>
OWNER_EMAIL=taion16240@gmail.com
CLOUD_SYNC_INTERVAL_MINUTES=5
```

What is pushed: `data/jobs.json`, `data/bb-notices.json`,
`data/scrape-history.json`, `data/applied-jobs.json`, `data/seen-jobs.json`,
`data/seen-notices.json`, `config/keywords.json`, and settings (including
`NOTIFY_EMAIL`).

Automatic behavior:

- `server.mjs` pushes once at startup and then every 5 minutes, but only when
  one of the watched files changed.
- The agent calls `GET /api/agent/sync` at startup and every 30 minutes while
  online. The response includes keywords, profile, applied/paid records and
  settings, so a device that was offline catches up on reconnect.
- The `0 0,6,12,18 * * *` and `45 23,5,11,17 * * *` crons queue `scan.*`
  commands for every user. A device claims the next queued command when it
  comes online, so no inbound connection is needed.

Cloud endpoints added for this flow:

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/ingest/snapshot` | `INGEST_TOKEN` | Push jobs/notices/history/applied/seen/keywords/settings |
| `GET/POST /api/applied-jobs` | session | My Applications list + save |
| `PATCH/DELETE /api/applied-jobs/:id` | session | Mark applied/paid, edit, delete |
| `GET/POST /api/settings` | session | Cloud settings |
| `POST /api/auth/login` | none | Password login (`DASHBOARD_USER`/`DASHBOARD_PASS`) |
| `GET /api/agent/sync` | device token | Pull keywords/profile/applied/settings on connect |

### 14.5 Local PC bridge (run on the browser's machine)

The hosted dashboard can run Playwright on the exact PC the user is browsing
from, without pairing a device first:

- On load, and again when Scrape/Autofill is clicked, the page probes
  `http://127.0.0.1:3000/api/bridge/ping`.
- When the bridge answers, **Scrape Now**, **Dry Run**, **Sync BB Now** and the
  per-job **Autofill** button run on that machine and stream logs back into the
  dashboard terminal. Cloudflare cron + paired agents remain the fallback.
- When the bridge is missing, the page shows a one-time installer:
  `public/downloads/install-local-helper.ps1` (installs Node.js if needed,
  fetches dependencies, installs Playwright Chromium, starts the server).

Security:

- The bridge accepts only the configured control-plane origin (`WORKER_URL`)
  plus loopback. Optionally set `LOCAL_BRIDGE_TOKEN` to also require
  `X-Bridge-Token`.
- Chrome/Edge may show a one-time "wants to connect to a device on your local
  network" prompt; choose **Allow**. Firefox generally allows loopback without a
  prompt. If the browser blocks loopback, the dashboard falls back to the
  command queue for paired agents.

Local endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /api/bridge/ping` | Presence + capabilities (no token) |
| `POST /api/bridge/scrape` | Start Teletalk scrape |
| `POST /api/bridge/bb/scrape` | Start Bangladesh Bank scrape |
| `GET /api/bridge/scrape/status` | Running flag + log tail |
| `POST /api/bridge/autofill` | Launch Playwright autofill |
| `GET /api/bridge/autofill/logs` | Autofill log tail |

---

## 15. Security

### 15.1 Threats and controls

| Threat | Control |
|---|---|
| Stolen agent token | SHA-256 hash in D1, revoke per device, rotate |
| Pairing code guessed | 6 digits, 10-minute TTL, one-time, rate-limited |
| Malicious job URL | Host allowlist, no private IPs, no `file:`/`data:`/`javascript:` |
| Malicious command payload | Fixed command types; executors validate fields; no shell |
| Stolen session cookie | HttpOnly, SameSite=Lax, short TTL, CSRF/Origin check |
| Portal credentials leaked | Never stored in Cloudflare; local storage state only |
| Screenshot PII leak | Private R2, auth proxy, 30-day expiry |
| Duplicate application | Idempotency key + one command at a time |
| Accidental submit | `apply.prepare` stops before submit; submit needs confirmation |

### 15.2 URL allowlist

Allow only:

- `teletalk.com.bd` and subdomains,
- `bb.org.bd` and subdomains,
- explicitly configured additional portals.

Reject:

- IP literals,
- `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
- `file:`, `data:`, `javascript:`, `ftp:`,
- URLs with username/password.

### 15.3 Data classification

| Data | Where | Protection |
|---|---|---|
| Portal password | Nowhere in cloud | User enters on device |
| Portal cookies / storage state | Local agent only | File permissions, gitignored |
| Profile PII | D1 | AES-GCM at rest; TLS in transit |
| Job data | D1 / static JSON | Public read; no PII |
| Screenshots | R2 | Private; auth proxy; expiry |
| Agent token | Local config + D1 hash | Hashed server-side |
| Session cookie | Browser | HttpOnly, SameSite=Lax |

### 15.4 Never auto-submit

`apply.prepare` must stop at the review screen. A future `apply.submit`
command must:

- be a separate user action,
- include a confirmation code shown in the UI,
- be logged in `audit_log`,
- be disabled by default in settings.

---

## 16. Observability

- `command_events` is the live log; the UI polls every 1-2 seconds while a
  command is active.
- `devices.last_seen` drives online/offline status.
- Worker cron checks for all capable agents offline > 15 minutes and sends a
  Telegram/ntfy alert.
- Scan summary: new jobs, matches, duration, agent, errors.
- Agent log file with rotation; optionally upload the last 100 lines on
  failure.
- Dashboard banner: source of last successful scan, agent name, time.

---

## 17. Migration plan

### Phase 0 — Foundation (small)

- Add this document.
- Create D1 and R2.
- Add bindings, migrations, device/command tables.
- Keep current behavior unchanged.

### Phase 1 — Central data + scan agent (core)

- Implement `POST /api/agent/register`, `heartbeat`, `claim`, `result`.
- Implement `POST /api/commands` for `scan.bb`.
- Build `agent/agent.mjs` + `scan` executor.
- Make the dashboard read from D1 (with static fallback).
- Run the agent on the PC; disable the old task's git push.

**Acceptance:** phone shows the latest BB scan while the PC does the scan;
killing the agent requeues the command; no data commit is needed.

### Phase 2 — Apply commands (core)

- Implement `apply.prepare`, progress events, screenshot upload.
- Add the live command UI and screenshot viewer.
- Replace `AUTOFILL_RELAY_URL` with the agent queue.
- Keep `portal.login` on the PC.

**Acceptance:** one apply command fills a real form, shows the screenshot on
the phone, and stops before submit.

### Phase 3 — Android fallback + central alerts

- Add PWA manifest/service worker.
- Add `apply.manual` + fill userscript generation.
- Move Teletalk GitHub Actions to `/api/ingest/jobs`.
- Send alerts from the Worker using `seen` (Telegram/Resend).
- Add offline banner + alert.

**Acceptance:** with the PC off, the phone can open a job, fill it via the
userscript, and mark it done; alerts fire once.

### Phase 4 — Polish

- Nightly export to R2 (and optional git commit).
- Devices page (priority/revoke).
- Screenshot lifecycle.
- Optional Durable Object WebSocket for instant commands.
- Docs/runbook update.

---

## 18. Testing

### Unit

- URL allowlist (accept/reject cases).
- Token hashing and lookup.
- Command state transitions.
- Idempotency key behavior.
- Lease expiry/requeue.

### Integration

- `wrangler dev` + local D1.
- Fake agent: register, claim, post result, duplicate result.
- Two agents: priority routing, wrong capability rejected.
- Agent dies mid-command: lease expires, command requeued.
- Expired pairing code and revoked token both rejected.
- Oversized payload and invalid JSON rejected.

### End-to-end

- Real BB scan from the PC.
- Real autofill on a test form, no submit.
- Phone PWA displays fresh data and the screenshot.
- PC offline → queued command → PC online → executes.
- GitHub Actions ingest → no duplicate alert.

### Security checks

- CSRF/origin check on cookie-authenticated POSTs.
- Agent token cannot access user APIs and vice versa.
- R2 screenshot requires a valid session.
- No secrets in logs or git.

---

## 19. Open decisions

1. **Primary agent:** home server first (recommended) or Windows PC first?
   Priority is configurable either way.
2. **Profile sync:** cloud-encrypted (convenient) or local-only (safer)?
   Recommended: local-only for v1, encrypted sync later.
3. **Alert sender:** Telegram (free, easiest), Resend (email), or local SMTP
   via the agent? Recommended: Telegram + Resend, with local SMTP optional.
4. **Keep GitHub Actions Teletalk scan?** Recommended yes, as an independent
   fallback posting into `/api/ingest/jobs`.
5. **Domain:** `*.workers.dev` (free) or a custom domain?
6. **Retention:** screenshot days (default 30) and command history days
   (default 90).

---

## Appendix A — Agent environment example

```env
JOB_AGENT_WORKER_URL=https://job-automation.<account>.workers.dev
JOB_AGENT_DEVICE_ID=dev_...
JOB_AGENT_TOKEN=agt_...
JOB_AGENT_NAME=Home PC
JOB_AGENT_PRIORITY=20
JOB_AGENT_CAPABILITIES=playwright,headed,bb,teletalk
JOB_AGENT_POLL_MS=8000
JOB_AGENT_HEADLESS=1
JOB_ALERTS_DISABLED=1
```

## Appendix B — Why not use Cloudflare Tunnel instead?

`cloudflared tunnel --url http://localhost:3000` would expose the local
dashboard, but:

- it only works while the PC is on,
- it exposes an inbound path into the home network,
- it does not solve the phone fallback or the central data problem,
- it still needs auth and rate limiting.

The outbound agent model is simpler and safer for this use case. A tunnel can
remain an optional developer convenience, not the production path.

## Appendix C - One-click Windows distribution

The dashboard is the distribution point for the Windows agent:

- `public/downloads/start-agent.cmd` is the file a user downloads from
  **Devices**. It fetches `start-agent.ps1` from the same Worker.
- `start-agent.ps1` downloads `job-automation-source.zip` (the current agent
  source) plus the latest `run-agent.ps1` and `install-agent-autostart.ps1`.
  It prefers the bundle over a GitHub clone, so a fresh PC gets the exact code
  even when the public repo is behind.
- `run-agent.ps1` installs a portable Node.js LTS (no admin), npm
  dependencies, and Chromium, pairs with a 6-digit code, and starts the agent.
- `install-agent-autostart.ps1` writes a silent Startup-folder VBS and a
  desktop shortcut. No administrator rights are required.
- `npm run deploy` syncs the launcher copies, rebuilds the source bundle, and
  runs `wrangler deploy`. The bundle contains no profile, local data, or
  secrets.
