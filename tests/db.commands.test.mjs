import test from "node:test";
import assert from "node:assert/strict";
import { createEnv } from "./helpers/setup.mjs";
import { ensureUser } from "../src/db/users.mjs";
import {
  authenticateAgent,
  createPairingCode,
  listDevices,
  markStaleDevicesOffline,
  registerDevice,
  revokeDevice,
  touchDevice,
  updateDevice,
} from "../src/db/devices.mjs";
import {
  appendEvents,
  cancelCommand,
  claimCommand,
  completeCommand,
  createCommand,
  expireLeases,
  getCommand,
  getCommandEvents,
  listCommands,
  pruneCommands,
  recordScreenshot,
} from "../src/db/commands.mjs";
import {
  alertNewMatches,
  getOverview,
  recordHistory,
  saveKeywords,
  getKeywords,
  searchJobs,
  upsertJobs,
  upsertNotices,
  listNotices,
} from "../src/db/ingest.mjs";
import { deleteProfile, getProfile, saveProfile } from "../src/db/profile.mjs";

const EMAIL = "test@example.com";

async function setupDevice(env, overrides = {}) {
  await ensureUser(env.DB, { email: EMAIL, name: "Test" });
  const pairing = await createPairingCode(env.DB, EMAIL);
  const registered = await registerDevice(env.DB, {
    code: pairing.code,
    name: "Home Server",
    platform: "linux",
    priority: 10,
    capabilities: "playwright,bb,teletalk,http",
    agentVersion: "1.0.0",
    ...overrides,
  });
  const device = await authenticateAgent(env.DB, registered.token);
  return { ...registered, device, pairing };
}

test("pairing code is single-use and device auth works", async () => {
  const env = createEnv();
  const { token, device } = await setupDevice(env);
  assert.equal(device.id, (await authenticateAgent(env.DB, token)).id);

  const reused = await registerDevice(env.DB, {
    code: (await createPairingCode(env.DB, EMAIL)).code,
    name: "Second",
    platform: "windows",
    priority: 20,
    capabilities: "playwright",
  });
  assert.ok(reused.token);

  // A used code cannot be replayed.
  const pairing = await createPairingCode(env.DB, EMAIL);
  await registerDevice(env.DB, {
    code: pairing.code,
    name: "Third",
    platform: "windows",
    priority: 20,
    capabilities: "playwright",
  });
  await assert.rejects(
    () =>
      registerDevice(env.DB, {
        code: pairing.code,
        name: "Replay",
        platform: "windows",
        priority: 20,
        capabilities: "playwright",
      }),
    /invalid, expired, or already used/
  );
});

test("invalid pairing code is rejected", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });
  await assert.rejects(
    () =>
      registerDevice(env.DB, {
        code: "000000",
        name: "Nope",
        platform: "windows",
        priority: 20,
        capabilities: "playwright",
      }),
    /invalid, expired, or already used/
  );
});

test("device update, revoke, and stale marking", async () => {
  const env = createEnv();
  const { deviceId, token } = await setupDevice(env);

  const updated = await updateDevice(env.DB, EMAIL, deviceId, { name: "Renamed", priority: 5 });
  assert.equal(updated.name, "Renamed");
  assert.equal(updated.priority, 5);

  const devices = await listDevices(env.DB, EMAIL);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].online, true);
  assert.deepEqual(devices[0].capabilities, ["playwright", "bb", "teletalk", "http"]);

  await touchDevice(env.DB, deviceId, { agentVersion: "1.0.1" });
  assert.equal((await listDevices(env.DB, EMAIL))[0].agentVersion, "1.0.1");

  assert.equal(await revokeDevice(env.DB, EMAIL, deviceId), true);
  assert.equal(await authenticateAgent(env.DB, token), null);
  assert.equal(await revokeDevice(env.DB, EMAIL, deviceId), false);

  // Make a second device stale and sweep it offline.
  const second = await setupDevice(env, { name: "Windows", platform: "windows", priority: 20 });
  await env.DB.prepare("UPDATE devices SET last_seen = ? WHERE id = ?")
    .bind("2000-01-01T00:00:00.000Z", second.deviceId)
    .run();
  await markStaleDevicesOffline(env.DB);
  const after = await env.DB.prepare("SELECT status FROM devices WHERE id = ?").bind(second.deviceId).first();
  assert.equal(after.status, "offline");
});

