/**
 * Control API for the Cloudflare control plane.
 *
 * Returns null when the request is not a /api route owned by this module, so
 * the legacy worker.js routes keep working unchanged.
 */

import {
  bearerToken,
  error,
  json,
  methodNotAllowed,
  readJson,
  sameOrigin,
} from "./lib/http.mjs";
import { getSessionUser, signSession } from "./lib/session.mjs";
import { nowIso } from "./lib/time.mjs";
import {
  COMMAND_TYPES,
  validateCommandPayload,
  validateDeviceInput,
} from "./lib/validate.mjs";
import { normalizeCapabilities } from "./lib/tokens.mjs";
import { ensureUser } from "./db/users.mjs";
import {
  authenticateAgent,
  createPairingCode,
  listDevices,
  registerDevice,
  revokeDevice,
  touchDevice,
  updateDevice,
} from "./db/devices.mjs";
import {
  appendEvents,
  cancelCommand,
  claimCommand,
  completeCommand,
  createCommand,
  getCommand,
  getCommandEvents,
  getScreenshot,
  listCommands,
  pruneCommands,
  recordScreenshot,
} from "./db/commands.mjs";
import {
  alertNewMatches,
  deleteAppliedJob,
  getAppliedJob,
  getKeywords,
  getOverview,
  getSettings,
  listAppliedJobs,
  listNotices,
  recordHistory,
  saveAppliedJob,
  saveKeywords,
  saveSettings,
  searchJobs,
  seedSeenJobs,
  seedSeenNotices,
  updateAppliedJob,
  upsertAppliedJobs,
  upsertJobs,
  upsertNotices,
} from "./db/ingest.mjs";
import { deleteProfile, getProfile, saveProfile } from "./db/profile.mjs";

// Base64 helpers. Cloudflare Workers do not expose Node's Buffer global even
// with nodejs_compat, so use web-standard btoa/atob in chunked form.
function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const CONTROL_PREFIXES = [
  "/api/health",
  "/api/auth/login",
  "/api/devices",
  "/api/commands",
  "/api/agent",
  "/api/ingest",
  "/api/screenshots",
  "/api/jobs",
  "/api/overview",
  "/api/bb/notices",
  "/api/bb/applied-jobs",
  "/api/applied-jobs",
  "/api/keywords",
  "/api/settings",
  "/api/profile",
];

function ownsPath(pathname) {
  return CONTROL_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function fail(message, status = 400, code = "bad_request") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  throw err;
}

function statusForError(err) {
  if (err.status) return err.status;
  if (err.code === "pairing_rate_limited") return 429;
  if (err.code === "pairing_code_invalid" || err.code === "pairing_code_used") return 400;
  if (err.code === "command_not_found") return 404;
  if (err.code === "command_not_claimed") return 409;
  if (err.code === "profile_encryption_not_configured") return 503;
  return 500;
}

function codeForError(err) {
  return err.code || (statusForError(err) === 500 ? "internal_error" : "request_failed");
}

async function requireDb(env) {
  if (!env.DB) {
    fail(
      "D1 is not configured. Create the database and add the DB binding.",
      503,
      "d1_not_configured"
    );
  }
}

async function requireUser(request, env, { write = false } = {}) {
  await requireDb(env);
  const user = await getSessionUser(request, env);
  if (!user) fail("Not authenticated", 401, "unauthorized");
  if (write && !sameOrigin(request)) {
    fail("Cross-origin request rejected", 403, "csrf_rejected");
  }
  await ensureUser(env.DB, user);
  return user;
}

async function requireAgent(request, env) {
  await requireDb(env);
  const token = bearerToken(request);
  const device = await authenticateAgent(env.DB, token);
  if (!device) fail("Invalid or revoked agent token", 401, "agent_unauthorized");
  return device;
}

