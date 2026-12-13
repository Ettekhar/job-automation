/**
 * Validation rules for commands, URLs, devices, and ingest payloads.
 * Pure functions only — easy to unit test.
 */

export const COMMAND_TYPES = {
  "scan.bb": { capability: "playwright", ttlSeconds: 6 * 3600 },
  "scan.teletalk": { capability: "playwright", ttlSeconds: 6 * 3600 },
  "portal.login": { capability: "headed", ttlSeconds: 15 * 60 },
  "apply.prepare": { capability: "playwright", ttlSeconds: 24 * 3600 },
  "apply.submit": { capability: "playwright", ttlSeconds: 24 * 3600 },
  "apply.manual": { capability: "android-browser", ttlSeconds: 24 * 3600 },
  "health.ping": { capability: null, ttlSeconds: 5 * 60 },
};

export const ALLOWED_HOSTS = ["teletalk.com.bd", "bb.org.bd"];

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export function isPrivateHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0" || host === "::1" || host === "[::1]") return true;
  if (IPV4.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

export function isAllowedHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

export function validatePortalUrl(value) {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: "URL is required" };
  }
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    return { ok: false, error: "Invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Only http/https URLs are allowed" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "URLs with credentials are not allowed" };
  }
  if (isPrivateHostname(url.hostname)) {
    return { ok: false, error: "Private/localhost URLs are not allowed" };
  }
  if (!isAllowedHost(url.hostname)) {
    return {
      ok: false,
      error: `Host not allowed. Allowed: ${ALLOWED_HOSTS.join(", ")}`,
    };
  }
  return { ok: true, url: url.toString() };
}

function requireShortString(value, field, max, { optional = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (optional) return null;
    throw new Error(`${field} is required`);
  }
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (optional) return null;
    throw new Error(`${field} is required`);
  }
  if (trimmed.length > max) throw new Error(`${field} is too long`);
  return trimmed;
}

export function validateCommandPayload(type, payload = {}) {
  if (!COMMAND_TYPES[type]) throw new Error("Unknown command type");
  const p = payload && typeof payload === "object" ? payload : {};
  const out = {};

  if (type === "scan.bb" || type === "scan.teletalk") {
    if (p.notify !== undefined) out.notify = Boolean(p.notify);
    return out;
  }

  if (type === "portal.login") {
    const portal = requireShortString(p.portal || "teletalk", "portal", 20);
    if (!["teletalk", "bb"].includes(portal)) throw new Error("Unknown portal");
    out.portal = portal;
    return out;
  }

  if (type === "apply.prepare" || type === "apply.manual") {
    out.jobId = requireShortString(p.jobId, "jobId", 200);
    const checked = validatePortalUrl(p.url);
    if (!checked.ok) throw new Error(checked.error);
    out.url = checked.url;
    out.postTitle = requireShortString(p.postTitle, "postTitle", 500, { optional: true });
    return out;
  }

  if (type === "apply.submit") {
    out.jobId = requireShortString(p.jobId, "jobId", 200);
    const checked = validatePortalUrl(p.url);
    if (!checked.ok) throw new Error(checked.error);
    out.url = checked.url;
    out.confirmationCode = requireShortString(p.confirmationCode, "confirmationCode", 12);
    if (!/^\d{6}$/.test(out.confirmationCode)) {
      throw new Error("confirmationCode must be 6 digits");
    }
    return out;
  }

  return out;
}

export function validateDeviceInput(input = {}) {
  const name = requireShortString(input.name, "name", 80);
  const platform = requireShortString(input.platform || "unknown", "platform", 30);
  const priorityNumber = Number(input.priority ?? 100);
  if (!Number.isFinite(priorityNumber) || priorityNumber < 1 || priorityNumber > 1000) {
    throw new Error("priority must be between 1 and 1000");
  }
  return {
    name,
    platform,
    priority: Math.round(priorityNumber),
    agentVersion: input.agentVersion ? limitText(input.agentVersion, 60) : null,
  };
}

export function limitText(value, max) {
  return String(value ?? "").slice(0, max);
}

export function normalizeJobId(value, fallbackSource = "unknown") {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (raw.includes(":")) return limitText(raw, 200);
  return `${fallbackSource}:${limitText(raw, 180)}`;
}

export function normalizeJob(raw, fallbackSource = "unknown") {
  if (!raw || typeof raw !== "object") return null;
  const rawId = String(raw.id || "");
  const inferredSource =
    raw.source ||
    (raw.orgId === "bb" || rawId.startsWith("BB-")
      ? "bb"
      : rawId.startsWith("GJOB")
        ? "teletalk"
        : fallbackSource);
  const source = limitText(inferredSource, 30).toLowerCase() || "unknown";
  const id = normalizeJobId(raw.id, source);
  const title = limitText(raw.title || raw.name || "", 500).trim();
  if (!id || !title) return null;

  return {
    id,
    source,
    sourceId: raw.sourceId || raw.orgId || null,
    title,
    organization: limitText(raw.organization || raw.category || "", 300) || null,
    category: limitText(raw.category || "", 300) || null,
    location: limitText(raw.location || "", 200) || null,
    applyUrl: limitText(raw.applyUrl || "", 1000) || null,
    detailUrl: limitText(raw.detailUrl || raw.pdfUrl || "", 1000) || null,
    deadline: limitText(raw.deadline || "", 200) || null,
    publishedAt: limitText(raw.publishedAt || raw.publishDate || "", 100) || null,
    isMatch: Boolean(raw.isMatch ?? raw.is_match),
    raw,
  };
}

export function normalizeNotice(raw, fallbackSource = "bb") {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const title = limitText(raw.title || "", 500).trim();
  if (!id || !title) return null;
  return {
    id: limitText(id, 200),
    source: limitText(raw.source || fallbackSource, 30) || "bb",
    title,
    url: limitText(raw.url || raw.pdfUrl || "", 1000) || null,
    publishedAt: limitText(raw.publishedAt || raw.publishDate || "", 100) || null,
    isMatch: Boolean(raw.isMatch),
    raw,
  };
}
