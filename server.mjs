import "dotenv/config";
import express from "express";
import cookieParser from "cookie-parser";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import os from "node:os";
import {
  getStoredJobs,
  getScrapeHistory,
  getKeywords,
  saveKeywords,
  getSettings,
  saveSettings,
  SEEN_PATH,
  readJson,
  writeJson,
  bulkUpsertJobs,
  getNotices,
  saveNotices,
  getProfile,
  getProfileExample,
  saveProfile,
  deleteProfile,
  getAppliedJobs,
  saveAppliedJobs,
  addOrUpdateAppliedJob,
  updateAppliedJob,
  deleteAppliedJob,
  getSeenNotices,
  saveSeenNotices,
} from "./scripts/lib/store.mjs";
import { runScraper } from "./scripts/lib/scraperCore.mjs";
import { pushSnapshot, resolveSyncConfig } from "./scripts/lib/cloudSync.mjs";
import { testSmtpConnection, notifyJob, notifyBankNotice, formatDate } from "./scripts/notify.mjs";
import { getAIConfig, saveAIConfig, testAIProvider } from "./scripts/lib/aiService.mjs";
import {
  BRIDGE_APP_ID,
  applyBridgeCors,
  bridgeTokenMatches,
  isOriginAllowed,
  resolveAllowedOrigins,
} from "./scripts/lib/bridge.mjs";
import { scrapeBBJobs, scrapeBSCSNotices } from "./scripts/lib/bbScraper.mjs";
import { chromium } from "playwright";
import {
  generateToken,
  verifyToken,
  setSessionCookie,
  clearSessionCookie,
  authMiddleware,
  isEmailAllowed,
  getGoogleAuthUrl,
  exchangeGoogleCode,
} from "./scripts/lib/auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(cookieParser());

// Static assets (pages + the pre-built fallback JSON snapshots). IMPORTANT:
// never let a file in public/api/* shadow the live /api routes — otherwise
// GET endpoints would silently serve stale build snapshots instead of data.
const publicStatic = express.static(path.join(__dirname, "public"));
app.use((req, res, next) => {
  if (req.path === "/api" || req.path.startsWith("/api/")) return next();
  return publicStatic(req, res, next);
});

// Serve login page at /login (also available as /login.html via static)
app.get("/login", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

// State in-memory for active scrape and SSE subscribers
let isScraping = false;
let currentScrapePromise = null;
let liveLogs = [];
let sseClients = [];
let schedulerTimer = null;
let nextScheduledRunTime = null;

function broadcastLog(logEntry) {
  liveLogs.push(logEntry);
  if (liveLogs.length > 200) liveLogs.shift();

  const data = JSON.stringify(logEntry);
  sseClients.forEach((res) => {
    res.write(`data: ${data}\n\n`);
  });
}

// -------------------------------------------------------------
// Scheduler Logic
// -------------------------------------------------------------
async function initScheduler() {
  const settings = await getSettings();
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }

  if (settings.autoScrapeEnabled && settings.autoScrapeIntervalMinutes > 0) {
    const intervalMs = settings.autoScrapeIntervalMinutes * 60 * 1000;

    // Check when the last scrape occurred to determine true next run
    const history = await getScrapeHistory(1);
    const lastRunTimestamp = history[0]?.timestamp ? new Date(history[0].timestamp).getTime() : 0;
    const elapsedSinceLastRun = Date.now() - lastRunTimestamp;

    if (lastRunTimestamp > 0 && elapsedSinceLastRun < intervalMs) {
      nextScheduledRunTime = new Date(lastRunTimestamp + intervalMs).toISOString();
    } else {
      // Overdue or initial run: schedule shortly (15s) after server boot
      nextScheduledRunTime = new Date(Date.now() + 15 * 1000).toISOString();
    }

    console.log(`[Scheduler] Auto-scrape enabled: runs every ${settings.autoScrapeIntervalMinutes}m (${(settings.autoScrapeIntervalMinutes / 60).toFixed(1)}h).`);
    console.log(`[Scheduler] Next run at: ${formatDate(nextScheduledRunTime)}`);

    // Heartbeat check every 60s: protects against Windows sleep, hibernate, and clock drift
    schedulerTimer = setInterval(async () => {
      if (isScraping) return;

      const currentSettings = await getSettings();
      if (!currentSettings.autoScrapeEnabled || !currentSettings.autoScrapeIntervalMinutes) {
        return;
      }

      const checkHistory = await getScrapeHistory(1);
      const lastScrapeTime = checkHistory[0]?.timestamp ? new Date(checkHistory[0].timestamp).getTime() : 0;
      const targetInterval = currentSettings.autoScrapeIntervalMinutes * 60 * 1000;

      if (Date.now() - lastScrapeTime >= targetInterval) {
        console.log("[Scheduler] Interval elapsed. Triggering automatic scheduled job scrape...");
        try {
          await executeScrape({ dryRun: false, ignoreSeen: false, trigger: "scheduler" });
        } catch (err) {
          console.error("[Scheduler] Scrape execution error:", err);
        }
      }

      // Update next scheduled run display time for dashboard
      const freshHistory = await getScrapeHistory(1);
      const latestTime = freshHistory[0]?.timestamp ? new Date(freshHistory[0].timestamp).getTime() : Date.now();
      nextScheduledRunTime = new Date(latestTime + targetInterval).toISOString();
    }, 60 * 1000);
  } else {
    nextScheduledRunTime = null;
    console.log("[Scheduler] Auto-scrape is disabled.");
  }
}

