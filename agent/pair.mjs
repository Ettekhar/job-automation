#!/usr/bin/env node
/** Pair this computer with the control plane and save the device token. */

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_VERSION,
  agentConfigPath,
  defaultCapabilities,
  defaultPriority,
  helpText,
  normalizeBaseUrl,
  parseArgs,
  saveConfig,
} from "./config.mjs";
import { pairAgent } from "./api.mjs";

export async function runPair(options) {
  const server = normalizeBaseUrl(options.server);
  const code = String(options.code || "").trim();
  if (!/^\d{6}$/.test(code)) {
    throw new Error("A six-digit pairing code is required (--code 123456).");
  }

  const name = options.name || os.hostname();
  const platform = options.platform || process.platform;
  const priority = Number(options.priority) || defaultPriority(platform);
  const capabilities =
    options.capabilities || defaultCapabilities(platform, Boolean(options.headed)).join(",");

  const result = await pairAgent({
    server,
    code,
    name,
    platform,
    priority,
    capabilities,
    agentVersion: AGENT_VERSION,
  });

  const config = {
    baseUrl: result.baseUrl,
    deviceId: result.deviceId,
    token: result.token,
    name,
    platform,
    priority,
    capabilities,
    agentVersion: AGENT_VERSION,
    headless: !options.headed,
    pollMs: Number(options.pollMs) || 8000,
    pairedAt: new Date().toISOString(),
  };
  const file = await saveConfig(config, {
    file: options.config ? path.resolve(options.config) : agentConfigPath(),
  });

  return { config, file, device: result.device };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(helpText());
    return;
  }
  if (!args.server || !args.code) {
    console.error("Both --server and --code are required.\n");
    console.log(helpText());
    process.exitCode = 1;
    return;
  }

  try {
    const { config, file, device } = await runPair({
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
    console.log("");
    console.log("✅ Paired successfully.");
    console.log(`   Device: ${device?.name || config.name} (${config.deviceId})`);
    console.log(`   Server: ${config.baseUrl}`);
    console.log(`   Config: ${file}`);
    console.log("");
    console.log("Start the agent with:");
    console.log("   npm run agent");
    console.log("");
    console.log("For a one-shot test:");
    console.log("   npm run agent -- --once");
  } catch (err) {
    console.error(`❌ Pairing failed: ${err.message}`);
    if (err.status) console.error(`   HTTP ${err.status}`);
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  main();
}
