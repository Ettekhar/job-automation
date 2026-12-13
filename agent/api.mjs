/** HTTP client used by the local agent. */

import { AGENT_VERSION, normalizeBaseUrl } from "./config.mjs";

export class AgentAuthError extends Error {
  constructor(message, body) {
    super(message);
    this.name = "AgentAuthError";
    this.code = "agent_unauthorized";
    this.body = body;
  }
}

export class AgentApiError extends Error {
  constructor(message, { status = 0, code = "agent_api_error", body = null, cause = null } = {}) {
    super(message);
    this.name = "AgentApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.cause = cause;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(attempt) {
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
}

async function parseResponse(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const body = await parseResponse(res);
  return { res, body };
}

export async function pairAgent({
  server,
  code,
  name,
  platform = process.platform,
  priority,
  capabilities,
  agentVersion = AGENT_VERSION,
}) {
  const baseUrl = normalizeBaseUrl(server);
  const { res, body } = await fetchJson(new URL("/api/agent/register", `${baseUrl}/`), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": `job-agent/${agentVersion}`,
    },
    body: JSON.stringify({
      code: String(code || "").trim(),
      name,
      platform,
      priority,
      capabilities,
      agentVersion,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const message = body?.error || `Pairing failed (HTTP ${res.status})`;
    throw new AgentApiError(message, {
      status: res.status,
      code: body?.code || "pairing_failed",
      body,
    });
  }
  return { baseUrl, ...body };
}

export class AgentApi {
  constructor(config) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.token = config.token;
    this.agentVersion = config.agentVersion || AGENT_VERSION;
    this.timeoutMs = Number(config.timeoutMs) || 45_000;
  }

  headers(extra = {}) {
    return {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
      "User-Agent": `job-agent/${this.agentVersion}`,
      ...extra,
    };
  }

  async request(path, { method = "GET", body, headers = {}, retries = 2, timeoutMs } = {}) {
    let attempt = 0;
    while (true) {
      try {
        const { res, body: data } = await fetchJson(new URL(path, `${this.baseUrl}/`), {
          method,
          headers: this.headers({
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...headers,
          }),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
          throw new AgentAuthError(data?.error || "Agent token rejected", data);
        }
        if (!res.ok) {
          const retryable = res.status === 429 || res.status >= 500;
          if (retryable && attempt < retries) {
            await sleep(backoff(attempt));
            attempt++;
            continue;
          }
          throw new AgentApiError(data?.error || `HTTP ${res.status}`, {
            status: res.status,
            code: data?.code || "http_error",
            body: data,
          });
        }
        return data;
      } catch (err) {
        if (err instanceof AgentAuthError || err instanceof AgentApiError) throw err;
        if (attempt < retries) {
          await sleep(backoff(attempt));
          attempt++;
          continue;
        }
        throw new AgentApiError(`Network error: ${err.message}`, { cause: err });
      }
    }
  }

  health() {
    return this.request("/api/health", { retries: 1 });
  }

  heartbeat({ agentVersion = this.agentVersion, commandId } = {}) {
    return this.request("/api/agent/heartbeat", {
      method: "POST",
      body: { agentVersion, commandId },
    });
  }

  claim({ agentVersion = this.agentVersion } = {}) {
    return this.request("/api/agent/claim", {
      method: "POST",
      body: { agentVersion },
    });
  }

  events(commandId, events) {
    return this.request(`/api/agent/commands/${encodeURIComponent(commandId)}/events`, {
      method: "POST",
      body: { events },
      retries: 1,
    });
  }

  result(commandId, payload) {
    return this.request(`/api/agent/commands/${encodeURIComponent(commandId)}/result`, {
      method: "POST",
      body: payload,
      retries: 1,
    });
  }

  sync() {
    return this.request("/api/agent/sync");
  }

  async uploadScreenshot(commandId, buffer, contentType = "image/jpeg") {
    const url = new URL(
      `/api/agent/commands/${encodeURIComponent(commandId)}/screenshot`,
      `${this.baseUrl}/`
    );
    let attempt = 0;
    while (true) {
      try {
        const { res, body } = await fetchJson(url, {
          method: "PUT",
          headers: this.headers({ "Content-Type": contentType }),
          body: buffer,
          signal: AbortSignal.timeout(60_000),
        });
        if (res.status === 401 || res.status === 403) {
          throw new AgentAuthError(body?.error || "Agent token rejected", body);
        }
        if (!res.ok) {
          if ((res.status === 429 || res.status >= 500) && attempt < 1) {
            await sleep(backoff(attempt));
            attempt++;
            continue;
          }
          throw new AgentApiError(body?.error || `Screenshot upload failed (HTTP ${res.status})`, {
            status: res.status,
            code: body?.code || "screenshot_failed",
            body,
          });
        }
        return body;
      } catch (err) {
        if (err instanceof AgentAuthError || err instanceof AgentApiError) throw err;
        if (attempt < 1) {
          await sleep(backoff(attempt));
          attempt++;
          continue;
        }
        throw new AgentApiError(`Screenshot upload network error: ${err.message}`, { cause: err });
      }
    }
  }
}