async function executeScrape(options = {}) {
  if (isScraping) {
    return { success: false, message: "Scraper is already currently executing." };
  }

  isScraping = true;
  liveLogs = [];
  broadcastLog({ time: new Date().toLocaleTimeString(), message: `Starting scrape (${options.dryRun ? 'Dry Run' : 'Live Mode'})...` });

  currentScrapePromise = runScraper({
    dryRun: options.dryRun || false,
    ignoreSeen: options.ignoreSeen || false,
    verbose: true,
    onProgress: (entry) => {
      broadcastLog(entry);
    },
  })
    .then((summary) => {
      isScraping = false;
      broadcastLog({ time: new Date().toLocaleTimeString(), message: "Scrape finished successfully!", isComplete: true, summary });
      return summary;
    })
    .catch((err) => {
      isScraping = false;
      broadcastLog({ time: new Date().toLocaleTimeString(), message: `Scrape failed: ${err.message}`, isError: true });
      throw err;
    });

  return currentScrapePromise;
}

// -------------------------------------------------------------
// AUTH Routes (public — no authMiddleware here)
// -------------------------------------------------------------

// Status: Is Google configured? Is the user logged in?
app.get("/api/auth/status", async (req, res) => {
  const googleConfigured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
  const token = req.cookies?.["__session"];
  const user = token ? await verifyToken(token) : null;
  res.json({ googleConfigured, user: user ? { email: user.email, name: user.name, picture: user.picture } : null });
});

// Helper to get Google OAuth callback URL
function getCallbackUrl(req) {
  if (process.env.GOOGLE_CALLBACK_URL) {
    return process.env.GOOGLE_CALLBACK_URL;
  }
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
  const rawHost = req.headers["x-forwarded-host"] || req.headers.host || "localhost:3000";
  // Normalize 127.0.0.1 to localhost for local dev matching Google credentials
  const host = rawHost.replace(/^127\.0\.0\.1/, "localhost");
  return `${proto}://${host}/api/auth/google/callback`;
}

// Google OAuth redirect
app.get("/api/auth/google", (req, res) => {
  try {
    const callbackUrl = getCallbackUrl(req);
    const url = getGoogleAuthUrl(null, callbackUrl);
    res.redirect(url);
  } catch (err) {
    console.error("[Auth] Google redirect error:", err.message);
    res.redirect("/login?error=oauth_failed");
  }
});

// Google OAuth callback
app.get("/api/auth/google/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error || !code) {
    return res.redirect("/login?error=oauth_failed");
  }
  try {
    const callbackUrl = getCallbackUrl(req);
    const userInfo = await exchangeGoogleCode(code, callbackUrl);
    if (!isEmailAllowed(userInfo.email)) {
      console.warn(`[Auth] Blocked login for non-allowed email: ${userInfo.email}`);
      return res.redirect("/login?error=not_allowed");
    }
    const token = await generateToken(userInfo);
    setSessionCookie(res, token);
    console.log(`[Auth] Google login: ${userInfo.email}`);
    res.redirect("/");
  } catch (err) {
    console.error("[Auth] Google callback error:", err.message);
    res.redirect("/login?error=oauth_failed");
  }
});

// Local password login
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body || {};
  const expectedUser = process.env.DASHBOARD_USER || "admin";
  const expectedPass = process.env.DASHBOARD_PASS;

  if (!expectedPass) {
    return res.status(503).json({ success: false, error: "Local login is not configured. Set DASHBOARD_PASS in .env" });
  }

  if (username !== expectedUser || password !== expectedPass) {
    return res.status(401).json({ success: false, error: "Invalid username or password." });
  }

  const token = await generateToken({ email: `${username}@local`, name: username, picture: null });
  setSessionCookie(res, token);
  console.log(`[Auth] Local login: ${username}`);
  res.json({ success: true, user: { email: `${username}@local`, name: username } });
});

// Logout
app.get("/api/auth/logout", (req, res) => {
  clearSessionCookie(res);
  res.redirect("/login");
});

app.post("/api/auth/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ success: true });
});

// Current user info
app.get("/api/auth/me", authMiddleware, (req, res) => {
  res.json({ success: true, user: req.user });
});

// -------------------------------------------------------------
// Local PC bridge
//
// The hosted Cloudflare dashboard calls these routes cross-origin when it
// finds this server on the visitor's machine (http://127.0.0.1:<port>). They
// let the hosted "Scrape Now" / "Autofill" buttons run on this PC. Access is
// limited to the configured control-plane origin plus loopback, and an
// optional shared token (LOCAL_BRIDGE_TOKEN).
// -------------------------------------------------------------
const BRIDGE_ALLOWED_ORIGINS = resolveAllowedOrigins({
  workerUrl: process.env.WORKER_URL || "",
  extra: process.env.BRIDGE_ALLOWED_ORIGINS || "",
});
const BRIDGE_TOKEN = process.env.LOCAL_BRIDGE_TOKEN || "";

function bridgePingHandler(req, res) {
  res.set("Cache-Control", "no-store");
  res.json({
    success: true,
    app: BRIDGE_APP_ID,
    ok: true,
    local: true,
    host: os.hostname(),
    platform: process.platform,
    version: process.env.npm_package_version || "1.0.0",
    isScraping,
    tokenRequired: Boolean(BRIDGE_TOKEN),
    capabilities: ["scrape", "bb-scrape", "scrape-status", "autofill"],
    time: new Date().toISOString(),
  });
}

function bridgeScrapeStatusHandler(req, res) {
  res.set("Cache-Control", "no-store");
  res.json({ success: true, isScraping, logs: liveLogs, nextScheduledRunTime });
}

