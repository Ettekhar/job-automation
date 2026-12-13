/** Agent configuration, argument parsing, and platform defaults. */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const AGENT_VERSION = "1.0.0";

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
    this.code = "config_error";
  }
}

export function agentHome(env = process.env) {
  if (env.JOB_AGENT_CONFIG_DIR) return path.resolve(env.JOB_AGENT_CONFIG_DIR);
  if (process.platform === "win32") {
    return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "job-agent");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "job-agent");
}

export function agentConfigPath(env = process.env) {
  return path.join(agentHome(env), "config.json");
}

export function agentLogPath(env = process.env) {
  return path.join(agentHome(env), "agent.log");
}

export function normalizeBaseUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) throw new ConfigError("Server URL is required (for example https://job-radar.example.workers.dev)");
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    throw new ConfigError(`Invalid server URL: ${value}`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ConfigError("Server URL must use http:// or https://");
  }
  if (url.username || url.password) {
    throw new ConfigError("Server URL must not contain credentials");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new ConfigError("Server URL must be an origin, for example https://job-radar.example.workers.dev");
  }
  return url.origin;
}

export function defaultPriority(platform = process.platform) {
  if (platform === "linux") return 10;
  if (platform === "win32" || platform === "darwin") return 20;
  if (platform === "android") return 90;
  return 100;
}

export function defaultCapabilities(platform = process.platform, headed = false) {
  const caps = ["playwright", "headless", "bb", "teletalk", "http"];
  if (headed || platform === "win32" || platform === "darwin") caps.push("headed");
  return caps;
}

export function parseArgs(argv = []) {
  const out = { _: [] };
  const booleans = new Set([
    "once",
    "headed",
    "headless",
    "pair",
    "help",
    "verbose",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) {
      out._.push(raw);
      continue;
    }
    const [key, inline] = raw.slice(2).split("=");
    const name = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) {
      out[name] = inline;
    } else if (booleans.has(key)) {
      out[name] = true;
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[name] = next;
        i++;
      } else {
        out[name] = true;
      }
    }
  }
  return out;
}

export async function loadConfig({ file = agentConfigPath() } = {}) {
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (_) {
    throw new ConfigError(
      `No agent config found at ${file}.\n` +
        "Pair this computer first: npm run agent:pair -- --server <worker-url> --code <six-digit-code>"
    );
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (_) {
    throw new ConfigError(`Agent config is not valid JSON: ${file}`);
  }

  if (!config.baseUrl || !config.token || !config.deviceId) {
    throw new ConfigError(
      `Agent config is incomplete (${file}). Run npm run agent:pair again.`
    );
  }
  config.baseUrl = normalizeBaseUrl(config.baseUrl);
  config.headless = config.headless !== false;
  config.pollMs = Math.max(2000, Number(config.pollMs) || 8000);
  config.heartbeatMs = Math.max(10000, Number(config.heartbeatMs) || 30000);
  return config;
}

export async function saveConfig(config, { file = agentConfigPath() } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(config, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return file;
}

export function helpText() {
  return `Job Automation local agent

Usage:
  node agent/agent.mjs [options]
  node agent/pair.mjs --server <url> --code <123456> [options]

Options:
  --once                 Run one poll/command cycle and exit
  --config <path>        Alternative config file
  --server <url>         Override control-plane URL
  --token <token>        Override device token (prefer the config file)
  --poll-ms <ms>         Poll interval (default 8000)
  --headed               Run Playwright with a visible browser
  --headless             Force headless Playwright
  --log-level <level>    debug | info | warn | error
  --pair                 Pair using --server and --code, then exit
  --help                 Show this help`;
}
