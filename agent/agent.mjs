#!/usr/bin/env node
/**
 * Job Automation local agent.
 *
 * Outbound-only: pairs once, polls the control plane for commands, executes
 * them with the existing scraper/Playwright code, streams logs, and reports
 * results. It never opens a listening port.
 */

import os from "node:os";
import path from "node:path";
import {
  AGENT_VERSION,
  REPO_ROOT,
  agentConfigPath,
  agentLogPath,
  helpText,
  loadConfig,
  normalizeBaseUrl,
  parseArgs,
} from "./config.mjs";
import { AgentApi } from "./api.mjs";
import { createLogger } from "./logger.mjs";
import { createEventStream } from "./lib/event-stream.mjs";
import { runScan } from "./executors/scan.mjs";
import { runAutofillPrepare } from "./executors/autofill.mjs";
import { runPortalLogin } from "./executors/login.mjs";
import { runPair } from "./pair.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serverTime() {
  return new Date().toISOString();
}

async function runCommand({ api, command, config, logger }) {
  const events = createEventStream({
    api,
    commandId: command.id,
    logger,
    flushIntervalMs: 2500,
  });
  const heartbeat = setInterval(() => {
    api.heartbeat({ agentVersion: AGENT_VERSION, commandId: command.id }).catch((err) => {
      if (err.name === "AgentAuthError") {
        logger.error("Heartbeat rejected; device may be revoked.");
      } else {
        logger.warn(`Heartbeat failed: ${err.message}`);
      }
    });
  }, config.heartbeatMs);
  heartbeat.unref?.();

  logger.info(`Starting command ${command.type} (${command.id})`);
  events.push("info", `Starting ${command.type}`);

  try {
    let outcome;

    if (command.type === "health.ping") {
      outcome = {
        status: "done",
        result: {
          ok: true,
          version: AGENT_VERSION,
          hostname: os.hostname(),
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          uptimeSeconds: Math.round(process.uptime()),
          serverTime: serverTime(),
        },
      };
    } else if (command.type === "scan.bb" || command.type === "scan.teletalk") {
      const fresh = await runScan({
        type: command.type,
        repoRoot: REPO_ROOT,
        onEvent: events.push,
      });
      outcome = { status: "done", result: fresh };
    } else if (command.type === "apply.prepare") {
      outcome = await runAutofillPrepare({
        command,
        config,
        repoRoot: REPO_ROOT,
        api,
        headless: config.headless,
        onEvent: events.push,
      });
    } else if (command.type === "portal.login") {
      outcome = await runPortalLogin({
        command,
        onEvent: events.push,
      });
    } else if (command.type === "apply.manual") {
      outcome = {
        status: "failed",
        error:
          "apply.manual is handled by the phone PWA. Desktop agents cannot claim it because it requires android-browser.",
      };
    } else if (command.type === "apply.submit") {
      outcome = {
        status: "failed",
        error: "Submit is disabled. Review and submit the application manually.",
      };
    } else {
      outcome = { status: "failed", error: `Unsupported command type: ${command.type}` };
    }

    if (outcome.screenshot) {
      try {
        events.push("info", "Uploading review screenshot...");
        const uploaded = await api.uploadScreenshot(command.id, outcome.screenshot, "image/jpeg");
        outcome.result = { ...(outcome.result || {}), screenshotId: uploaded.screenshotId };
        events.push("info", `Screenshot uploaded: ${uploaded.screenshotId}`);
      } catch (err) {
        logger.warn(`Screenshot upload failed: ${err.message}`);
        outcome.result = { ...(outcome.result || {}), screenshotError: err.message };
      }
    }

    await api.result(command.id, {
      status: outcome.status,
      result: outcome.result ?? null,
      error: outcome.error ?? null,
      retryable: Boolean(outcome.retryable),
    });
    events.push("info", `Finished with status: ${outcome.status}`);
    logger.info(`Command ${command.id} finished: ${outcome.status}`);
  } catch (err) {
    logger.error(`Command ${command.id} failed: ${err.message}`);
    events.push("error", err.message);

    if (err.name === "AgentAuthError") {
      throw err;
    }

    try {
      await api.result(command.id, {
        status: "failed",
        error: String(err.message || err).slice(0, 4000),
        retryable: false,
      });
    } catch (reportErr) {
      logger.error(`Could not report command failure: ${reportErr.message}`);
    }
  } finally {
    clearInterval(heartbeat);
    await events.close();
  }
}