function bridgeAutofillLogsHandler(req, res) {
  res.set("Cache-Control", "no-store");
  res.json({ success: true, logs: autofillLogsHistory });
}

app.use((req, res, next) => {
  if (!req.path.startsWith("/api/bridge")) return next();
  const origin = String(req.headers.origin || "");
  if (!isOriginAllowed(origin, BRIDGE_ALLOWED_ORIGINS)) {
    return res
      .status(403)
      .json({ success: false, error: "Origin not allowed for the local bridge." });
  }
  applyBridgeCors(res, origin);
  if (req.method === "OPTIONS") return res.sendStatus(204);
  const isPing = req.path === "/api/bridge/ping" || req.path === "/api/bridge/ping/";
  if (!isPing && !bridgeTokenMatches(req.headers["x-bridge-token"], BRIDGE_TOKEN)) {
    return res.status(401).json({ success: false, error: "Invalid local bridge token." });
  }
  return next();
});

app.get("/api/bridge/ping", bridgePingHandler);
app.post("/api/bridge/scrape", startScrapeHandler);
app.post("/api/bridge/bb/scrape", startBBScrapeHandler);
app.get("/api/bridge/scrape/status", bridgeScrapeStatusHandler);
app.post("/api/bridge/autofill", autofillLaunchHandler);
app.get("/api/bridge/autofill/logs", bridgeAutofillLogsHandler);

// -------------------------------------------------------------
// Protect all remaining /api/* routes with authMiddleware
// -------------------------------------------------------------
app.use("/api", authMiddleware);

// Health endpoint for the local dashboard. Device pairing and the command
// queue are provided by the Cloudflare Worker control plane, not this server.
app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    ok: true,
    d1: false,
    r2: false,
    agentsOnline: 0,
    controlPlane: false,
    local: true,
    time: new Date().toISOString(),
  });
});

// -------------------------------------------------------------
// REST API Endpoints
// -------------------------------------------------------------

