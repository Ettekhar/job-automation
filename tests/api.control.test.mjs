import test from "node:test";
import assert from "node:assert/strict";
import { handleControlApi } from "../src/app.mjs";
import { call, createEnv, request, sessionCookie } from "./helpers/setup.mjs";

const EMAIL = "test@example.com";

test("health works without D1 and read routes fall through to legacy", async () => {
  let r = await call(handleControlApi, {}, "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.d1, false);

  assert.equal(await handleControlApi(request("/api/overview"), {}, {}), null);
  assert.equal(await handleControlApi(request("/api/jobs"), {}, {}), null);
  assert.equal(await handleControlApi(request("/api/bb/notices"), {}, {}), null);
  assert.equal(await handleControlApi(request("/api/not-control"), {}, {}), null);
});

test("control API end-to-end: pairing, commands, agent, ingest, profile", async () => {
  const env = createEnv();
  const cookie = await sessionCookie(env);

  // Health
  let r = await call(handleControlApi, env, "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.body.d1, true);
  assert.equal(r.body.r2, true);
  assert.equal(r.body.agentsOnline, 0);

  // Pairing code requires a session.
  r = await call(handleControlApi, env, "/api/devices/pair-code", { method: "POST" });
  assert.equal(r.status, 401);

  r = await call(handleControlApi, env, "/api/devices/pair-code", {
    method: "POST",
    cookie,
  });
  assert.equal(r.status, 200);
  const pairingCode = r.body.code;
  assert.match(pairingCode, /^\d{6}$/);
  assert.ok(r.body.expiresAt);

  // Register a Linux home-server agent.
  r = await call(handleControlApi, env, "/api/agent/register", {
    method: "POST",
    body: {
      code: pairingCode,
      name: "Home Server",
      platform: "linux",
      priority: 10,
      capabilities: ["playwright", "bb", "teletalk", "http"],
      agentVersion: "1.0.0",
    },
  });
  assert.equal(r.status, 201);
  const agentToken = r.body.token;
  const deviceId = r.body.deviceId;
  assert.match(agentToken, /^[A-Za-z0-9_-]+$/);
  assert.equal(r.body.device.online, true);

  // Pairing code cannot be replayed.
  r = await call(handleControlApi, env, "/api/agent/register", {
    method: "POST",
    body: {
      code: pairingCode,
      name: "Replay",
      platform: "linux",
      priority: 10,
      capabilities: "playwright",
    },
  });
  assert.equal(r.status, 400);

  r = await call(handleControlApi, env, "/api/agent/heartbeat", {
    method: "POST",
    token: agentToken,
    body: { agentVersion: "1.0.0" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.body.serverTime);

  r = await call(handleControlApi, env, "/api/devices", { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.devices.length, 1);
  assert.equal(r.body.devices[0].online, true);
  assert.deepEqual(r.body.devices[0].capabilities, ["playwright", "bb", "teletalk", "http"]);

  // Create an autofill command.
  const commandBody = {
    type: "apply.prepare",
    payload: {
      jobId: "BB-1",
      url: "https://erecruitment.bb.org.bd/onlineapp/x",
      postTitle: "Officer",
    },
    idempotencyKey: "apply-1",
  };
  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: commandBody,
  });
  assert.equal(r.status, 201);
  const commandId = r.body.command.id;
  assert.equal(r.body.command.status, "queued");
  assert.equal(r.body.command.requiredCapability, "playwright");

  // Idempotent retry returns the same command.
  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: commandBody,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, false);
  assert.equal(r.body.command.id, commandId);

  // URL allowlist and CSRF.
  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: {
      type: "apply.prepare",
      payload: { jobId: "x", url: "https://evil.example/" },
    },
  });
  assert.equal(r.status, 400);

  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    origin: "https://evil.example",
    body: { type: "health.ping" },
  });
  assert.equal(r.status, 403);

  // Submit is hard-disabled unless explicitly enabled.
  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: {
      type: "apply.submit",
      payload: {
        jobId: "BB-1",
        url: "https://erecruitment.bb.org.bd/x",
        confirmationCode: "123456",
      },
    },
  });
  assert.equal(r.status, 403);

  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: { type: "does.not.exist" },
  });
  assert.equal(r.status, 400);

  // Agent claims it and streams logs.
  r = await call(handleControlApi, env, "/api/agent/claim", {
    method: "POST",
    token: agentToken,
    body: { agentVersion: "1.0.0" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.command.id, commandId);
  assert.equal(r.body.command.status, "claimed");

  r = await call(handleControlApi, env, `/api/agent/commands/${commandId}/events`, {
    method: "POST",
    token: agentToken,
    body: {
      events: [
        { level: "info", message: "opening application page" },
        { level: "warn", message: "captcha detected" },
      ],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.nextSeq, 2);
  assert.equal(r.body.inserted, 2);

  // Screenshot upload then result.
  r = await call(handleControlApi, env, `/api/agent/commands/${commandId}/screenshot`, {
    method: "PUT",
    token: agentToken,
    headers: { "Content-Type": "image/jpeg" },
    body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  });
  assert.equal(r.status, 201);
  const screenshotId = r.body.screenshotId;
  assert.match(screenshotId, /^shot_/);

  r = await call(handleControlApi, env, `/api/agent/commands/${commandId}/result`, {
    method: "POST",
    token: agentToken,
    body: {
      status: "ready_for_review",
      result: { filledFields: 4, screenshotId },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.command.status, "ready_for_review");
  assert.equal(r.body.command.result.filledFields, 4);

  // Owner can read the command, events, and screenshot.
  r = await call(handleControlApi, env, `/api/commands/${commandId}`, { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.events.length, 2);
  assert.equal(r.body.command.result.filledFields, 4);

  r = await call(handleControlApi, env, `/api/commands/${commandId}/events?after=1`, {
    cookie,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.events.length, 1);
  assert.equal(r.body.events[0].seq, 2);

  const shotResponse = await handleControlApi(
    request(`/api/screenshots/${screenshotId}`, { cookie }),
    env,
    {}
  );
  assert.equal(shotResponse.status, 200);
  assert.equal(shotResponse.headers.get("Content-Type"), "image/jpeg");
  assert.deepEqual([...new Uint8Array(await shotResponse.arrayBuffer())], [0xff, 0xd8, 0xff, 0xd9]);

  // Duplicate result is a no-op.
  r = await call(handleControlApi, env, `/api/agent/commands/${commandId}/result`, {
    method: "POST",
    token: agentToken,
    body: { status: "done", result: { shouldNotApply: true } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.alreadyFinal, true);
  assert.equal(r.body.command.status, "ready_for_review");

  // Scan command and ingest.
  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: { type: "scan.bb" },
  });
  assert.equal(r.status, 201);
  const scanId = r.body.command.id;

  r = await call(handleControlApi, env, "/api/agent/claim", {
    method: "POST",
    token: agentToken,
  });
  assert.equal(r.body.command.id, scanId);

  const scanResult = {
    status: "done",
    result: {
      jobs: [
        {
          id: "BB-999",
          source: "bb",
          title: "New Bank Job",
          category: "Bank",
          isMatch: true,
          deadline: "01/01/2027",
        },
      ],
      notices: [
        {
          id: "N-1",
          title: "Notice",
          pdfUrl: "https://erecruitment.bb.org.bd/n.pdf",
        },
      ],
      history: [
        {
          source: "bb",
          timestamp: "2026-11-10T00:00:00.000Z",
          durationSeconds: 12,
          trigger: "agent",
          stats: { jobs: 1 },
        },
      ],
    },
  };

  r = await call(handleControlApi, env, `/api/agent/commands/${scanId}/result`, {
    method: "POST",
    token: agentToken,
    body: scanResult,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.command.status, "done");
  assert.equal(r.body.command.result.jobs, 1);
  assert.equal(r.body.command.result.notices, 1);
  assert.equal(r.body.command.result.newMatches, 1);

  r = await call(handleControlApi, env, "/api/jobs?filter=bb", { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 1);
  assert.equal(r.body.jobs[0].id, "BB-999");
  assert.equal(r.body.jobs[0].isMatch, true);

  r = await call(handleControlApi, env, "/api/overview", { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.stats.totalJobs, 1);
  assert.equal(r.body.stats.bbJobs, 1);
  assert.equal(r.body.stats.matchedJobs, 1);
  assert.equal(r.body.stats.noticesCount, 1);
  assert.equal(r.body.stats.seenCount, 1);

  r = await call(handleControlApi, env, "/api/bb/notices", { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 1);

  // Duplicate scan result does not double-ingest.
  r = await call(handleControlApi, env, `/api/agent/commands/${scanId}/result`, {
    method: "POST",
    token: agentToken,
    body: scanResult,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.alreadyFinal, true);
  r = await call(handleControlApi, env, "/api/overview", { cookie });
  assert.equal(r.body.stats.totalJobs, 1);

  // Ingest endpoint token.
  r = await call(handleControlApi, env, "/api/ingest/jobs", {
    method: "POST",
    body: { jobs: [{ id: "GJOB1", title: "Teletalk Job", isMatch: false }] },
  });
  assert.equal(r.status, 401);

  r = await call(handleControlApi, env, "/api/ingest/jobs", {
    method: "POST",
    token: "test-ingest-token",
    body: { jobs: [{ id: "GJOB1", title: "Teletalk Job", isMatch: false }] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.jobs, 1);

  r = await call(handleControlApi, env, "/api/jobs?filter=all&search=Teletalk", {
    cookie,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 1);
  assert.equal(r.body.jobs[0].source, "teletalk");

  // Encrypted profile sync.
  r = await call(handleControlApi, env, "/api/profile", {
    method: "POST",
    cookie,
    body: { profile: { name: "Test", skills: ["JS"] } },
  });
  assert.equal(r.status, 200);

  const rawProfile = await env.DB.prepare(
    "SELECT data_enc FROM profiles WHERE user_email = ?"
  )
    .bind(EMAIL)
    .first();
  assert.ok(rawProfile.data_enc.startsWith("v1."));
  assert.ok(!rawProfile.data_enc.includes("Test"));

  r = await call(handleControlApi, env, "/api/profile", { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.exists, true);
  assert.equal(r.body.profile.name, "Test");

  r = await call(handleControlApi, env, "/api/profile", { method: "DELETE", cookie });
  assert.equal(r.status, 200);
  r = await call(handleControlApi, env, "/api/profile", { cookie });
  assert.equal(r.body.exists, false);

  // The profile page's fallback loader needs an explicit route.
  r = await call(handleControlApi, env, "/api/profile/load-example", {
    method: "POST",
    cookie,
  });
  assert.equal(r.status, 404);

  const envWithAssets = createEnv({
    ASSETS: {
      fetch: async () =>
        new Response(JSON.stringify({ name: "Example User", skills: ["JS"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    },
  });
  const assetsCookie = await sessionCookie(envWithAssets);
  r = await call(handleControlApi, envWithAssets, "/api/profile/load-example", {
    method: "POST",
    cookie: assetsCookie,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.profile.name, "Example User");

  // Keywords.
  r = await call(handleControlApi, env, "/api/keywords", {
    method: "POST",
    cookie,
    body: { keywords: { include: ["officer"], exclude: ["driver"] } },
  });
  assert.equal(r.status, 200);
  r = await call(handleControlApi, env, "/api/keywords", { cookie });
  assert.deepEqual(r.body.keywords, { include: ["officer"], exclude: ["driver"] });

  // Device rename/priority and revoke.
  r = await call(handleControlApi, env, `/api/devices/${deviceId}`, {
    method: "PATCH",
    cookie,
    body: { name: "Home 2", priority: 5 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.device.name, "Home 2");
  assert.equal(r.body.device.priority, 5);

  r = await call(handleControlApi, env, `/api/devices/${deviceId}`, {
    method: "DELETE",
    cookie,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.revoked, true);

  r = await call(handleControlApi, env, "/api/agent/heartbeat", {
    method: "POST",
    token: agentToken,
    body: {},
  });
  assert.equal(r.status, 401);

  // Rate-limit pairing codes (5 per hour).
  for (let i = 0; i < 4; i++) {
    r = await call(handleControlApi, env, "/api/devices/pair-code", {
      method: "POST",
      cookie,
    });
    assert.equal(r.status, 200);
  }
  r = await call(handleControlApi, env, "/api/devices/pair-code", {
    method: "POST",
    cookie,
  });
  assert.equal(r.status, 429);
});

test("review screenshots fall back to D1 when R2 is not configured", async () => {
  const env = createEnv({ BUCKET: undefined });
  const cookie = await sessionCookie(env);

  // Pair a device so it can claim a command and upload the screenshot.
  let r = await call(handleControlApi, env, "/api/devices/pair-code", {
    method: "POST",
    cookie,
  });
  assert.equal(r.status, 200);
  r = await call(handleControlApi, env, "/api/agent/register", {
    method: "POST",
    body: {
      code: r.body.code,
      name: "Laptop",
      platform: "win32",
      capabilities: ["playwright", "teletalk"],
      agentVersion: "1.0.0",
    },
  });
  assert.equal(r.status, 201);
  const agentToken = r.body.token;

  r = await call(handleControlApi, env, "/api/commands", {
    method: "POST",
    cookie,
    body: {
      type: "apply.prepare",
      payload: { jobId: "GJOB1", url: "http://bogmc.teletalk.com.bd/", postTitle: "Officer" },
    },
  });
  assert.equal(r.status, 201);
  const commandId = r.body.command.id;

  r = await call(handleControlApi, env, "/api/agent/claim", {
    method: "POST",
    token: agentToken,
    body: { agentVersion: "1.0.0" },
  });
  assert.equal(r.status, 200);

  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02, 0x03]);
  r = await call(handleControlApi, env, `/api/agent/commands/${commandId}/screenshot`, {
    method: "PUT",
    token: agentToken,
    headers: { "Content-Type": "image/jpeg" },
    body: bytes,
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.storage, "d1");
  assert.match(r.body.screenshotId, /^shot_/);

  const shotResponse = await handleControlApi(
    request(`/api/screenshots/${r.body.screenshotId}`, { cookie }),
    env,
    {}
  );
  assert.equal(shotResponse.status, 200);
  assert.equal(shotResponse.headers.get("Content-Type"), "image/jpeg");
  assert.deepEqual([...new Uint8Array(await shotResponse.arrayBuffer())], [...bytes]);
});