async function runOnce({ api, config, logger }) {
  const claimed = await api.claim({ agentVersion: AGENT_VERSION });
  if (!claimed?.command) return false;
  await runCommand({ api, command: claimed.command, config, logger });
  return true;
}

/**
 * Pull the authoritative keywords/profile/applied records/settings from the
 * control plane. Runs whenever the agent comes online and then periodically,
 * so every device catches up after being offline.
 */
async function syncOnce({ api, config, logger }) {
  try {
    const data = await api.sync();
    const pollMs = Number(data?.settings?.pollMs);
    if (Number.isFinite(pollMs) && pollMs >= 2000) {
      config.pollMs = Math.min(pollMs, 60_000);
    }
    logger.info("Synced with control plane", {
      keywords: Array.isArray(data?.keywords?.include) ? data.keywords.include.length : 0,
      hasProfile: Boolean(data?.profile),
      appliedJobs: Array.isArray(data?.appliedJobs) ? data.appliedJobs.length : 0,
      scanIntervalMinutes: data?.settings?.scanIntervalMinutes || null,
    });
    return data;
  } catch (err) {
    if (err.name === "AgentAuthError") throw err;
    logger.warn(`Control-plane sync failed: ${err.message}`);
    return null;
  }
}

function installStopHandlers(logger) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    logger.info("Stop requested; finishing the current step.");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return () => stopping;
}

async function runLoop({ api, config, logger }) {
  const isStopping = installStopHandlers(logger);
  let backoff = 5000;
  let lastSync = 0;

  await syncOnce({ api, config, logger });
  lastSync = Date.now();

  while (!isStopping()) {
    try {
      const worked = await runOnce({ api, config, logger });
      backoff = 5000;
      if (isStopping()) break;

      // Re-pull cloud state at least every 30 minutes while online.
      if (Date.now() - lastSync > 30 * 60 * 1000) {
        await syncOnce({ api, config, logger });
        lastSync = Date.now();
      }

      if (!worked) {
        const jitter = Math.floor(Math.random() * 1000);
        await sleep(config.pollMs + jitter);
      }
    } catch (err) {
      if (err.name === "AgentAuthError") {
        logger.error("Device token was rejected. Pair this agent again with a fresh code.");
        process.exitCode = 1;
        return;
      }
      logger.warn(`Poll failed: ${err.message}. Retrying in ${Math.round(backoff / 1000)}s.`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
  logger.info("Agent stopped.");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(helpText());
    return;
  }

  if (args.pair) {
    if (!args.server || !args.code) {
      console.error("--pair requires --server <url> and --code <123456>.\n");
      console.log(helpText());
      process.exitCode = 1;
      return;
    }
    const { config, file } = await runPair({
      server: args.server,
      code: args.code,
      name: args.name,
      platform: args.platform,
      priority: args.priority,
      capabilities: args.capabilities,
      config: args.config,
      headed: args.headed,
      pollMs: args.pollMs,
    });
    console.log(`✅ Paired ${config.name} (${config.deviceId}) → ${file}`);
    return;
  }

  const config = await loadConfig({
    file: args.config ? path.resolve(args.config) : agentConfigPath(),
  });

  if (args.server) config.baseUrl = normalizeBaseUrl(args.server);
  if (args.token) config.token = String(args.token);
  if (args.pollMs) config.pollMs = Math.max(2000, Number(args.pollMs) || config.pollMs);
  if (args.headed) config.headless = false;
  if (args.headless) config.headless = true;

  const logger = createLogger({
    level: args.logLevel || config.logLevel || "info",
    file: agentLogPath(),
  });
  const api = new AgentApi(config);

  logger.info(`Job agent ${AGENT_VERSION} started`, {
    server: config.baseUrl,
    deviceId: config.deviceId,
    name: config.name,
    platform: config.platform,
    headless: config.headless,
    once: Boolean(args.once),
  });

  if (args.once) {
    await syncOnce({ api, config, logger });
    const worked = await runOnce({ api, config, logger });
    if (!worked) logger.info("No command queued.");
    await logger.flush();
    return;
  }

  await runLoop({ api, config, logger });
  await logger.flush();
}

main().catch(async (err) => {
  console.error(`Fatal agent error: ${err.stack || err.message}`);
  process.exitCode = 1;
});