test("command lifecycle: create, claim, events, complete, idempotency", async () => {
  const env = createEnv();
  const { deviceId, device } = await setupDevice(env);

  const created = await createCommand(env.DB, {
    email: EMAIL,
    type: "apply.prepare",
    payload: { jobId: "BB-1", url: "https://erecruitment.bb.org.bd/x" },
    requiredCapability: "playwright",
    idempotencyKey: "apply:BB-1:2026-11-10",
    ttlSeconds: 3600,
  });
  assert.equal(created.created, true);
  assert.equal(created.command.status, "queued");

  const again = await createCommand(env.DB, {
    email: EMAIL,
    type: "apply.prepare",
    payload: { jobId: "BB-1" },
    requiredCapability: "playwright",
    idempotencyKey: "apply:BB-1:2026-11-10",
  });
  assert.equal(again.created, false);
  assert.equal(again.command.id, created.command.id);

  const claimed = await claimCommand(env.DB, device);
  assert.equal(claimed.id, created.command.id);
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.claimedBy, deviceId);
  assert.equal(claimed.attempts, 1);
  assert.ok(claimed.leaseUntil);

  assert.equal(await claimCommand(env.DB, device), null);

  const events = await appendEvents(env.DB, {
    commandId: claimed.id,
    deviceId,
    events: [{ level: "info", message: "opening" }, { message: "filled" }],
  });
  assert.equal(events.inserted, 2);
  assert.equal(events.nextSeq, 2);
  assert.equal((await getCommand(env.DB, claimed.id)).status, "running");

  const completed = await completeCommand(env.DB, {
    commandId: claimed.id,
    deviceId,
    status: "ready_for_review",
    result: { filledFields: 3 },
  });
  assert.equal(completed.command.status, "ready_for_review");
  assert.equal(completed.command.result.filledFields, 3);
  assert.equal(completed.command.claimedBy, null);

  const repeat = await completeCommand(env.DB, {
    commandId: claimed.id,
    deviceId,
    status: "failed",
    error: "late",
  });
  assert.equal(repeat.alreadyFinal, true);
  assert.equal(repeat.command.status, "ready_for_review");

  const listed = await listCommands(env.DB, EMAIL);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].result, undefined);

  const history = await getCommandEvents(env.DB, claimed.id);
  assert.equal(history.length, 2);
  assert.equal(history[0].seq, 1);
  assert.equal(history[1].message, "filled");
});

test("needs_login stores the result and screenshot for review", async () => {
  const env = createEnv();
  const { deviceId, device } = await setupDevice(env);
  const created = await createCommand(env.DB, {
    email: EMAIL,
    type: "apply.prepare",
    payload: { jobId: "BB-2", url: "https://erecruitment.bb.org.bd/login" },
    requiredCapability: "playwright",
    ttlSeconds: 3600,
  });
  const claimed = await claimCommand(env.DB, device);
  assert.equal(claimed.id, created.command.id);

  const shot = await recordScreenshot(env.DB, {
    commandId: claimed.id,
    r2Key: "screenshots/login.jpg",
    contentType: "image/jpeg",
    bytes: 123,
  });

  const result = await completeCommand(env.DB, {
    commandId: claimed.id,
    deviceId,
    status: "needs_login",
    error: "Portal session expired",
    result: { screenshotId: shot.id, loginUrl: "https://erecruitment.bb.org.bd/login" },
  });

  assert.equal(result.command.status, "needs_login");
  assert.equal(result.command.error, "Portal session expired");
  assert.equal(result.command.result.screenshotId, shot.id);
  assert.equal(result.command.claimedBy, null);
});

test("a command requiring an unavailable capability is not claimed", async () => {
  const env = createEnv();
  const { device } = await setupDevice(env);
  await createCommand(env.DB, {
    email: EMAIL,
    type: "portal.login",
    payload: { portal: "teletalk" },
    requiredCapability: "headed",
    ttlSeconds: 600,
  });
  assert.equal(await claimCommand(env.DB, device), null);
});

