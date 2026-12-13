/** Small HTTP helpers for the Worker control API. */

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export function error(message, status = 400, code = "bad_request") {
  return json({ success: false, error: message, code }, status);
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch (_) {
    return null;
  }
}

export function methodNotAllowed(allowed = []) {
  return json(
    { success: false, error: "Method not allowed", code: "method_not_allowed" },
    405,
    allowed.length ? { Allow: allowed.join(", ") } : {}
  );
}

export function bearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

/**
 * Reject a state-changing cookie request when the browser tells us it came
 * from another origin. Requests without Origin (curl, agent, tests) pass.
 */
export function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(request.url).origin) return false;
    } catch (_) {
      return false;
    }
  }
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

export function chunk(array, size) {
  const list = Array.isArray(array) ? array : [];
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function limitString(value, max) {
  return String(value ?? "").slice(0, max);
}
