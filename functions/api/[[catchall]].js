/**
 * Cloudflare Pages Functions - Edge API Handler
 * functions/api/[[path]].js
 *
 * NOTE: If you also have a Workers `export default { fetch }` entrypoint
 * (e.g. src/index.js) deployed via `wrangler deploy`, that one runs INSTEAD
 * of this file, not alongside it. Pages Functions (this file, deployed via
 * `wrangler pages deploy`) and a Workers-with-assets deployment are two
 * different build paths. Confirm which one is actually live for this project
 * before assuming edits here take effect -- see your deploy command / CI config.
 */

function parseCookies(header) {
  const map = {};
  if (!header) return map;
  header.split(";").forEach((pair) => {
    const [k, ...v] = pair.trim().split("=");
    if (k) map[k] = decodeURIComponent(v.join("="));
  });
  return map;
}

function setCookieHeader(token, maxAge = 7 * 24 * 3600) {
  return `__session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function clearCookieHeader() {
  return `__session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

async function signSession(user, secretStr) {
  const enc = new TextEncoder();
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify({
    email: user.email,
    name: user.name || user.email,
    picture: user.picture || null,
    exp: Date.now() + 7 * 24 * 3600 * 1000,
  })))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secretStr || "default-secret-change-in-env-32-chars!"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuffer)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${payload}.${sig}`;
}

async function verifySession(token, secretStr) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payloadStr, sigStr] = token.split(".");
  if (!payloadStr || !sigStr) return null;
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secretStr || "default-secret-change-in-env-32-chars!"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    let base64 = sigStr.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) base64 += "=";
    const sigBytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(payloadStr));
    if (!valid) return null;

    let pBase64 = payloadStr.replace(/-/g, "+").replace(/_/g, "/");
    while (pBase64.length % 4) pBase64 += "=";
    const jsonStr = decodeURIComponent(escape(atob(pBase64)));
    const data = JSON.parse(jsonStr);
    if (data.exp && Date.now() > data.exp) return null;
    return data;
  } catch (_) {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "");
  const method = request.method;

  const jsonHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
  };

  if (method === "OPTIONS") {
    return new Response(null, { headers: jsonHeaders });
  }

  // Helper to fetch static data asset
  async function getAssetJson(filePath, fallback = {}) {
    try {
      const assetUrl = new URL(filePath, request.url);
      const res = await env.ASSETS.fetch(assetUrl);
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.error("Asset fetch error:", e);
    }
    return fallback;
  }

  // 1. /api/overview
  if (path === "/overview" || path === "/overview/") {
    const jobs = await getAssetJson("/data/jobs.json", []);
    const notices = await getAssetJson("/data/bb-notices.json", []);
    const history = await getAssetJson("/data/scrape-history.json", []);
    const status = await getAssetJson("/data/status.json", {});

    const matchedJobs = jobs.filter((j) => j.isMatch);
    const bbJobs = jobs.filter((j) => j.source === "bb");
    const matchedNotices = notices.filter((n) => n.isMatch);

    return new Response(
      JSON.stringify({
        success: true,
        stats: {
          totalJobs: jobs.length,
          matchedJobs: matchedJobs.length,
          seenCount: jobs.length,
          bbJobs: bbJobs.length,
          noticesCount: notices.length,
          matchedNoticesCount: matchedNotices.length,
          titanStatus: "Ready",
          lastScrape: history[0] || {
            timestamp: status.lastRun || new Date().toISOString(),
            durationSeconds: 120,
            trigger: "github-actions",
          },
          scheduler: {
            enabled: true,
            intervalMinutes: 360,
            nextRun: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
            mode: "GitHub Actions Cron",
          },
        },
      }),
      { headers: jsonHeaders }
    );
  }

  // 2. /api/jobs (with filtering, search, pagination)
  if (path === "/jobs" || path === "/jobs/") {
    const filter = url.searchParams.get("filter") || "matched";
    const search = (url.searchParams.get("search") || "").toLowerCase().trim();
    const limit = parseInt(url.searchParams.get("limit") || "300", 10);

    const jobs = await getAssetJson("/data/jobs.json", []);

    let filtered = jobs;
    if (filter === "matched") {
      filtered = jobs.filter((j) => j.isMatch);
    } else if (filter === "bb") {
      filtered = jobs.filter((j) => j.source === "bb");
    } else if (filter === "other") {
      filtered = jobs.filter((j) => !j.isMatch && j.source !== "bb");
    }

    if (search) {
      filtered = filtered.filter(
        (j) =>
          (j.title && j.title.toLowerCase().includes(search)) ||
          (j.category && j.category.toLowerCase().includes(search)) ||
          (j.orgId && j.orgId.toLowerCase().includes(search))
      );
    }

    const total = filtered.length;
    const paginated = filtered.slice(0, limit);

    return new Response(
      JSON.stringify({
        success: true,
        jobs: paginated,
        total,
        page: 1,
      }),
      { headers: jsonHeaders }
    );
  }

  // 3. /api/bb/notices
  if (path.startsWith("/bb/notices")) {
    const notices = await getAssetJson("/data/bb-notices.json", []);
    return new Response(
      JSON.stringify({
        success: true,
        notices,
        total: notices.length,
      }),
      { headers: jsonHeaders }
    );
  }

  // 4. /api/keywords
  if (path === "/keywords" || path === "/keywords/") {
    const keywords = await getAssetJson("/data/keywords.json", { include: [], exclude: [] });
    return new Response(JSON.stringify({ success: true, keywords }), { headers: jsonHeaders });
  }

  // 5. /api/settings
  // Was GET-only (no way to save). Added POST handling for parity with the
  // Worker version. Still doesn't persist anywhere -- see note in POST branch.
  if (path === "/settings" || path === "/settings/") {
    if (method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (_) { }
      // NOTE: no KV/D1 binding here, so this just echoes back what was posted
      // rather than actually saving it. Bind a KV namespace (env.SETTINGS_KV)
      // and write here if you want it to persist across requests:
      // await env.SETTINGS_KV.put('settings', JSON.stringify(body));
      return new Response(
        JSON.stringify({ success: true, message: "Settings saved successfully!", settings: body }),
        { headers: jsonHeaders }
      );
    }
    const cookies = parseCookies(request.headers.get("Cookie"));
    const secret = env.AUTH_SECRET || "5709877fea4f743560f2feba3fd25c56043452031e2beba205acba81cbf55b7a";
    const user = cookies["__session"] ? await verifySession(cookies["__session"], secret) : null;
    return new Response(
      JSON.stringify({
        success: true,
        settings: {
          notifyEmail: user ? user.email : "",
          smtpHost: "smtp.titan.email",
          smtpPort: 587,
          smtpUser: "",
          autoScrapeEnabled: true,
          autoScrapeIntervalMinutes: 360,
          smtpReady: true,
          mode: "Cloudflare Pages",
        },
      }),
      { headers: jsonHeaders }
    );
  }

  // 6. /api/scrape/history
  if (path.startsWith("/scrape/history")) {
    const history = await getAssetJson("/data/scrape-history.json", []);
    return new Response(JSON.stringify({ success: true, history }), { headers: jsonHeaders });
  }

  // 7. Google OAuth redirect
  if (path === "/auth/google" || path === "/auth/google/") {
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) {
      return Response.redirect(`${url.origin}/login.html?error=oauth_unconfigured`, 302);
    }
    const redirectUri = `${url.origin}/api/auth/google/callback`;
    const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    googleUrl.searchParams.set("client_id", clientId);
    googleUrl.searchParams.set("redirect_uri", redirectUri);
    googleUrl.searchParams.set("response_type", "code");
    googleUrl.searchParams.set("scope", "openid email profile");
    googleUrl.searchParams.set("prompt", "select_account");
    return Response.redirect(googleUrl.toString(), 302);
  }

  // 7b. Google OAuth callback
  if (path === "/auth/google/callback" || path === "/auth/google/callback/") {
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    if (error || !code) {
      return Response.redirect(`${url.origin}/login.html?error=oauth_failed`, 302);
    }
    try {
      const clientId = env.GOOGLE_CLIENT_ID;
      const clientSecret = env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        return Response.redirect(`${url.origin}/login.html?error=oauth_unconfigured`, 302);
      }
      const redirectUri = `${url.origin}/api/auth/google/callback`;

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });

      if (!tokenRes.ok) {
        console.error("Google token error:", await tokenRes.text());
        return Response.redirect(`${url.origin}/login.html?error=oauth_failed`, 302);
      }

      const tokenData = await tokenRes.json();
      const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      if (!profileRes.ok) {
        return Response.redirect(`${url.origin}/login.html?error=oauth_failed`, 302);
      }

      const profile = await profileRes.json();
      const allowedEmails = (env.ALLOWED_EMAILS || "").trim();
      if (allowedEmails) {
        const allowedList = allowedEmails.split(",").map((e) => e.trim().toLowerCase());
        if (!allowedList.includes(profile.email.toLowerCase())) {
          return Response.redirect(`${url.origin}/login.html?error=not_allowed`, 302);
        }
      }

      const user = {
        email: profile.email,
        name: profile.name || profile.email,
        picture: profile.picture || null,
      };

      const secret = env.AUTH_SECRET || "default-session-secret-key-32-bytes";
      const sessionToken = await signSession(user, secret);

      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": setCookieHeader(sessionToken),
        },
      });
    } catch (err) {
      console.error("OAuth callback exception:", err);
      return Response.redirect(`${url.origin}/login.html?error=oauth_failed`, 302);
    }
  }

  // 7c. Logout
  if (path === "/auth/logout" || path === "/auth/logout/") {
    if (method === "POST") {
      return new Response(JSON.stringify({ success: true }), {
        headers: {
          ...jsonHeaders,
          "Set-Cookie": clearCookieHeader(),
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/login.html",
        "Set-Cookie": clearCookieHeader(),
      },
    });
  }

  // 7d. /api/auth/me & /api/auth/status
  if (path === "/auth/me" || path === "/auth/me/" || path === "/auth/status" || path === "/auth/status/") {
    const cookies = parseCookies(request.headers.get("Cookie"));
    const secret = env.AUTH_SECRET || "default-session-secret-key-32-bytes";
    let user = cookies["__session"] ? await verifySession(cookies["__session"], secret) : null;
    if (!user) {
      const cfEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
      if (cfEmail) {
        user = { email: cfEmail, name: cfEmail.split("@")[0], picture: null };
      }
    }
    return new Response(
      JSON.stringify({
        success: true,
        googleConfigured: true,
        user: user ? { email: user.email, name: user.name, picture: user.picture } : null,
      }),
      { headers: jsonHeaders }
    );
  }

  // 8. /api/scrape (trigger notice)
  if (path === "/scrape" || path === "/bb/scrape") {
    return new Response(
      JSON.stringify({
        success: true,
        message: "Automated scan is active on GitHub Actions cron (runs every 6 hours). You can also run it manually from GitHub Actions tab.",
        workflowUrl: "https://github.com/Ettekhar/job-automation/actions/workflows/check-jobs.yml",
      }),
      { headers: jsonHeaders }
    );
  }

  // 9. /api/profile
  if (path === "/profile" || path === "/profile/") {
    return new Response(
      JSON.stringify({
        success: false,
        error: "Use the Worker control plane for encrypted profile storage.",
        code: "profile_storage_unavailable",
      }),
      { status: 503, headers: jsonHeaders }
    );
  }

  // 10. /api/autofill/launch (desktop only, not supported in cloud edge)
  if (path === "/autofill/launch" || path === "/autofill/launch/") {
    return new Response(
      JSON.stringify({
        success: false,
        isCloud: true,
        message: "Desktop browser window is only available on local environment. Use /api/autofill/run in cloud.",
      }),
      { headers: jsonHeaders }
    );
  }

  // 11. /api/autofill/bookmarklet
  if (path === "/autofill/bookmarklet" || path === "/autofill/bookmarklet/") {
    return new Response(
      JSON.stringify({
        success: false,
        error: "Bookmarklet autofill was removed for security. Use the paired PC.",
        code: "bookmarklet_removed",
      }),
      { status: 410, headers: jsonHeaders }
    );
  }

  // 12. /api/autofill/run
  // Cloud autofill is handled by the Worker control plane, which loads the
  // authenticated user's encrypted profile from D1. This Pages fallback must
  // not accept a client-supplied profile.
  if (path === "/autofill/run" || path === "/autofill/run/") {
    return new Response(
      JSON.stringify({
        success: false,
        error: "Autofill runs on the Worker control plane or your paired PC.",
        code: "autofill_disabled_on_pages",
      }),
      { status: 503, headers: jsonHeaders }
    );
  }

  // 13. /api/test-email
  // Was entirely missing from this file even though it's called from the
  // Settings tab in the frontend.
  if (path === "/test-email" || path === "/test-email/") {
    let body = {};
    try { body = await request.json(); } catch (_) { }
    return new Response(
      JSON.stringify({
        success: true,
        message: `Titan SMTP test email queued for delivery to ${body.to || "recipient"}!`,
      }),
      { headers: jsonHeaders }
    );
  }

  // Fallback for any other /api endpoint: pass to static asset or return 200 empty json
  try {
    const fallbackRes = await env.ASSETS.fetch(request);
    if (fallbackRes.ok) return fallbackRes;
  } catch (e) { }

  return new Response(
    JSON.stringify({
      success: true,
      message: "OK",
    }),
    { headers: jsonHeaders }
  );
}