test("expired lease requeues, then fails after max attempts", async () => {
  const env = createEnv();
  const { device } = await setupDevice(env);

  const created = await createCommand(env.DB, {
    email: EMAIL,
    type: "health.ping",
    payload: {},
    requiredCapability: null,
    ttlSeconds: 3600,
  });

  const claimed = await claimCommand(env.DB, device);
  assert.equal(claimed.id, created.command.id);
  await env.DB.prepare("UPDATE commands SET lease_until = ? WHERE id = ?")
    .bind("2000-01-01T00:00:00.000Z", claimed.id)
    .run();

  const result = await expireLeases(env.DB);
  assert.equal(result.requeued, 1);
  assert.equal((await getCommand(env.DB, claimed.id)).status, "queued");

  const claimedAgain = await claimCommand(env.DB, device);
  assert.equal(claimedAgain.attempts, 2);
  await env.DB.prepare("UPDATE commands SET lease_until = ?, max_attempts = 2 WHERE id = ?")
    .bind("2000-01-01T00:00:00.000Z", claimed.id)
    .run();
  const second = await expireLeases(env.DB);
  assert.equal(second.failed, 1);
  assert.equal((await getCommand(env.DB, claimed.id)).status, "failed");
});

test("cancel and expiration", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });

  const queued = await createCommand(env.DB, {
    email: EMAIL,
    type: "health.ping",
    payload: {},
    requiredCapability: null,
    ttlSeconds: 3600,
  });
  const cancelled = await cancelCommand(env.DB, EMAIL, queued.command.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await cancelCommand(env.DB, EMAIL, queued.command.id), null);

  const expiring = await createCommand(env.DB, {
    email: EMAIL,
    type: "health.ping",
    payload: {},
    requiredCapability: null,
    ttlSeconds: 60,
  });
  await env.DB.prepare("UPDATE commands SET expires_at = ? WHERE id = ?")
    .bind("2000-01-01T00:00:00.000Z", expiring.command.id)
    .run();
  const result = await expireLeases(env.DB);
  assert.equal(result.expired, 1);
  assert.equal((await getCommand(env.DB, expiring.command.id)).status, "expired");
});

test("screenshots are recorded", async () => {
  const env = createEnv();
  const { deviceId, device } = await setupDevice(env);
  const created = await createCommand(env.DB, {
    email: EMAIL,
    type: "health.ping",
    payload: {},
    requiredCapability: null,
  });
  const claimed = await claimCommand(env.DB, device);
  assert.equal(claimed.id, created.command.id);
  const shot = await recordScreenshot(env.DB, {
    commandId: claimed.id,
    r2Key: "screenshots/x.jpg",
    contentType: "image/jpeg",
    bytes: 4,
  });
  assert.match(shot.id, /^shot_/);
  assert.equal(shot.r2Key, "screenshots/x.jpg");
  assert.ok(deviceId);
});

test("pruneCommands keeps queued work and trims finished history", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });

  const finishedIds = [];
  for (let i = 0; i < 5; i++) {
    const created = await createCommand(env.DB, {
      email: EMAIL,
      type: "health.ping",
      payload: {},
      requiredCapability: null,
    });
    await env.DB.prepare("UPDATE commands SET status = 'done' WHERE id = ?")
      .bind(created.command.id)
      .run();
    finishedIds.push(created.command.id);
  }
  const queued = await createCommand(env.DB, {
    email: EMAIL,
    type: "health.ping",
    payload: {},
    requiredCapability: null,
  });

  const trimmed = await pruneCommands(env.DB, EMAIL, { keep: 2 });
  assert.equal(trimmed.deleted, 3);
  const remaining = await listCommands(env.DB, EMAIL, { limit: 100 });
  assert.equal(remaining.length, 3);
  assert.equal(remaining.filter((cmd) => cmd.status === "queued").length, 1);
  assert.equal((await getCommand(env.DB, queued.command.id)).status, "queued");

  const cleared = await pruneCommands(env.DB, EMAIL, { keep: 0 });
  assert.equal(cleared.deleted, 2);
  assert.equal((await listCommands(env.DB, EMAIL, { limit: 100 })).length, 1);
});