// 1. Overview stats
app.get("/api/overview", async (req, res) => {
  try {
    const [jobs, history, seenList, keywords, settings, notices, currentProfile] = await Promise.all([
      getStoredJobs(),
      getScrapeHistory(1),
      readJson(SEEN_PATH, []),
      getKeywords(),
      getSettings(),
      getNotices(),
      getProfile(),
    ]);

    const totalJobs = jobs.length;
    const matchedJobs = jobs.filter((j) => j.isMatch).length;
    const bbJobs = jobs.filter((j) => j.source === "bb").length;
    const noticesCount = notices.length;
    const matchedNoticesCount = notices.filter((n) => n.isMatch).length;
    const lastScrape = history[0] || null;

    // Today's jobs
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const newToday = jobs.filter((j) => new Date(j.firstSeenAt) >= startOfToday).length;

    res.json({
      success: true,
      stats: {
        totalJobs,
        matchedJobs,
        bbJobs,
        noticesCount,
        matchedNoticesCount,
        seenCount: seenList.length,
        newToday,
        keywordsCount: keywords.length,
        hasProfile: Boolean(currentProfile),
        profileName: currentProfile?.name_en || null,
      },
      lastScrape: lastScrape
        ? {
          timestamp: lastScrape.timestamp,
          durationSeconds: lastScrape.durationSeconds,
          circularsScanned: lastScrape.circularsScanned,
          totalPostsFound: lastScrape.totalPostsFound,
          matchedPosts: lastScrape.matchedPosts,
          newMatchingPosts: lastScrape.newMatchingPosts,
          status: lastScrape.status,
        }
        : null,
      scraper: {
        isScraping,
        logsCount: liveLogs.length,
      },
      scheduler: {
        enabled: settings.autoScrapeEnabled,
        intervalMinutes: settings.autoScrapeIntervalMinutes,
        nextRunTime: nextScheduledRunTime,
      },
      smtp: {
        host: settings.smtpHost || process.env.SMTP_HOST || "smtp.titan.email",
        port: settings.smtpPort || parseInt(process.env.SMTP_PORT || "587", 10),
        user: settings.smtpUser || process.env.SMTP_USER || "taion@razibmarketing.net",
        notifyEmail: settings.notifyEmail || process.env.NOTIFY_EMAIL || "taion@razibmarketing.net",
        configured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Jobs list with search & filters
app.get("/api/jobs", async (req, res) => {
  try {
    const { filter = "matched", q = "", org = "", source = "", limit = 200 } = req.query;
    let jobs = await getStoredJobs();

    // Source filter (e.g. source=bb or source=teletalk)
    if (source === "bb") {
      jobs = jobs.filter((j) => j.source === "bb");
    } else if (source === "teletalk") {
      jobs = jobs.filter((j) => j.source !== "bb");
    }

    if (filter === "matched") {
      jobs = jobs.filter((j) => j.isMatch);
    } else if (filter === "unmatched") {
      jobs = jobs.filter((j) => !j.isMatch);
    } else if (filter === "bb") {
      jobs = jobs.filter((j) => j.source === "bb");
    }

    if (org) {
      jobs = jobs.filter((j) => (j.category || "").toLowerCase().includes(org.toLowerCase()));
    }

    if (q) {
      const search = q.toLowerCase();
      jobs = jobs.filter(
        (j) =>
          (j.title && j.title.toLowerCase().includes(search)) ||
          (j.category && j.category.toLowerCase().includes(search)) ||
          (j.id && j.id.toLowerCase().includes(search)) ||
          (j.matchedKeywords && j.matchedKeywords.some((k) => k.toLowerCase().includes(search)))
      );
    }

    res.json({
      success: true,
      total: jobs.length,
      jobs: jobs.slice(0, parseInt(limit, 10)),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: escape user-entered Job IDs before embedding them in a RegExp.
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Helper: match notices against user's applied jobs and notify via email for new ones
async function matchAndNotifyAppliedNotices(notices, notifyEmail = null) {
  const appliedJobs = await getAppliedJobs();
  if (!appliedJobs || appliedJobs.length === 0) {
    return notices;
  }

  const seenNoticesList = await getSeenNotices();
  const seenNotices = new Set(seenNoticesList);
  const recipient = notifyEmail || process.env.NOTIFY_EMAIL || "taion@razibmarketing.net";

  const enriched = notices.map((notice) => {
    const nJobId = String(notice.jobId || "").trim().toLowerCase();
    const nTitle = String(notice.title || "").toLowerCase();

    // Match priority: Job ID code match (e.g. 10225, 10226), then title match
    const match = appliedJobs.find((app) => {
      const appJobId = String(app.jobId || "").trim().toLowerCase();
      if (appJobId && nJobId && appJobId === nJobId) return true;
      if (appJobId && appJobId.length >= 3) {
        const re = new RegExp(`\\b${escapeRegExp(appJobId)}\\b`, "i");
        if (re.test(nTitle)) return true;
      }
      return false;
    });

    if (match) {
      return {
        ...notice,
        isAppliedMatch: true,
        appliedJobId: match.jobId,
        appliedJobTitle: match.title,
        appliedJobOrg: match.organization,
        appliedJobRoll: match.rollNo || "",
        appliedJobTracking: match.trackingNo || "",
        appliedJobNotes: match.notes || "",
        appliedJob: match,
      };
    }

    return {
      ...notice,
      isAppliedMatch: false,
    };
  });

  // Check if any matching applied notices need to be notified via email
  for (const notice of enriched) {
    if (notice.isAppliedMatch && notice.appliedJob) {
      const noticeKey = `notice_${notice.id || notice.jobId}_${notice.publishDate || ""}`;
      if (!seenNotices.has(noticeKey)) {
        try {
          console.log(`[BB Notice Alert] 🚨 Found notice for Applied Job ID ${notice.appliedJob.jobId}! Sending alert email to ${recipient}...`);
          const res = await notifyBankNotice(notice, notice.appliedJob, recipient);
          if (res.success) {
            seenNotices.add(noticeKey);
            broadcastLog({
              time: new Date().toLocaleTimeString(),
              message: `⭐ [BB Alert] Email sent to ${recipient} for Applied Job (${notice.appliedJob.jobId}): "${notice.title.slice(0, 50)}..."`,
            });
          }
        } catch (err) {
          console.error(`[BB Notice Alert] Failed to send email:`, err);
        }
      }
    }
  }

  await saveSeenNotices(Array.from(seenNotices));
  return enriched;
}

// 2b. Bangladesh Bank BSCS Notices (with Applied Jobs matching)
app.get("/api/bb/notices", async (req, res) => {
  try {
    const { filter = "all", q = "", limit = 200 } = req.query;
    let notices = await getNotices();
    const appliedJobs = await getAppliedJobs();

    // Enrich with current applied job matches in real-time
    notices = notices.map((n) => {
      const nJobId = String(n.jobId || "").trim().toLowerCase();
      const nTitle = String(n.title || "").toLowerCase();

      const match = appliedJobs.find((app) => {
        const appJobId = String(app.jobId || "").trim().toLowerCase();
        if (appJobId && nJobId && appJobId === nJobId) return true;
        if (appJobId && appJobId.length >= 3) {
          const re = new RegExp(`\\b${escapeRegExp(appJobId)}\\b`, "i");
          if (re.test(nTitle)) return true;
        }
        return false;
      });

      if (match) {
        return {
          ...n,
          isAppliedMatch: true,
          appliedJobId: match.jobId,
          appliedJobTitle: match.title,
          appliedJobOrg: match.organization,
          appliedJobRoll: match.rollNo || "",
          appliedJobTracking: match.trackingNo || "",
          appliedJob: match,
        };
      }
      return { ...n, isAppliedMatch: false };
    });

    const totalCount = notices.length;
    const matchedCount = notices.filter((n) => n.isMatch).length;
    const appliedMatchesCount = notices.filter((n) => n.isAppliedMatch).length;

    if (filter === "matched") {
      notices = notices.filter((n) => n.isMatch);
    } else if (filter === "applied") {
      notices = notices.filter((n) => n.isAppliedMatch);
    }

    if (q) {
      const search = q.toLowerCase();
      notices = notices.filter(
        (n) =>
          (n.title && n.title.toLowerCase().includes(search)) ||
          (n.circularFor && n.circularFor.toLowerCase().includes(search)) ||
          (n.jobId && String(n.jobId).toLowerCase().includes(search)) ||
          (n.appliedJobTitle && n.appliedJobTitle.toLowerCase().includes(search)) ||
          (n.matchedKeywords && n.matchedKeywords.some((k) => k.toLowerCase().includes(search)))
      );
    }

    res.json({
      success: true,
      total: totalCount,
      matched: matchedCount,
      appliedMatches: appliedMatchesCount,
      appliedJobsCount: appliedJobs.length,
      notices: notices.slice(0, parseInt(limit, 10)),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2c. Applied Jobs Management API (bank/BB + Teletalk)
async function enrichAppliedJobs(appliedJobs) {
  const notices = await getNotices();

  return appliedJobs.map((app) => {
    const appJobId = String(app.jobId || "").trim().toLowerCase();
    const matchingNotices = notices.filter((n) => {
      const nJobId = String(n.jobId || "").trim().toLowerCase();
      if (appJobId && nJobId && appJobId === nJobId) return true;
      if (appJobId && appJobId.length >= 3 && n.title) {
        return new RegExp(`\\b${escapeRegExp(appJobId)}\\b`, "i").test(n.title);
      }
      return false;
    });

    return {
      ...app,
      noticesCount: matchingNotices.length,
      latestNotice: matchingNotices[0] || null,
    };
  });
}

function isBankAppliedJob(app) {
  return (app.source || "bb") !== "teletalk";
}

app.get("/api/applied-jobs", async (req, res) => {
  try {
    const enriched = await enrichAppliedJobs(await getAppliedJobs());
    res.json({
      success: true,
      count: enriched.length,
      appliedJobs: enriched,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const handleSaveAppliedJob = async (req, res) => {
  try {
    const {
      jobId,
      title,
      organization,
      source = "teletalk",
      applied = true,
      paid = false,
      rollNo,
      trackingNo,
      appliedDate,
      notes,
      sendEmailImmediately = true,
    } = req.body || {};

    if (!jobId || !String(jobId).trim()) {
      return res.status(400).json({ success: false, error: "Job ID is required." });
    }

    const normalizedSource = String(source).toLowerCase() === "bb" ? "bb" : "teletalk";
    const normalizedJobId =
      normalizedSource === "bb"
        ? String(jobId).trim().replace(/^BB[-_]/i, "")
        : String(jobId).trim();
    const saved = await addOrUpdateAppliedJob({
      jobId: normalizedJobId,
      title: title || (normalizedSource === "bb" ? "Bank Job" : "Government Job"),
      organization:
        organization ||
        (normalizedSource === "bb" ? "Bangladesh Bank / BSCS" : "Government Portal"),
      rollNo: rollNo || "",
      trackingNo: trackingNo || "",
      appliedDate: appliedDate || new Date().toISOString().split("T")[0],
      notes: notes || "",
      source: normalizedSource,
      applied: Boolean(applied),
      paid: Boolean(paid),
    });

    // Bank applications: check existing exam/result notices for this Job ID.
    let matchedNoticesCount = 0;
    let emailSent = false;
    if (normalizedSource === "bb") {
      const settings = await getSettings();
      const notices = await getNotices();
      const matchingNotices = notices.filter((n) => {
        const nJobId = String(n.jobId || "").trim().toLowerCase();
        const appJobId = String(saved.jobId).toLowerCase();
        return (
          nJobId === appJobId ||
          (appJobId.length >= 3 && new RegExp(`\\b${escapeRegExp(appJobId)}\\b`, "i").test(n.title || ""))
        );
      });
      matchedNoticesCount = matchingNotices.length;

      if (sendEmailImmediately && matchingNotices.length > 0) {
        const latestNotice = matchingNotices[0];
        const notifyRes = await notifyBankNotice(latestNotice, saved, settings.notifyEmail);
        emailSent = notifyRes.success;
        if (emailSent) {
          const seenList = await getSeenNotices();
          const noticeKey = `notice_${latestNotice.id || latestNotice.jobId}_${latestNotice.publishDate || ""}`;
          seenList.push(noticeKey);
          await saveSeenNotices(seenList);
        }
      }
    }

    res.json({
      success: true,
      message: `Application for "${saved.title}" (Job ID: ${saved.jobId}) saved.`,
      appliedJob: saved,
      matchedNoticesCount,
      emailSent,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

app.post("/api/applied-jobs", handleSaveAppliedJob);
app.post("/api/bb/applied-jobs", (req, res) => {
  req.body = { ...(req.body || {}), source: "bb" };
  return handleSaveAppliedJob(req, res);
});

app.patch("/api/applied-jobs/:id", async (req, res) => {
  try {
    const { applied, paid, rollNo, trackingNo, notes, title, organization } = req.body || {};
    const updates = {};
    if (applied !== undefined) updates.applied = Boolean(applied);
    if (paid !== undefined) updates.paid = Boolean(paid);
    if (rollNo !== undefined) updates.rollNo = rollNo;
    if (trackingNo !== undefined) updates.trackingNo = trackingNo;
    if (notes !== undefined) updates.notes = notes;
    if (title !== undefined) updates.title = title;
    if (organization !== undefined) updates.organization = organization;

    if (updates.applied === false) {
      await deleteAppliedJob(req.params.id);
      return res.json({ success: true, removed: true, message: "Application removed." });
    }

    const updated = await updateAppliedJob(req.params.id, updates);
    if (!updated) {
      return res.status(404).json({ success: false, error: "Applied job not found." });
    }
    res.json({ success: true, message: "Application updated.", appliedJob: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/applied-jobs/:id", async (req, res) => {
  try {
    await deleteAppliedJob(req.params.id);
    res.json({ success: true, message: "Applied job removed." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Backwards-compatible bank-only routes (used by the BB notice board modal).
app.get("/api/bb/applied-jobs", async (req, res) => {
  try {
    const appliedJobs = (await getAppliedJobs()).filter(isBankAppliedJob);
    const enriched = await enrichAppliedJobs(appliedJobs);

    res.json({
      success: true,
      count: enriched.length,
      appliedJobs: enriched,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/bb/applied-jobs/:id", async (req, res) => {
  try {
    const { id } = req.params;
    await deleteAppliedJob(id);
    res.json({ success: true, message: `Applied job removed.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d. Send test notification for a specific notice to recipient email
app.post("/api/bb/notices/notify-test", async (req, res) => {
  try {
    const { noticeId, recipientEmail } = req.body;
    const notices = await getNotices();
    const notice = notices.find((n) => n.id === noticeId || String(n.jobId) === String(noticeId));
    if (!notice) {
      return res.status(404).json({ success: false, error: "Notice not found" });
    }

    const appliedJobs = await getAppliedJobs();
    const appliedJob = appliedJobs.find((a) => String(a.jobId) === String(notice.jobId)) || {
      jobId: notice.jobId,
      title: notice.title,
      organization: notice.circularFor || "Bangladesh Bank",
    };

    const settings = await getSettings();
    const to = recipientEmail || settings.notifyEmail || process.env.NOTIFY_EMAIL;
    const result = await notifyBankNotice(notice, appliedJob, to);

    if (result.success) {
      res.json({ success: true, message: `Alert email successfully sent to ${to} for Job ID: ${notice.jobId}!` });
    } else {
      res.status(500).json({ success: false, error: result.error || "Failed to send email" });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Trigger manual scrape
async function startScrapeHandler(req, res) {
  const { dryRun = false, ignoreSeen = false } = req.body || {};
  if (isScraping) {
    return res.status(409).json({ success: false, message: "Scraper is currently already running." });
  }

  // Start asynchronously
  executeScrape({ dryRun, ignoreSeen }).catch((err) => {
    console.error("Manual scrape error:", err);
  });

  res.json({ success: true, message: `Scraper launched in ${dryRun ? 'dry-run' : 'live'} mode.` });
}
app.post("/api/scrape", startScrapeHandler);

// 3b. Bangladesh Bank On-Demand Scrape
async function startBBScrapeHandler(req, res) {
  if (isScraping) {
    return res.status(409).json({ success: false, message: "Full scraper is currently running. Please wait." });
  }

  broadcastLog({ time: new Date().toLocaleTimeString(), message: "🏦 Starting Bangladesh Bank on-demand scrape..." });

  const scrapePromise = (async () => {
    let browser = null;
    try {
      const [seenList, rawKeywords, settings] = await Promise.all([
        readJson(SEEN_PATH, []),
        getKeywords(),
        getSettings(),
      ]);
      const seenIds = new Set(seenList);
      const keywords = rawKeywords.map((k) => k.toLowerCase());

      browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });

      const bbResult = await scrapeBBJobs(browser, keywords, seenIds, (msg) => {
        broadcastLog({ time: new Date().toLocaleTimeString(), message: msg });
      });

      if (bbResult.jobs.length > 0) {
        await bulkUpsertJobs(bbResult.jobs);
      }

      // Also scrape BSCS Notice Board
      const bscsResult = await scrapeBSCSNotices(browser, keywords, (msg) => {
        broadcastLog({ time: new Date().toLocaleTimeString(), message: msg });
      });

      if (bscsResult.notices.length > 0) {
        const enrichedNotices = await matchAndNotifyAppliedNotices(bscsResult.notices, settings.notifyEmail);
        await saveNotices(enrichedNotices);
      }

      // Notify new BB matches
      for (const job of bbResult.newMatches) {
        try {
          await notifyJob(job, settings.notifyEmail);
          seenIds.add(job.id);
          broadcastLog({ time: new Date().toLocaleTimeString(), message: `✅ [BB] Alert sent for: "${job.title}"` });
        } catch (nErr) {
          broadcastLog({ time: new Date().toLocaleTimeString(), message: `❌ [BB] Notification failed: ${nErr.message}` });
        }
      }

      // Persist seen IDs
      const trimmed = Array.from(seenIds).slice(-3000);
      await writeJson(SEEN_PATH, trimmed);

      broadcastLog({
        time: new Date().toLocaleTimeString(),
        message: `🏦 BB scrape complete: ${bbResult.jobs.length} jobs, ${bscsResult.notices.length} notices (${bscsResult.matchedCount} IT/matches).`,
        isComplete: true,
        summary: {
          bbJobsFound: bbResult.jobs.length,
          bbMatchedPosts: bbResult.matchedCount,
          bbNewMatches: bbResult.newMatches.length,
          bscsNoticesFound: bscsResult.notices.length,
          bscsMatched: bscsResult.matchedCount,
        }
      });
    } catch (err) {
      broadcastLog({ time: new Date().toLocaleTimeString(), message: `❌ [BB] Fatal error: ${err.message}`, isError: true });
      console.error("[BB Scrape Error]:", err);
    } finally {
      if (browser) await browser.close().catch(() => { });
    }
  })();

  scrapePromise.catch((e) => console.error("[BB Scrape Unhandled]:", e));
  res.json({ success: true, message: "Bangladesh Bank scraper launched." });
}
app.post("/api/bb/scrape", startBBScrapeHandler);

// 4. Scrape status & live logs
app.get("/api/scrape/status", (req, res) => {
  res.json({
    success: true,
    isScraping,
    logs: liveLogs,
  });
});

// 5. SSE stream for real-time log output
app.get("/api/scrape/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  // Send current backlog of logs
  liveLogs.forEach((entry) => {
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  });

  sseClients.push(res);

  req.on("close", () => {
    sseClients = sseClients.filter((client) => client !== res);
  });
});

// Polling fallback for the live console: proxies/tunnels (e.g. Cloudflare)
// can buffer SSE streams, leaving the dashboard terminal empty even while a
// scan is running. The UI polls this small JSON endpoint instead.
app.get("/api/scrape/logs", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ isScraping, logs: liveLogs });
});

// 6. Scrape history
app.get("/api/scrape/history", async (req, res) => {
  try {
    const history = await getScrapeHistory(50);
    res.json({ success: true, history });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. Keywords API
app.get("/api/keywords", async (req, res) => {
  try {
    const keywords = await getKeywords();
    res.json({ success: true, keywords });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/keywords", async (req, res) => {
  try {
    const { keywords } = req.body;
    if (!Array.isArray(keywords)) {
      return res.status(400).json({ success: false, message: "Keywords must be an array." });
    }
    const updated = await saveKeywords(keywords);
    res.json({ success: true, keywords: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Settings API
app.get("/api/settings", async (req, res) => {
  try {
    const settings = await getSettings();
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/settings", async (req, res) => {
  try {
    const updated = await saveSettings(req.body);
    await initScheduler();
    res.json({ success: true, settings: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Test SMTP Email
app.post("/api/test-email", async (req, res) => {
  try {
    const { host, port, user, pass, to } = req.body;
    const result = await testSmtpConnection(
      {
        host: host || process.env.SMTP_HOST,
        port: port || process.env.SMTP_PORT,
        user: user || process.env.SMTP_USER,
        pass: pass || process.env.SMTP_PASS,
      },
      to || process.env.NOTIFY_EMAIL
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 10. Send Manual Email Alert for a specific Job
app.post("/api/jobs/notify", async (req, res) => {
  try {
    const { jobId, emailTo } = req.body;
    const jobs = await getStoredJobs();
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: "Job not found." });
    }
    const result = await notifyJob(job, emailTo);
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. AI Settings & Provider Management
app.get("/api/ai/settings", (req, res) => {
  try {
    const config = getAIConfig();
    res.json({ success: true, config });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/ai/settings", async (req, res) => {
  try {
    const config = await saveAIConfig(req.body);
    res.json({ success: true, config, message: "AI API keys updated successfully." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/ai/test", async (req, res) => {
  try {
    const { provider, overrides } = req.body;
    const result = await testAIProvider(provider, overrides || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/ai/test-all", async (req, res) => {
  try {
    const providers = ["gemini", "groq", "cloudflare", "openrouter"];
    const results = {};
    for (const p of providers) {
      results[p] = await testAIProvider(p);
    }
    res.json({ success: true, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live Autofill Log SSE Broadcast
let autofillSseClients = [];
let autofillLogsHistory = [];

function broadcastAutofillLog(line, type = "info", done = false) {
  const entry = { line, type, done, timestamp: new Date().toISOString() };
  autofillLogsHistory.push(entry);
  if (autofillLogsHistory.length > 300) autofillLogsHistory.shift();

  const msg = `data: ${JSON.stringify(entry)}\n\n`;
  autofillSseClients.forEach((res) => {
    try { res.write(msg); } catch (_) {}
  });
}

app.get("/api/autofill/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  // Send recent history
  autofillLogsHistory.slice(-15).forEach((entry) => {
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  });

  autofillSseClients.push(res);
  req.on("close", () => {
    autofillSseClients = autofillSseClients.filter((c) => c !== res);
  });
});

// Polling fallback for the autofill console (same tunnel-buffering reason).
app.get("/api/autofill/logs", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ logs: autofillLogsHistory });
});

// 12. Launch Autofill Script with live terminal streaming
async function autofillLaunchHandler(req, res) {
  try {
    const { url, postTitle } = req.body || {};
    const nodeExe = process.execPath;
    const scriptPath = path.join(__dirname, "scripts", "autofill.mjs");

    const scriptArgs = [scriptPath, "--headed"];
    if (url) scriptArgs.push("--url", url);
    if (postTitle) scriptArgs.push("--post", postTitle);

    autofillLogsHistory = []; // Reset log buffer for this session
    broadcastAutofillLog(`🚀 Launching Playwright Chromium for "${postTitle || "Job"}"...`, "info");
    broadcastAutofillLog(`🌐 Target: ${url || "Teletalk Portal"}`, "info");

    const child = spawn(nodeExe, scriptArgs, {
      cwd: __dirname,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    });

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      text.split("\n").forEach((line) => {
        const trimmed = line.trim();
        if (trimmed) broadcastAutofillLog(trimmed, "info");
      });
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      text.split("\n").forEach((line) => {
        const trimmed = line.trim();
        if (trimmed) broadcastAutofillLog(trimmed, "warn");
      });
    });

    child.on("close", (code) => {
      broadcastAutofillLog(`🏁 Autofill browser session finished (code ${code}).`, code === 0 ? "success" : "warn", true);
    });

    child.on("error", (err) => {
      console.error("[Autofill Spawn Error]:", err);
      broadcastAutofillLog(`❌ Failed to start autofill: ${err.message}`, "error", true);
    });

    res.json({
      success: true,
      message: "Playwright browser launched and live streaming console logs to modal!",
      command: `npm run autofill -- ${scriptArgs.slice(1).map((a) => JSON.stringify(a)).join(" ")}`,
    });
  } catch (err) {
    console.error("[Autofill Launch Exception]:", err);
    res.status(500).json({ success: false, error: err.message });
  }
}
app.post("/api/autofill/launch", autofillLaunchHandler);

// 13. Profile Page Route & API Endpoints
app.get("/profile", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "profile.html"));
});

// Get current profile (or null if empty/new) + example schema
app.get("/api/profile", authMiddleware, async (req, res) => {
  try {
    const userEmail = req.user?.email || req.query?.email || null;
    const profile = await getProfile(userEmail);
    const example = await getProfileExample();
    res.json({
      success: true,
      exists: Boolean(profile && profile.name_en),
      profile: profile || null,
      example: example || null,
    });
  } catch (err) {
    console.error("[Get Profile Error]:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Save / Update profile.json
app.post("/api/profile", authMiddleware, async (req, res) => {
  try {
    const profileData = req.body;
    if (!profileData || typeof profileData !== "object") {
      return res.status(400).json({ success: false, error: "Invalid profile payload. Expected a JSON object." });
    }

    const userEmail = req.user?.email || profileData.email || null;
    const saved = await saveProfile(profileData, userEmail);
    if (!saved) {
      return res.status(500).json({ success: false, error: "Failed to write profile to disk." });
    }

    console.log(`[Profile] Successfully saved profile for: ${profileData.name_en || "Anonymous"} (${userEmail || "no email"})`);
    res.json({
      success: true,
      message: "Profile saved successfully!",
      profile: profileData,
    });
  } catch (err) {
    console.error("[Save Profile Error]:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete / Clear profile
app.delete("/api/profile", authMiddleware, async (req, res) => {
  try {
    const userEmail = req.user?.email || null;
    await deleteProfile(userEmail);
    console.log(`[Profile] profile deleted by user request (${userEmail || "default"}).`);
    res.json({
      success: true,
      message: "Profile deleted successfully.",
    });
  } catch (err) {
    console.error("[Delete Profile Error]:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Load Example Profile template
app.post("/api/profile/load-example", authMiddleware, async (req, res) => {
  try {
    const example = await getProfileExample();
    if (!example) {
      return res.status(404).json({ success: false, error: "config/profile.example.json template not found." });
    }
    res.json({
      success: true,
      profile: example,
    });
  } catch (err) {
    console.error("[Load Example Error]:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 14. Bookmarklet export removed for security. The old endpoint embedded the
// complete local profile in a javascript: URL.
app.get("/api/autofill/bookmarklet", (req, res) => {
  res.status(410).json({
    success: false,
    code: "bookmarklet_removed",
    message: "Bookmarklet autofill was removed for security. Use the paired PC.",
  });
});

// ── Background push of every local store to the Cloudflare Worker ──────────
const CLOUD_SYNC_FILES = [
  "data/jobs.json",
  "data/bb-notices.json",
  "data/scrape-history.json",
  "data/applied-jobs.json",
  "data/seen-jobs.json",
  "data/seen-notices.json",
  "config/keywords.json",
  "data/settings.json",
];

async function cloudFingerprint() {
  const parts = [];
  for (const relative of CLOUD_SYNC_FILES) {
    try {
      const stat = await fs.stat(path.join(__dirname, relative));
      parts.push(`${stat.size}:${stat.mtimeMs}`);
    } catch {
      parts.push("missing");
    }
  }
  return parts.join("|");
}

function startCloudSync() {
  const { server, token, email } = resolveSyncConfig();
  if (!server || !token) {
    console.log(
      "[CloudSync] Disabled — set WORKER_URL and INGEST_TOKEN in .env to push data to Cloudflare."
    );
    return;
  }

  const minutes = Math.max(1, Number(process.env.CLOUD_SYNC_INTERVAL_MINUTES) || 5);
  let busy = false;
  let lastFingerprint = "";

  const run = async (reason) => {
    if (busy) return;
    const fingerprint = await cloudFingerprint();
    if (reason !== "startup" && fingerprint === lastFingerprint) return;
    busy = true;
    try {
      const result = await pushSnapshot({ server, token, email });
      lastFingerprint = fingerprint;
      console.log(
        `[CloudSync] ${reason}: ${result.jobs} jobs, ${result.appliedJobs} applied, ` +
          `${result.seenJobs} seen → ${server}`
      );
    } catch (err) {
      console.warn(`[CloudSync] ${reason} failed: ${err.message}`);
    } finally {
      busy = false;
    }
  };

  run("startup");
  setInterval(() => run("interval"), minutes * 60 * 1000);
  console.log(`[CloudSync] Enabled: checks every ${minutes}m → ${server}`);
}

// Start Server
async function bootstrap() {
  // Ensure data/ and config/ directories exist (important for Railway ephemeral FS)
  const fs = await import("node:fs/promises");
  const dataDir = path.join(__dirname, "data");
  const configDir = path.join(__dirname, "config");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(configDir, { recursive: true });

  // Seed empty JSON files if they don't exist (prevents JSON parse errors on fresh deploy)
  const seeds = [
    [path.join(dataDir, "jobs.json"), []],
    [path.join(dataDir, "seen-jobs.json"), []],
    [path.join(dataDir, "scrape-history.json"), []],
    [path.join(dataDir, "bb-notices.json"), []],
    [path.join(dataDir, "seen-notices.json"), []],
    [path.join(dataDir, "applied-jobs.json"), []],
    [path.join(configDir, "keywords.json"), { include: [], exclude: [] }],
  ];
  for (const [p, def] of seeds) {
    try {
      await fs.access(p);
    } catch {
      await fs.writeFile(p, JSON.stringify(def, null, 2), "utf-8");
    }
  }

  const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, async () => {
    const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN;
    const publicUrl = railwayDomain ? `https://${railwayDomain}` : `http://localhost:${PORT}`;
    console.log(`====================================================`);
    console.log(`🚀 Teletalk Job Notifier Dashboard is running!`);
    console.log(`🔗 URL: ${publicUrl}`);
    if (railwayDomain) {
      console.log(`🌐 Railway deployment detected — running in cloud mode`);
    }
    console.log(`====================================================`);
    await initScheduler();
    startCloudSync();
  });
}

bootstrap().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