async function audit(db, { email, deviceId, action, detail, request }) {
  try {
    await db
      .prepare(
        `INSERT INTO audit_log (user_email, device_id, action, detail, ip)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(
        email || null,
        deviceId || null,
        action,
        detail ? String(detail).slice(0, 2000) : null,
        request?.headers?.get("CF-Connecting-IP") || null
      )
      .run();
  } catch (err) {
    console.warn("audit log failed:", err.message);
  }
}

function parseLimit(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

async function getExampleProfile(request, env) {
  if (!env.ASSETS) return null;
  try {
    const res = await env.ASSETS.fetch(new URL("/data/profile.example.json", request.url));
    if (res.ok) return await res.json();
  } catch (_) {}
  return null;
}

function firstAllowedEmail(env) {
  return (
    String(env?.ALLOWED_EMAILS || "")
      .split(",")
      .map((email) => email.trim())
      .find(Boolean) || ""
  );
}

/** The single dashboard owner emails used for server-to-server pushes. */
function ownerEmail(env) {
  return String(
    env?.DASHBOARD_EMAIL || env?.OWNER_EMAIL || firstAllowedEmail(env) || "admin@local"
  )
    .trim()
    .toLowerCase();
}

function sessionCookie(token, secure = true) {
  const maxAge = 7 * 24 * 3600;
  return `__session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${
    secure ? "; Secure" : ""
  }`;
}

export async function handleControlApi(request, env, ctx) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method;

  if (!ownsPath(pathname)) return null;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      },
    });
  }

  try {
    // ---------------------------------------------------------------- health
    if (pathname === "/api/health" && method === "GET") {
      let agentsOnline = 0;
      let d1Error = null;
      if (env.DB) {
        try {
          const row = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM devices WHERE status = 'online' AND last_seen > ?"
          )
            .bind(new Date(Date.now() - 90_000).toISOString())
            .first();
          agentsOnline = row?.n || 0;
        } catch (err) {
          d1Error = err.message;
        }
      }
      return json({
        success: true,
        ok: true,
        d1: Boolean(env.DB),
        r2: Boolean(env.BUCKET),
        agentsOnline,
        d1Error,
        time: nowIso(),
      });
    }

    // ---------------------------------------------------------------- login
    // Password login lets the Cloudflare-hosted dashboard use the same
    // DASHBOARD_USER / DASHBOARD_PASS credentials as the local server. Google
    // OAuth continues to be handled by the legacy worker.js routes.
    if (pathname === "/api/auth/login" && method === "POST") {
      await requireDb(env);
      const body = (await readJson(request)) || {};
      const expectedUser = String(env.DASHBOARD_USER || "admin");
      const expectedPass = String(env.DASHBOARD_PASS || "");
      if (!expectedPass) {
        fail("Password login is not configured", 503, "login_not_configured");
      }
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (username !== expectedUser || password !== expectedPass) {
        fail("Invalid username or password", 401, "invalid_credentials");
      }
      const email = ownerEmail(env);
      const user = await ensureUser(env.DB, { email, name: username, picture: null });
      const secret = env.AUTH_SECRET || "default-session-secret-key-32-bytes";
      const token = await signSession(user, secret);
      return json(
        { success: true, user },
        200,
        { "Set-Cookie": sessionCookie(token, url.protocol === "https:") }
      );
    }

    // --------------------------------------------------------------- devices
    if (pathname === "/api/devices/pair-code" && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const result = await createPairingCode(env.DB, user.email, {
        ttlSeconds: parseLimit(body.ttlSeconds, 600, 3600),
      });
      return json({ success: true, ...result });
    }

    if (pathname === "/api/devices" && method === "GET") {
      const user = await requireUser(request, env);
      const devices = await listDevices(env.DB, user.email);
      return json({ success: true, devices });
    }

    let match = pathname.match(/^\/api\/devices\/([^/]+)$/);
    if (match && (method === "PATCH" || method === "DELETE")) {
      const user = await requireUser(request, env, { write: true });
      const deviceId = decodeURIComponent(match[1]);
      if (method === "DELETE") {
        const revoked = await revokeDevice(env.DB, user.email, deviceId);
        if (!revoked) fail("Device not found", 404, "device_not_found");
        await audit(env.DB, {
          email: user.email,
          deviceId,
          action: "device.revoke",
          request,
        });
        return json({ success: true, revoked: true });
      }
      const body = (await readJson(request)) || {};
      if (body.revoke === true) {
        const revoked = await revokeDevice(env.DB, user.email, deviceId);
        if (!revoked) fail("Device not found", 404, "device_not_found");
        return json({ success: true, revoked: true });
      }
      const device = await updateDevice(env.DB, user.email, deviceId, body);
      if (!device) fail("Device not found", 404, "device_not_found");
      return json({ success: true, device });
    }

    // ---------------------------------------------------------- agent routes
    if (pathname === "/api/agent/register" && method === "POST") {
      await requireDb(env);
      const body = (await readJson(request)) || {};
      const capabilities = normalizeCapabilities(body.capabilities);
      let input;
      try {
        input = validateDeviceInput({ ...body, capabilities });
      } catch (err) {
        fail(err.message, 400, "validation_error");
      }
      const result = await registerDevice(env.DB, { ...input, capabilities, code: body.code });
      await audit(env.DB, {
        email: null,
        deviceId: result.deviceId,
        action: "device.register",
        detail: `${result.device.name} (${result.device.platform})`,
        request,
      });
      return json({ success: true, ...result }, 201);
    }

    if (pathname === "/api/agent/heartbeat" && method === "POST") {
      const device = await requireAgent(request, env);
      const body = (await readJson(request)) || {};
      await touchDevice(env.DB, device.id, {
        agentVersion: body.agentVersion,
        commandId: body.commandId,
      });
      return json({ success: true, serverTime: nowIso() });
    }

    if (pathname === "/api/agent/claim" && method === "POST") {
      const device = await requireAgent(request, env);
      const body = (await readJson(request)) || {};
      await touchDevice(env.DB, device.id, { agentVersion: body.agentVersion });
      const command = await claimCommand(env.DB, device);
      return json({
        success: true,
        command,
        pollAfterMs: command ? 0 : 8000,
      });
    }

    match = pathname.match(/^\/api\/agent\/commands\/([^/]+)\/events$/);
    if (match && method === "POST") {
      const device = await requireAgent(request, env);
      const body = (await readJson(request)) || {};
      const result = await appendEvents(env.DB, {
        commandId: decodeURIComponent(match[1]),
        deviceId: device.id,
        events: body.events,
      });
      return json({ success: true, ...result });
    }

    match = pathname.match(/^\/api\/agent\/commands\/([^/]+)\/result$/);
    if (match && method === "POST") {
      const device = await requireAgent(request, env);
      const commandId = decodeURIComponent(match[1]);
      const body = (await readJson(request)) || {};
      const status = String(body.status || "done");
      const command = await getCommand(env.DB, commandId);

      if (!command) fail("Command not found", 404, "command_not_found");

      // Idempotent retries: never re-ingest a scan that already finished.
      if (["ready_for_review", "done", "failed", "cancelled", "expired"].includes(command.status)) {
        return json({ success: true, command, alreadyFinal: true });
      }

      let result = body.result ?? null;
      if (status === "done" && command.type.startsWith("scan.") && result) {
        const ingested = await upsertJobs(env.DB, result.jobs || []);
        const notices = await upsertNotices(env.DB, result.notices || []);
        const history = await recordHistory(env.DB, result.history || []);
        const alerts = await alertNewMatches(env.DB, ingested.jobs, env);
        result = {
          jobs: ingested.upserted,
          notices: notices.upserted,
          history,
          newMatches: alerts.newMatches,
          notified: alerts.notified,
        };
      }

      const completed = await completeCommand(env.DB, {
        commandId,
        deviceId: device.id,
        status,
        result,
        error: body.error,
        retryable: Boolean(body.retryable),
      });

      await audit(env.DB, {
        email: command ? undefined : null,
        deviceId: device.id,
        action: `command.${status}`,
        detail: commandId,
        request,
      });

      return json({ success: true, command: completed.command });
    }

    match = pathname.match(/^\/api\/agent\/commands\/([^/]+)\/screenshot$/);
    if (match && method === "PUT") {
      const device = await requireAgent(request, env);
      const commandId = decodeURIComponent(match[1]);
      const row = await env.DB.prepare(
        "SELECT * FROM commands WHERE id = ? AND claimed_by = ?"
      )
        .bind(commandId, device.id)
        .first();
      if (!row) fail("Command is not claimed by this device", 409, "command_not_claimed");

      const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim();
      if (!["image/jpeg", "image/png"].includes(contentType)) {
        fail("Screenshot must be image/jpeg or image/png", 415, "unsupported_media_type");
      }
      const declared = Number(request.headers.get("Content-Length") || 0);
      if (declared > 5 * 1024 * 1024) {
        fail("Screenshot is too large (max 5 MB)", 413, "screenshot_too_large");
      }
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength === 0) fail("Empty screenshot", 400, "empty_screenshot");
      if (buffer.byteLength > 5 * 1024 * 1024) {
        fail("Screenshot is too large (max 5 MB)", 413, "screenshot_too_large");
      }

      const ext = contentType === "image/png" ? "png" : "jpg";

      if (env.BUCKET) {
        const key = `screenshots/${commandId}/${Date.now()}.${ext}`;
        await env.BUCKET.put(key, buffer, { httpMetadata: { contentType } });
        const shot = await recordScreenshot(env.DB, {
          commandId,
          r2Key: key,
          contentType,
          bytes: buffer.byteLength,
        });
        return json({ success: true, screenshotId: shot.id, r2Key: key, storage: "r2" }, 201);
      }

      // R2 is not enabled on this account. Keep the review screenshot in D1 so
      // the applicant can still see exactly what was filled in.
      if (buffer.byteLength > 1_400_000) {
        fail("Screenshot is too large for D1 fallback (max 1.4 MB)", 413, "screenshot_too_large");
      }
      const shot = await recordScreenshot(env.DB, {
        commandId,
        contentType,
        bytes: buffer.byteLength,
        dataBase64: bytesToBase64(buffer),
      });
      return json({ success: true, screenshotId: shot.id, storage: "d1" }, 201);
    }

    if (pathname === "/api/agent/sync" && method === "GET") {
      const device = await requireAgent(request, env);
      const userEmail = device.user_email;
      const [keywords, profile, applied, settings] = await Promise.all([
        getKeywords(env.DB, userEmail),
        getProfile(env.DB, userEmail, env),
        listAppliedJobs(env.DB, userEmail, { limit: 500 }),
        getSettings(env.DB, userEmail),
      ]);
      return json({
        success: true,
        serverTime: nowIso(),
        keywords,
        profile,
        appliedJobs: applied.appliedJobs,
        settings: {
          pollMs: 8000,
          autoScan: settings.autoScan,
          scanIntervalMinutes: settings.scanIntervalMinutes,
        },
      });
    }

    // ------------------------------------------------------------ screenshots
    match = pathname.match(/^\/api\/screenshots\/([^/]+)$/);
    if (match && method === "GET") {
      const user = await requireUser(request, env);
      const shot = await getScreenshot(env.DB, decodeURIComponent(match[1]));
      if (!shot) fail("Screenshot not found", 404, "screenshot_not_found");
      if (shot.expires_at && shot.expires_at < nowIso()) {
        fail("Screenshot expired", 410, "screenshot_expired");
      }
      const command = await getCommand(env.DB, shot.command_id, { email: user.email });
      if (!command) fail("Screenshot not found", 404, "screenshot_not_found");

      if (shot.data_base64) {
        const bytes = base64ToBytes(shot.data_base64);
        return new Response(bytes, {
          headers: {
            "Content-Type": shot.content_type || "image/jpeg",
            "Cache-Control": "private, max-age=300",
          },
        });
      }

      if (!env.BUCKET) {
        fail("Screenshot storage is unavailable", 503, "screenshot_storage_unavailable");
      }
      const object = await env.BUCKET.get(shot.r2_key);
      if (!object) fail("Screenshot not found", 404, "screenshot_not_found");
      return new Response(object.body, {
        headers: {
          "Content-Type": shot.content_type || "image/jpeg",
          "Cache-Control": "private, max-age=300",
        },
      });
    }

    // ------------------------------------------------------------- commands
    if (pathname === "/api/commands" && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const type = String(body.type || "");
      const meta = COMMAND_TYPES[type];
      if (!meta) fail("Unknown command type", 400, "unknown_command_type");

      if (type === "apply.submit" && env.ENABLE_SUBMIT !== "1") {
        fail("Submit commands are disabled on this deployment", 403, "submit_disabled");
      }

      let payload;
      try {
        payload = validateCommandPayload(type, body.payload || {});
      } catch (err) {
        fail(err.message, 400, "validation_error");
      }

      let preferredDevice = null;
      if (body.prefer && body.prefer !== "auto") {
        const device = await env.DB.prepare(
          "SELECT * FROM devices WHERE id = ? AND user_email = ? AND status != 'revoked'"
        )
          .bind(String(body.prefer), user.email)
          .first();
        if (!device) fail("Unknown or revoked device", 400, "unknown_device");
        preferredDevice = device.id;
      }

      const idempotencyKey = body.idempotencyKey
        ? String(body.idempotencyKey).slice(0, 200)
        : null;

      const created = await createCommand(env.DB, {
        email: user.email,
        type,
        payload,
        requiredCapability: meta.capability,
        preferredDevice,
        idempotencyKey,
        ttlSeconds: meta.ttlSeconds,
      });

      await audit(env.DB, {
        email: user.email,
        action: "command.create",
        detail: `${type} ${created.command?.id || ""}`,
        request,
      });

      return json(
        { success: true, command: created.command, created: created.created },
        created.created ? 201 : 200
      );
    }

    if (pathname === "/api/commands" && method === "GET") {
      const user = await requireUser(request, env);
      const commands = await listCommands(env.DB, user.email, {
        limit: parseLimit(url.searchParams.get("limit"), 20, 100),
      });
      return json({ success: true, commands });
    }

    if (pathname === "/api/commands" && method === "DELETE") {
      const user = await requireUser(request, env, { write: true });
      const keep = parseLimit(url.searchParams.get("keep"), 0, 100);
      const result = await pruneCommands(env.DB, user.email, { keep });
      await audit(env.DB, {
        email: user.email,
        action: "command.prune",
        detail: `deleted ${result.deleted}`,
        request,
      });
      return json({ success: true, deleted: result.deleted });
    }

    match = pathname.match(/^\/api\/commands\/([^/]+)$/);
    if (match && method === "GET") {
      const user = await requireUser(request, env);
      const id = decodeURIComponent(match[1]);
      const command = await getCommand(env.DB, id, { email: user.email });
      if (!command) fail("Command not found", 404, "command_not_found");
      const events = await getCommandEvents(env.DB, id);
      return json({ success: true, command, events });
    }

    match = pathname.match(/^\/api\/commands\/([^/]+)\/events$/);
    if (match && method === "GET") {
      const user = await requireUser(request, env);
      const id = decodeURIComponent(match[1]);
      const command = await getCommand(env.DB, id, { email: user.email, includeResult: false });
      if (!command) fail("Command not found", 404, "command_not_found");
      const after = Number.parseInt(url.searchParams.get("after") || "0", 10) || 0;
      const events = (await getCommandEvents(env.DB, id, { limit: 500 })).filter(
        (event) => event.seq > after
      );
      return json({ success: true, command, events });
    }

    match = pathname.match(/^\/api\/commands\/([^/]+)\/cancel$/);
    if (match && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const command = await cancelCommand(env.DB, user.email, decodeURIComponent(match[1]));
      if (!command) fail("Command is not cancellable", 404, "command_not_cancellable");
      return json({ success: true, command });
    }

    // --------------------------------------------------------------- ingest
    // Full local -> Cloudflare snapshot used by scripts/backfill-d1.mjs and
    // the local dashboard's background cloud sync.
    if (pathname === "/api/ingest/snapshot" && method === "POST") {
      if (!env.INGEST_TOKEN) {
        fail("INGEST_TOKEN is not configured", 503, "ingest_not_configured");
      }
      if (bearerToken(request) !== env.INGEST_TOKEN) {
        fail("Invalid ingest token", 401, "ingest_unauthorized");
      }
      await requireDb(env);
      const body = (await readJson(request)) || {};
      const email = String(body.email || ownerEmail(env)).trim().toLowerCase();
      await ensureUser(env.DB, { email, name: body.name || email });

      const ingested = await upsertJobs(env.DB, body.jobs || []);
      const notices = await upsertNotices(env.DB, body.notices || []);
      const history = await recordHistory(env.DB, body.history || []);
      let alerts = { newMatches: 0, notified: 0 };
      if (body.notify === true) {
        alerts = await alertNewMatches(env.DB, ingested.jobs, env, { notify: true });
      }
      const applied = await upsertAppliedJobs(env.DB, body.appliedJobs || [], {
        email,
      });
      const seenJobs = await seedSeenJobs(env.DB, email, body.seenJobs || []);
      const seenNotices = await seedSeenNotices(env.DB, email, body.seenNotices || []);
      let keywordsSaved = false;
      if (body.keywords !== undefined) {
        await saveKeywords(env.DB, email, body.keywords);
        keywordsSaved = true;
      }
      let settings = null;
      if (body.settings !== undefined) {
        settings = await saveSettings(env.DB, email, body.settings);
      }

      return json({
        success: true,
        email,
        jobs: ingested.upserted,
        notices: notices.upserted,
        history,
        appliedJobs: applied.upserted,
        seenJobs,
        seenNotices,
        keywords: keywordsSaved,
        settings,
        newMatches: alerts.newMatches,
        notified: alerts.notified,
      });
    }

    if (
      (pathname === "/api/ingest/jobs" || pathname === "/api/ingest/notices") &&
      method === "POST"
    ) {
      if (!env.INGEST_TOKEN) {
        fail("INGEST_TOKEN is not configured", 503, "ingest_not_configured");
      }
      if (bearerToken(request) !== env.INGEST_TOKEN) {
        fail("Invalid ingest token", 401, "ingest_unauthorized");
      }
      await requireDb(env);
      const body = (await readJson(request)) || {};
      if (!Array.isArray(body.jobs) && !Array.isArray(body.notices)) {
        fail("Body must contain a jobs or notices array", 400, "validation_error");
      }

      if (pathname === "/api/ingest/jobs") {
        const ingested = await upsertJobs(env.DB, body.jobs || []);
        const history = await recordHistory(env.DB, body.history || []);
        const alerts = await alertNewMatches(env.DB, ingested.jobs, env, {
          notify: body.notify !== false,
        });
        return json({
          success: true,
          jobs: ingested.upserted,
          history,
          newMatches: alerts.newMatches,
          notified: alerts.notified,
        });
      }

      const notices = await upsertNotices(env.DB, body.notices || []);
      return json({ success: true, notices: notices.upserted });
    }

    // ------------------------------------------------------- read-only data
    if (pathname === "/api/overview" && method === "GET") {
      if (!env.DB) return null; // legacy static-data path
      const user = await getSessionUser(request, env);
      return json(await getOverview(env.DB, user?.email || ""));
    }

    if (pathname === "/api/jobs" && method === "GET") {
      if (!env.DB) return null;
      return json(
        await searchJobs(env.DB, {
          filter: url.searchParams.get("filter") || "matched",
          search: url.searchParams.get("search") || "",
          limit: parseLimit(url.searchParams.get("limit"), 300, 1000),
        })
      );
    }

    if (pathname === "/api/bb/notices" && method === "GET") {
      if (!env.DB) return null;
      return json(
        await listNotices(env.DB, {
          limit: parseLimit(url.searchParams.get("limit"), 300, 1000),
        })
      );
    }

    // --------------------------------------------------------- applied jobs
    if (
      (pathname === "/api/applied-jobs" || pathname === "/api/bb/applied-jobs") &&
      method === "GET"
    ) {
      const user = await requireUser(request, env);
      const source = pathname === "/api/bb/applied-jobs" ? "bb" : "";
      const limit = parseLimit(url.searchParams.get("limit"), 500, 2000);
      const result = await listAppliedJobs(env.DB, user.email, { source, limit });
      return json({
        success: true,
        ...result,
        paidCount: result.appliedJobs.filter((job) => job.paid).length,
      });
    }

    if (
      (pathname === "/api/applied-jobs" || pathname === "/api/bb/applied-jobs") &&
      method === "POST"
    ) {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const payload = body.appliedJob || body;
      if (pathname === "/api/bb/applied-jobs" && !payload.source) {
        payload.source = "bb";
      }
      const appliedJob = await saveAppliedJob(env.DB, user.email, payload);
      return json(
        { success: true, message: "Application saved.", appliedJob },
        201
      );
    }

    match = pathname.match(/^\/api\/(?:bb\/)?applied-jobs\/([^/]+)$/);
    if (match && method === "PATCH") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const appliedJob = await updateAppliedJob(
        env.DB,
        user.email,
        decodeURIComponent(match[1]),
        body
      );
      if (!appliedJob) fail("Application not found", 404, "applied_job_not_found");
      return json({ success: true, message: "Application updated.", appliedJob });
    }

    if (match && method === "DELETE") {
      const user = await requireUser(request, env, { write: true });
      const deleted = await deleteAppliedJob(
        env.DB,
        user.email,
        decodeURIComponent(match[1])
      );
      if (!deleted) fail("Application not found", 404, "applied_job_not_found");
      return json({ success: true, message: "Application deleted." });
    }

    // -------------------------------------------------------------- settings
    if (pathname === "/api/settings" && method === "GET") {
      const user = await requireUser(request, env);
      const settings = await getSettings(env.DB, user.email);
      return json({
        success: true,
        settings: {
          ...settings,
          autoScrapeEnabled: settings.autoScan,
          autoScrapeIntervalMinutes: settings.scanIntervalMinutes,
          mode: "Cloudflare Worker",
        },
      });
    }

    if (pathname === "/api/settings" && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const settings = await saveSettings(
        env.DB,
        user.email,
        body.settings || body
      );
      return json({
        success: true,
        message: "Settings saved.",
        settings: {
          ...settings,
          autoScrapeEnabled: settings.autoScan,
          autoScrapeIntervalMinutes: settings.scanIntervalMinutes,
        },
      });
    }

    // -------------------------------------------------------------- keywords
    if (pathname === "/api/keywords" && method === "GET") {
      if (!env.DB) return null;
      const user = await getSessionUser(request, env);
      if (!user) return json({ success: true, keywords: { include: [], exclude: [] } });
      return json({ success: true, keywords: await getKeywords(env.DB, user.email) });
    }

    if (pathname === "/api/keywords" && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const keywords = await saveKeywords(env.DB, user.email, body.keywords || body);
      return json({ success: true, keywords });
    }

    // --------------------------------------------------------------- profile
    if (pathname === "/api/profile" && method === "GET") {
      const user = await requireUser(request, env);
      const profile = await getProfile(env.DB, user.email, env);
      const example = await getExampleProfile(request, env);
      return json({
        success: true,
        exists: Boolean(profile),
        profile,
        example,
      });
    }

    if (pathname === "/api/profile/load-example" && method === "POST") {
      await requireUser(request, env);
      const profile = await getExampleProfile(request, env);
      if (!profile) fail("Example profile not available", 404, "example_profile_missing");
      return json({ success: true, profile });
    }

    if (pathname === "/api/profile" && method === "POST") {
      const user = await requireUser(request, env, { write: true });
      const body = (await readJson(request)) || {};
      const profile = body.profile || body;
      await saveProfile(env.DB, user.email, profile, env);
      return json({
        success: true,
        message: "Profile saved successfully!",
        profile,
      });
    }

    if (pathname === "/api/profile" && method === "DELETE") {
      const user = await requireUser(request, env, { write: true });
      await deleteProfile(env.DB, user.email);
      return json({ success: true });
    }

    // Path is owned by this module but the method/path combination is unknown.
    if (pathname.startsWith("/api/agent/")) {
      return methodNotAllowed(["GET", "POST", "PUT"]);
    }
    return methodNotAllowed(["GET", "POST", "PATCH", "DELETE"]);
  } catch (err) {
    const status = statusForError(err);
    if (status >= 500) {
      console.error("Control API error:", err.stack || err.message);
    }
    return error(
      status >= 500 ? "Internal server error" : err.message,
      status,
      codeForError(err)
    );
  }
}