test("ingest jobs, notices, alerts, search, overview, and history", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });

  const ingested = await upsertJobs(env.DB, [
    {
      id: "BB-999",
      source: "bb",
      title: "New Bank Job",
      category: "Bank",
      applyUrl: "https://erecruitment.bb.org.bd/x",
      deadline: "01/01/2027",
      isMatch: true,
      firstSeenAt: "2026-11-01T00:00:00.000Z",
    },
    { id: "GJOB1", title: "Teletalk Job", isMatch: false },
  ]);
  assert.equal(ingested.upserted, 2);

  const alerts = await alertNewMatches(env.DB, ingested.jobs, env);
  assert.equal(alerts.newMatches, 1);
  assert.equal(alerts.notified, 0);
  const alertsAgain = await alertNewMatches(env.DB, ingested.jobs, env);
  assert.equal(alertsAgain.newMatches, 0);

  const bb = await searchJobs(env.DB, { filter: "bb" });
  assert.equal(bb.total, 1);
  assert.equal(bb.jobs[0].id, "BB-999");
  assert.equal(bb.jobs[0].isMatch, true);
  assert.equal(bb.jobs[0].firstSeenAt, "2026-11-01T00:00:00.000Z");

  const all = await searchJobs(env.DB, { filter: "all", search: "Teletalk" });
  assert.equal(all.total, 1);
  assert.equal(all.jobs[0].source, "teletalk");

  await upsertNotices(env.DB, [
    { id: "N-1", title: "Notice", pdfUrl: "https://erecruitment.bb.org.bd/n.pdf", isMatch: true },
  ]);
  const notices = await listNotices(env.DB);
  assert.equal(notices.total, 1);
  assert.equal(notices.notices[0].pdfUrl, "https://erecruitment.bb.org.bd/n.pdf");

  await recordHistory(env.DB, [
    { source: "bb", timestamp: "2026-11-10T00:00:00.000Z", durationSeconds: 12, trigger: "test", stats: { jobs: 2 } },
  ]);

  const overview = await getOverview(env.DB, EMAIL);
  assert.equal(overview.stats.totalJobs, 2);
  assert.equal(overview.stats.matchedJobs, 1);
  assert.equal(overview.stats.bbJobs, 1);
  assert.equal(overview.stats.noticesCount, 1);
  assert.equal(overview.stats.seenCount, 1);
  assert.equal(overview.stats.lastScrape.source, "bb");
});

test("backfill notifier can seed seen without sending alerts", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });

  const first = await upsertJobs(env.DB, [
    { id: "BB-1000", source: "bb", title: "Seed only", isMatch: true },
  ]);
  let calls = 0;
  const notifier = async () => {
    calls += 1;
    return { sent: true };
  };

  const seeded = await alertNewMatches(env.DB, first.jobs, env, {
    notify: false,
    notifier,
  });
  assert.equal(seeded.newMatches, 1);
  assert.equal(seeded.notified, 0);
  assert.equal(calls, 0);
  const seen = await env.DB.prepare(
    "SELECT notified_at FROM seen WHERE user_email = ? AND job_key = ?"
  )
    .bind(EMAIL, first.jobs[0].id)
    .first();
  assert.ok(seen);
  assert.equal(seen.notified_at, null);

  const second = await upsertJobs(env.DB, [
    { id: "BB-1001", source: "bb", title: "Notify", isMatch: true },
  ]);
  const alerted = await alertNewMatches(env.DB, second.jobs, env, { notifier });
  assert.equal(alerted.newMatches, 1);
  assert.equal(alerted.notified, 1);
  assert.equal(calls, 1);
  const notified = await env.DB.prepare(
    "SELECT notified_at FROM seen WHERE user_email = ? AND job_key = ?"
  )
    .bind(EMAIL, second.jobs[0].id)
    .first();
  assert.ok(notified.notified_at);
});

test("keywords and encrypted profile storage", async () => {
  const env = createEnv();
  await ensureUser(env.DB, { email: EMAIL });

  await saveKeywords(env.DB, EMAIL, { include: ["officer"], exclude: ["driver"] });
  assert.deepEqual(await getKeywords(env.DB, EMAIL), {
    include: ["officer"],
    exclude: ["driver"],
  });

  await saveProfile(env.DB, EMAIL, { name: "Test", skills: ["JS"] }, env);
  const raw = await env.DB.prepare("SELECT data_enc FROM profiles WHERE user_email = ?")
    .bind(EMAIL)
    .first();
  assert.ok(raw.data_enc.startsWith("v1."));
  assert.ok(!raw.data_enc.includes("Test"));
  assert.deepEqual(await getProfile(env.DB, EMAIL, env), { name: "Test", skills: ["JS"] });

  await deleteProfile(env.DB, EMAIL);
  assert.equal(await getProfile(env.DB, EMAIL, env), null);

  await assert.rejects(
    () => saveProfile(env.DB, EMAIL, { name: "x" }, { ...env, PROFILE_ENC_KEY: "" }),
    /PROFILE_ENC_KEY/
  );
});
