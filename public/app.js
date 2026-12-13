// Teletalk Job Notifier Dashboard Client Logic
let currentFilter = "matched";
let allJobs = [];
let allNotices = [];
let appliedJobsList = [];
let noticeFilterMode = "all";
let targetKeywords = [];
let sseSource = null;
let currentAlertJob = null;
let defaultNotifyEmail = "";

let rawAllJobsCache = [];
let rawAllNoticesCache = [];
let hideExpired = false;
try {
  hideExpired = localStorage.getItem("teletalk_hide_expired") === "1";
} catch (_) {}

// Global session guard: a 401 on any live API call (expired/missing login
// cookie — e.g. after the public tunnel URL changes) sends the user to the
// login page instead of leaving buttons silently failing.
const __nativeFetch = window.fetch.bind(window);
window.fetch = async function (input, init) {
  const res = await __nativeFetch(input, init);
  try {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const isLocalBridge = url.includes("://127.0.0.1") || url.includes("://localhost");
    if (
      res.status === 401 &&
      url.includes("/api/") &&
      !url.includes("/api/auth/") &&
      !isLocalBridge
    ) {
      window.location.href = "/login.html";
    }
  } catch (_) {}
  return res;
};

// Safe JSON fetch with automatic static asset fallback for Cloudflare Pages
async function safeJsonFetch(primaryUrl, fallbackUrl) {
  try {
    const res = await fetch(primaryUrl);
    if (res.ok) {
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        return await res.json();
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (e) {}
    }
  } catch (e) {}

  if (fallbackUrl) {
    try {
      const fbRes = await fetch(fallbackUrl);
      if (fbRes.ok) {
        return await fbRes.json();
      }
    } catch (e) {}
  }
  return null;
}

// Redirect to /login if API returns 401
async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (res.status === 401) {
    window.location.href = "/login.html";
    return null;
  }
  return res;
}

// ---------------------------------------------------------------------------
// Local PC bridge
//
// When this page is served from the hosted control plane, Playwright cannot
// run in the visitor's browser. We probe for the local dashboard on this
// machine (http://127.0.0.1:<port>); when present, "Scrape Now" / "Autofill"
// run on this PC. When absent we offer a one-time local helper install.
// ---------------------------------------------------------------------------
const BRIDGE_CANDIDATES = ["http://127.0.0.1:3000", "http://localhost:3000"];
const BRIDGE_APP_ID = "teletalk-job-notifier";
let localBridge = { checked: false, available: false, origin: "", info: null };

function isLoopbackPage() {
  return ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}

// Phones and tablets cannot run the Node/Playwright helper. They act as a
// controller and dispatch scans/autofill to a paired PC via the control plane.
function isMobilePlatform() {
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Windows Phone/i.test(ua)) return true;
  // iPadOS 13+ reports a desktop Safari user agent.
  return navigator.maxTouchPoints > 1 && /Macintosh/i.test(ua);
}

function bridgeToken() {
  try {
    return localStorage.getItem("teletalk_bridge_token") || "";
  } catch (_) {
    return "";
  }
}

function bridgeHeaders(extra = {}) {
  const headers = { ...extra };
  const token = bridgeToken();
  if (token) headers["X-Bridge-Token"] = token;
  return headers;
}

async function probeLocalBridge(timeoutMs = 1200) {
  if (isLoopbackPage()) {
    localBridge = { checked: true, available: true, origin: window.location.origin, info: { local: true } };
    return localBridge;
  }
  if (isMobilePlatform()) {
    // No loopback helper exists on phones/tablets; skip the failed probe.
    localBridge = { checked: true, available: false, origin: "", info: null };
    return localBridge;
  }
  for (const origin of BRIDGE_CANDIDATES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await __nativeFetch(`${origin}/api/bridge/ping`, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const info = await res.json();
      if (info && info.app === BRIDGE_APP_ID && info.ok !== false) {
        localBridge = { checked: true, available: true, origin, info };
        return localBridge;
      }
    } catch (_) {}
  }
  localBridge = { checked: true, available: false, origin: "", info: null };
  return localBridge;
}

function bridgeUrl(pathname) {
  return `${localBridge.origin}${pathname}`;
}

function updateBridgeStatus() {
  const el = document.getElementById("bridgeStatusPill");
  if (!el) return;
  if (isLoopbackPage()) {
    el.innerHTML =
      '<span class="status-dot green"></span><span id="bridgeStatusText">This PC: local server</span>';
    return;
  }
  if (isMobilePlatform()) {
    el.innerHTML =
      '<span class="status-dot blue"></span><span id="bridgeStatusText">Phone: controller mode</span>';
    return;
  }
  if (localBridge.available) {
    const host = (localBridge.info && localBridge.info.host) || "this PC";
    el.innerHTML = `<span class="status-dot green"></span><span id="bridgeStatusText">This PC ready (${escapeHtml(host)})</span>`;
  } else if (localBridge.checked) {
    el.innerHTML =
      '<span class="status-dot yellow"></span><span id="bridgeStatusText">This PC: helper off</span>';
  } else {
    el.innerHTML =
      '<span class="status-dot"></span><span id="bridgeStatusText">This PC: checking…</span>';
  }
}

function showBridgeInstallModal(reason) {
  const modal = document.getElementById("modalLocalBridge");
  if (!modal) {
    showToast(reason || "Local helper not found on this PC.", "error");
    return;
  }
  const note = document.getElementById("localBridgeReason");
  if (note && reason) note.textContent = reason;
  modal.style.display = "flex";
}

function hideBridgeInstallModal() {
  const modal = document.getElementById("modalLocalBridge");
  if (modal) modal.style.display = "none";
}

async function ensureLocalBridge({ interactive = true } = {}) {
  let bridge = await probeLocalBridge(2500);
  updateBridgeStatus();
  if (bridge.available || !interactive) return bridge;
  // The first probe usually fails because Chrome has not been granted local
  // network access yet. Show the installer/permission guidance and give the
  // browser permission prompt time to be answered before retrying once.
  showBridgeInstallModal(
    "If your browser asks to connect to a device on your local network, click Allow. Then start the local helper (below) and click Retry."
  );
  bridge = await probeLocalBridge(12000);
  updateBridgeStatus();
  if (bridge.available) hideBridgeInstallModal();
  return bridge;
}

// ---------------------------------------------------------------------------
// Controller mode (phones/tablets)
//
// A phone cannot run Playwright. It queues scan/apply commands on the
// Cloudflare control plane; a paired PC claims and runs them. The command's
// event log is streamed back into the same dashboard terminal.
// ---------------------------------------------------------------------------
const TERMINAL_COMMAND_STATUSES = ["succeeded", "failed", "cancelled", "expired"];
let remoteCommandPoller = null;

function terminalAppend(message, level) {
  const terminalLogs = document.getElementById("terminalLogs");
  if (!terminalLogs) return;
  const line = document.createElement("div");
  line.className = `log-entry${level === "error" ? " error" : /MATCH/i.test(message) ? " match" : ""}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  terminalLogs.appendChild(line);
  terminalLogs.scrollTop = terminalLogs.scrollHeight;
}

function streamControlCommand(commandId, label) {
  const terminalSection = document.getElementById("terminalSection");
  const terminalLogs = document.getElementById("terminalLogs");
  if (terminalSection) terminalSection.style.display = "block";
  if (terminalLogs) terminalLogs.innerHTML = "";
  let lastSeq = 0;
  let lastStatus = "";
  let polls = 0;
  if (remoteCommandPoller) clearInterval(remoteCommandPoller);
  terminalAppend(`${label}: queued on the control plane, waiting for a paired PC...`);
  const tick = async () => {
    polls += 1;
    try {
      const res = await fetch(`/api/commands/${encodeURIComponent(commandId)}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const cmd = data.command;
      for (const ev of Array.isArray(data.events) ? data.events : []) {
        if (Number(ev.seq) > lastSeq) {
          lastSeq = Number(ev.seq);
          terminalAppend(ev.message, ev.level === "error" ? "error" : "");
        }
      }
      if (!cmd) return;
      if (cmd.status !== lastStatus) {
        lastStatus = cmd.status;
        if (cmd.status === "running") terminalAppend(`${label}: the paired PC started working.`);
        if (cmd.status === "needs_login") {
          terminalAppend("Portal login required. Open Devices and queue a Portal login command.", "error");
        }
      }
      if (TERMINAL_COMMAND_STATUSES.includes(cmd.status)) {
        const ok = cmd.status === "succeeded";
        terminalAppend(
          ok ? `${label}: finished successfully.` : `${label}: ${cmd.status}${cmd.error ? ` — ${cmd.error}` : "."}`,
          ok ? "" : "error"
        );
        if (remoteCommandPoller) {
          clearInterval(remoteCommandPoller);
          remoteCommandPoller = null;
        }
        if (ok) {
          showToast(`${label} finished.`, "success");
          loadOverview();
          loadJobs();
        }
      } else if (polls >= 150) {
        terminalAppend(`${label}: still queued. Open Devices to see which PC is online.`, "error");
        if (remoteCommandPoller) {
          clearInterval(remoteCommandPoller);
          remoteCommandPoller = null;
        }
      }
    } catch (_) {}
  };
  remoteCommandPoller = setInterval(tick, 2000);
  tick();
}

async function queueControlCommand(type, { payload = {}, label = type, showTerminal = true } = {}) {
  const health = await agentQueueHealth(true);
  if (!health.available) {
    showToast("Cloud control plane unavailable. Open Devices to check your connection.", "error");
    return { ok: false, reason: "unavailable" };
  }
  try {
    const res = await fetch("/api/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ type, payload, idempotencyKey: `${type}:${Date.now()}` }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.command) {
      showToast(`Could not queue ${label}: ${data.error || `HTTP ${res.status}`}`, "error");
      return { ok: false, reason: "rejected" };
    }
    const online = Number(health.agentsOnline) || 0;
    showToast(
      online
        ? `${label} queued on your paired PC.`
        : `${label} queued. It will run when a paired PC comes online.`,
      online ? "success" : "info"
    );
    if (showTerminal) streamControlCommand(data.command.id, label);
    return { ok: true, command: data.command };
  } catch (err) {
    showToast(`Could not queue ${label}: ${err.message}`, "error");
    return { ok: false, reason: "error" };
  }
}

let pendingMobileDispatch = null;

function showMobileDispatchModal(commandType, label, payload) {
  pendingMobileDispatch = commandType
    ? { commandType, label: label || commandType, payload: payload || {} }
    : null;
  const modal = document.getElementById("modalMobileDispatch");
  if (!modal) {
    showToast("Open Devices to pair a PC, then run this again.", "info");
    return;
  }
  const note = document.getElementById("mobileDispatchReason");
  if (note) {
    note.textContent = pendingMobileDispatch
      ? `This ${label || "task"} needs a desktop browser. It will run on a paired PC or home server.`
      : "Phones and tablets act as a controller. Scans and autofill run on a paired PC or home server.";
  }
  const queueBtn = document.getElementById("btnMobileQueue");
  if (queueBtn) queueBtn.style.display = pendingMobileDispatch ? "inline-flex" : "none";
  modal.style.display = "flex";
}

function hideMobileDispatchModal() {
  const modal = document.getElementById("modalMobileDispatch");
  if (modal) modal.style.display = "none";
}

// Poll the local scrape logs and mirror them into the dashboard terminal.
let bridgeScrapePoller = null;
function startBridgeScrapePolling() {
  const terminalLogs = document.getElementById("terminalLogs");
  let lastKey = "";
  if (bridgeScrapePoller) clearInterval(bridgeScrapePoller);
  const tick = async () => {
    try {
      const res = await __nativeFetch(`${bridgeUrl("/api/bridge/scrape/status")}?t=${Date.now()}`, {
        headers: bridgeHeaders(),
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      const logs = Array.isArray(data.logs) ? data.logs : [];
      if (terminalLogs) {
        terminalLogs.innerHTML = "";
        logs.slice(-200).forEach((entry) => {
          const line = document.createElement("div");
          const isMatch = entry.message && entry.message.includes("MATCH");
          line.className = `log-entry${entry.isError ? " error" : isMatch ? " match" : ""}`;
          line.textContent = `[${entry.time || ""}] ${entry.message || ""}`;
          terminalLogs.appendChild(line);
        });
        terminalLogs.scrollTop = terminalLogs.scrollHeight;
      }
      const done = logs.find((entry) => entry.isComplete);
      const key = done ? `${done.time}|${done.message}` : "";
      if (done && key !== lastKey) {
        lastKey = key;
        showToast("Scrape completed on this PC!", "success");
        loadOverview();
        loadJobs();
        if (bridgeScrapePoller) {
          clearInterval(bridgeScrapePoller);
          bridgeScrapePoller = null;
        }
      }
    } catch (_) {}
  };
  bridgeScrapePoller = setInterval(tick, 1500);
  tick();
}

// Stream the local autofill logs into an inline job terminal. Returns true
// when the local helper accepted the job.
async function runBridgeAutofill({ url, postTitle, textEl, btn, appendInlineTerm }) {
  if (!localBridge.available) return false;
  try {
    const res = await __nativeFetch(bridgeUrl("/api/bridge/autofill"), {
      method: "POST",
      headers: bridgeHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ url, postTitle }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) return false;

    appendInlineTerm("🖥️ Running autofill on this PC (local helper)…");
    let rendered = 0;
    let finished = false;
    const finish = (isErr) => {
      if (finished) return;
      finished = true;
      if (activeInlineAutofillPoller) {
        clearInterval(activeInlineAutofillPoller);
        activeInlineAutofillPoller = null;
      }
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = isErr ? "🤖 Autofill" : "✅ Filled";
      }
      if (!isErr && textEl) {
        const shot = document.createElement("div");
        shot.innerHTML = `[${new Date().toLocaleTimeString()}] 📸 <a href="${bridgeUrl("/screenshots/autofill-preview.png")}" target="_blank" style="color:#38bdf8;text-decoration:underline;">View verification screenshot</a>`;
        textEl.appendChild(shot);
        textEl.scrollTop = textEl.scrollHeight;
      }
    };
    const tick = async () => {
      if (finished) return;
      try {
        const logRes = await __nativeFetch(
          `${bridgeUrl("/api/bridge/autofill/logs")}?t=${Date.now()}`,
          { headers: bridgeHeaders(), cache: "no-store" }
        );
        if (!logRes.ok) return;
        const logData = await logRes.json();
        const logs = Array.isArray(logData.logs) ? logData.logs : [];
        if (logs.length < rendered) rendered = 0;
        for (let i = rendered; i < logs.length; i++) {
          const entry = logs[i];
          if (!entry || !entry.line) continue;
          const isErr = entry.type === "error";
          appendInlineTerm(entry.line, Boolean(entry.done) && !isErr, isErr);
          if (entry.done) finish(isErr);
        }
        rendered = logs.length;
      } catch (_) {}
    };
    if (activeInlineAutofillPoller) clearInterval(activeInlineAutofillPoller);
    activeInlineAutofillPoller = setInterval(tick, 1500);
    tick();
    return true;
  } catch (_) {
    return false;
  }
}

window.handleLogoutClick = async function (e) {
  if (e) e.preventDefault();
  try { localStorage.removeItem("teletalk_active_email"); } catch (_) {}
  try { await fetch("/api/auth/logout", { method: "POST" }); } catch (_) {}
  window.location.href = "/api/auth/logout";
};

document.addEventListener("DOMContentLoaded", () => {
  initApp();
});

function setupBridgeUI() {
  const retry = document.getElementById("btnLocalBridgeRetry");
  if (retry) {
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      retry.textContent = "Checking…";
      const bridge = await probeLocalBridge();
      updateBridgeStatus();
      retry.disabled = false;
      retry.textContent = "Retry";
      if (bridge.available) {
        hideBridgeInstallModal();
        showToast("Local helper connected on this PC.", "success");
      } else {
        showToast("Still not detected. Make sure the helper is running on this PC.", "error");
      }
    });
  }
  const close = document.getElementById("btnLocalBridgeClose");
  if (close) close.addEventListener("click", hideBridgeInstallModal);

  const pill = document.getElementById("bridgeStatusPill");
  if (pill) {
    pill.style.cursor = "pointer";
    pill.title = "Click to check the local helper / pair a PC";
    pill.addEventListener("click", () => {
      if (isMobilePlatform() && !isLoopbackPage()) {
        showMobileDispatchModal(null, "Scan");
      } else {
        ensureLocalBridge();
      }
    });
  }

  // Phone/tablet controller modal
  const mobileClose = document.getElementById("btnMobileClose");
  if (mobileClose) mobileClose.addEventListener("click", hideMobileDispatchModal);
  const mobileClose2 = document.getElementById("btnMobileClose2");
  if (mobileClose2) mobileClose2.addEventListener("click", hideMobileDispatchModal);
  const mobileDevices = document.getElementById("btnMobileOpenDevices");
  if (mobileDevices) {
    mobileDevices.addEventListener("click", () => {
      window.location.href = "/devices.html";
    });
  }
  const mobileQueue = document.getElementById("btnMobileQueue");
  if (mobileQueue) {
    mobileQueue.addEventListener("click", async () => {
      if (!pendingMobileDispatch) return;
      const pending = pendingMobileDispatch;
      hideMobileDispatchModal();
      await queueControlCommand(pending.commandType, {
        payload: pending.payload || (pending.commandType === "scan.bb" ? {} : { notify: true }),
        label: pending.label,
        showTerminal: true,
      });
    });
  }

  // Android/Chrome "Install app" prompt
  const installBtn = document.getElementById("btnInstallApp");
  if (installBtn) {
    installBtn.addEventListener("click", async () => {
      if (!deferredInstallPrompt) {
        showToast("Open the browser menu and choose Install app / Add to Home screen.", "info");
        return;
      }
      deferredInstallPrompt.prompt();
      try {
        await deferredInstallPrompt.userChoice;
      } catch (_) {}
      deferredInstallPrompt = null;
      installBtn.style.display = "none";
    });
  }
}

let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  const btn = document.getElementById("btnInstallApp");
  if (btn) btn.style.display = "inline-flex";
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  const btn = document.getElementById("btnInstallApp");
  if (btn) btn.style.display = "none";
});

async function initApp() {
  setupEventListeners();
  setupBridgeUI();
  connectLiveLogEvents();
  loadCurrentUser(); // non-blocking
  // Detect the local helper running on this PC (hosted dashboard only).
  probeLocalBridge().then(updateBridgeStatus);
  await loadOverview();
  await loadAppliedJobs();
  await loadJobs();
  await loadKeywords();
  await loadSettings();
  await loadAiSettings();

  // Auto-refresh overview every 20 seconds
  setInterval(loadOverview, 20000);
}

async function loadCurrentUser() {
  try {
    const data = await safeJsonFetch("/api/auth/me", "/api/auth/me.json");
    const user = data && data.user ? data.user : null;
    const pill = document.getElementById("userPill");
    const avatar = document.getElementById("userAvatar");
    const nameLabel = document.getElementById("userNameLabel");

    if (user && user.email) {
      localStorage.setItem("teletalk_active_email", user.email.toLowerCase().trim());
      if (pill) pill.style.display = "flex";
      if (avatar) {
        if (user.picture) {
          avatar.src = user.picture;
          avatar.style.display = "block";
        } else {
          avatar.style.display = "none";
        }
      }
      if (nameLabel) {
        nameLabel.textContent = user.name || user.email;
      }
      if (!defaultNotifyEmail) {
        defaultNotifyEmail = user.email;
        const headerEl = document.getElementById("headerRecipientEmail");
        if (headerEl) headerEl.textContent = defaultNotifyEmail;
      }
    } else {
      if (nameLabel) nameLabel.textContent = "Account";
    }
  } catch (e) {
    const nameLabel = document.getElementById("userNameLabel");
    if (nameLabel) nameLabel.textContent = "Account";
  }
}


// -------------------------------------------------------------
// Data Fetching
// -------------------------------------------------------------
async function loadOverview() {
  try {
    let data = await safeJsonFetch("/api/overview", "/data/overview.json");
    if (!data || !data.success) {
      data = await safeJsonFetch("data/overview.json");
    }

    // If overview JSON isn't available, synthesize from rawAllJobsCache if we have it
    if (!data || !data.success) {
      if (rawAllJobsCache.length > 0) {
        const matched = rawAllJobsCache.filter((j) => j.isMatch).length;
        const bb = rawAllJobsCache.filter((j) => j.source === "bb").length;
        data = {
          success: true,
          stats: {
            totalJobs: rawAllJobsCache.length,
            matchedJobs: matched,
            seenCount: rawAllJobsCache.length,
            bbJobs: bb,
            noticesCount: rawAllNoticesCache.length,
            matchedNoticesCount: rawAllNoticesCache.filter((n) => n.isMatch).length,
          },
        };
      }
    }

    if (!data || !data.stats) return;

    // Update Stats Cards
    document.getElementById("statTotalJobs").textContent = data.stats.totalJobs.toLocaleString();
    document.getElementById("statMatchedJobs").textContent = data.stats.matchedJobs.toLocaleString();
    document.getElementById("statSeenJobs").textContent = data.stats.seenCount.toLocaleString();

    // BB Jobs stat
    const bbCount = data.stats.bbJobs || 0;
    const bbEl = document.getElementById("statBBJobs");
    if (bbEl) {
      bbEl.textContent = bbCount.toLocaleString();
      const bbSub = document.getElementById("statBBSub");
      if (bbSub) bbSub.textContent = bbCount > 0 ? `${bbCount} job${bbCount !== 1 ? 's' : ''} tracked` : "erecruitment.bb.org.bd";
    }

    // BB Notice Board stats
    const noticesCount = data.stats.noticesCount || 0;
    const matchedNoticesCount = data.stats.matchedNoticesCount || 0;
    const noticesEl = document.getElementById("statNoticesCount");
    if (noticesEl) noticesEl.textContent = noticesCount.toLocaleString();
    const noticesMatchedEl = document.getElementById("statNoticesMatchedCount");
    if (noticesMatchedEl) noticesMatchedEl.textContent = matchedNoticesCount.toLocaleString();
    const navNoticesEl = document.getElementById("navNoticesCount");
    if (navNoticesEl) navNoticesEl.textContent = noticesCount.toLocaleString();
    const mNavNoticesBadge = document.getElementById("mNavNoticesBadge");
    if (mNavNoticesBadge) mNavNoticesBadge.textContent = noticesCount.toLocaleString();
    const mDrawerNoticesCount = document.getElementById("mDrawerNoticesCount");
    if (mDrawerNoticesCount) mDrawerNoticesCount.textContent = noticesCount.toLocaleString();

    if (data.stats.lastScrape) {
      const lastScrapeTimestamp = data.stats.lastScrape.timestamp;
      const lastScrapeDate = formatDate(lastScrapeTimestamp, { dateOnly: true });
      const lastScrapeTime = formatTime(lastScrapeTimestamp);
      const relativeTime = formatRelativeTime(lastScrapeTimestamp);
      const lastScrapedEl = document.getElementById("statLastScrapedTime");
      lastScrapedEl.textContent = lastScrapeDate === "Check circular" ? "Never" : lastScrapeDate;
      lastScrapedEl.title = formatDate(lastScrapeTimestamp);
      document.getElementById("statLastScrapedSub").textContent =
        `${lastScrapeTime || relativeTime} • ${data.stats.lastScrape.durationSeconds || 120}s (${data.stats.lastScrape.status || 'OK'})`;
      if (data.stats.lastScrape.circularsScanned) {
        document.getElementById("statCircularsSub").textContent = `${data.stats.lastScrape.circularsScanned} circulars scanned`;
      }
    }

    document.getElementById("statSmtpStatus").textContent = "Ready";
    document.getElementById("statSmtpSub").textContent = "smtp.titan.email:587";
    document.getElementById("headerRecipientEmail").textContent = "taion@razibmarketing.net";

    // Profile badge & Autofill indicator status
    const navProfileBadge = document.getElementById("navProfileBadge");
    if (navProfileBadge) {
      navProfileBadge.textContent = "Active";
      navProfileBadge.style.background = "rgba(16, 185, 129, 0.15)";
      navProfileBadge.style.color = "#10b981";
      navProfileBadge.style.border = "1px solid rgba(16, 185, 129, 0.3)";
    }

    // Scheduler status (Cloudflare cron/agents on the Worker, local timer here)
    const schedPill = document.getElementById("schedulerStatusPill");
    if (schedPill) {
      const scheduler = data.stats.scheduler || {};
      const intervalHours = Math.max(
        1,
        Math.round(Number(scheduler.intervalMinutes || 360) / 60)
      );
      const schedLabel =
        scheduler.mode ||
        (scheduler.enabled
          ? `Local scheduler: Every ${intervalHours}h`
          : "Auto-scan disabled");
      const schedDot =
        scheduler.enabled === false && !scheduler.mode ? "amber" : "green";
      schedPill.innerHTML = `<span class="status-dot ${schedDot}"></span><span></span>`;
      const schedText = schedPill.querySelector("span:last-child");
      if (schedText) schedText.textContent = schedLabel;
    }
  } catch (err) {
    console.error("Failed to load overview:", err);
  }
}

function updateHideExpiredVisibility() {
  const control = document.getElementById("hideExpiredControl");
  if (!control) return;
  const isSpecial = currentFilter === "notices" || currentFilter === "notice" || currentFilter === "applied";
  control.style.display = isSpecial ? "none" : "inline-flex";
}

async function loadJobs() {
  const grid = document.getElementById("jobsGrid");
  updateHideExpiredVisibility();

  if (currentFilter === "applied") {
    if (appliedJobsList.length === 0) await loadAppliedJobs();
    updateTabCounts();
    renderAppliedJobs();
    return;
  }

  if (currentFilter === "notices" || currentFilter === "notice") {
    try {
      let data = await safeJsonFetch("/api/bb/notices", "/data/bb-notices.json");
      if (!data) data = await safeJsonFetch("data/bb-notices.json");
      if (Array.isArray(data)) {
        allNotices = data;
      } else if (data && data.notices) {
        allNotices = data.notices;
      }
      rawAllNoticesCache = allNotices;
      updateTabCounts();
      renderNotices(allNotices);
      return;
    } catch (err) {
      grid.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">❌</div>
          <div class="empty-title">Error Loading Notices</div>
          <div class="empty-desc">${err.message}</div>
        </div>
      `;
      return;
    }
  }

  try {
    let data = await safeJsonFetch(`/api/jobs?filter=${currentFilter}&limit=300`, "/data/jobs.json");
    if (!data) data = await safeJsonFetch("data/jobs.json");

    if (Array.isArray(data)) {
      rawAllJobsCache = data;
      if (currentFilter === "matched") {
        allJobs = data.filter((j) => j.isMatch);
      } else if (currentFilter === "bb") {
        allJobs = data.filter((j) => j.source === "bb");
      } else if (currentFilter === "other") {
        allJobs = data.filter((j) => !j.isMatch && j.source !== "bb");
      } else {
        allJobs = data;
      }
    } else if (data && data.jobs) {
      allJobs = data.jobs;
      if (currentFilter === "all" || rawAllJobsCache.length === 0) {
        rawAllJobsCache = data.jobs;
      }
    } else {
      throw new Error("Could not load jobs from server or static cache.");
    }

    updateTabCounts();
    renderJobs(allJobs);
  } catch (err) {
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">❌</div>
        <div class="empty-title">Error Loading Jobs</div>
        <div class="empty-desc">${err.message}</div>
      </div>
    `;
  }
}

// -------------------------------------------------------------
// My Applications (applied + paid tracking)
// -------------------------------------------------------------
async function loadAppliedJobs() {
  try {
    const data = await safeJsonFetch("/api/applied-jobs");
    if (data && Array.isArray(data.appliedJobs)) {
      appliedJobsList = data.appliedJobs;
    } else if (Array.isArray(data)) {
      appliedJobsList = data;
    }
  } catch (_) {
    // Keep the last known list. Applied records are dynamic, so there is no
    // static JSON fallback (unlike jobs/notices).
  }
  return appliedJobsList;
}

function normalizeAppliedId(value) {
  return String(value || "").trim().toLowerCase().replace(/^bb[-_]/, "");
}

function getAppliedJobId(job) {
  const raw = String(job?.id || "");
  return job?.source === "bb" ? raw.replace(/^BB[-_]/i, "") : raw;
}

function findAppliedEntry(job) {
  if (!job) return null;
  const key = normalizeAppliedId(getAppliedJobId(job));
  if (!key) return null;
  return appliedJobsList.find((a) => normalizeAppliedId(a.jobId) === key) || null;
}

function getBankAppliedJobs() {
  return appliedJobsList.filter((a) => (a.source || "bb") !== "teletalk");
}

async function refreshAppliedState() {
  await loadAppliedJobs();

  if (currentFilter === "applied") {
    renderAppliedJobs();
  } else if (currentFilter === "notices" || currentFilter === "notice") {
    renderNotices(allNotices);
  } else {
    renderJobs(allJobs);
  }
  updateTabCounts();

  const modal = document.getElementById("modalNoticeBoard");
  if (modal && modal.style.display !== "none") {
    updateNoticeBoardCounts();
    renderTrackedAppliedJobsList();
    if (noticeFilterMode !== "manage-applied") renderModalNotices();
  }
}

function renderAppliedJobs() {
  const grid = document.getElementById("jobsGrid");
  if (!grid) return;

  const search = (document.getElementById("inputSearchJobs")?.value || "").trim().toLowerCase();
  let list = appliedJobsList;
  if (search) {
    list = list.filter(
      (a) =>
        (a.title || "").toLowerCase().includes(search) ||
        (a.organization || "").toLowerCase().includes(search) ||
        String(a.jobId || "").toLowerCase().includes(search)
    );
  }

  if (list.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">✅</div>
        <div class="empty-title">No Applications Recorded</div>
        <div class="empty-desc">Open any job and click <strong>Mark Applied</strong>. Once it is in this list you can mark the application fee as paid, and the status is remembered.</div>
      </div>
    `;
    return;
  }

  grid.innerHTML = list.map((app) => createAppliedCardHtml(app)).join("");
}

function createAppliedCardHtml(app) {
  const paid = Boolean(app.paid);
  const isTeletalk = (app.source || "bb") === "teletalk";
  const sourceLabel = isTeletalk ? "Teletalk / Government" : "Bangladesh Bank / BSCS";
  const noticesCount = Number(app.noticesCount || 0);

  return `
    <div class="job-card applied-record-card ${paid ? "is-paid" : ""}">
      <div>
        <div class="card-top">
          <span class="job-id-badge">${escapeHtml(app.jobId || "N/A")}</span>
          <span class="status-pill-applied">✅ Applied</span>
          <span class="status-pill-${paid ? "paid" : "unpaid"}">${paid ? "💳 Fee Paid" : "💳 Fee Not Paid"}</span>
          ${noticesCount > 0 ? `<span class="match-badge">📋 ${noticesCount} notice${noticesCount === 1 ? "" : "s"}</span>` : ""}
        </div>
        <h3 class="job-title">${escapeHtml(app.title || "Job Post")}</h3>
        <div class="job-org">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21h18M3 7v14M21 7v14M6 21V11M10 21V11M14 21V11M18 21V11M12 3l9 4H3l9-4z"></path></svg>
          <span>${escapeHtml(app.organization || sourceLabel)}</span>
        </div>
        <div class="meta-row">
          <span>Source: <strong>${escapeHtml(sourceLabel)}</strong></span>
          <span>Applied: <strong>${escapeHtml(app.appliedDate ? formatDate(app.appliedDate) : "Recorded")}</strong></span>
          ${app.rollNo ? `<span>Roll: <strong>${escapeHtml(app.rollNo)}</strong></span>` : ""}
          ${paid && app.paidAt ? `<span>Paid: <strong>${escapeHtml(formatDate(app.paidAt))}</strong></span>` : ""}
        </div>
      </div>
      <div class="card-actions">
        <button class="btn btn-sm ${paid ? "btn-secondary" : "btn-paid"}" onclick="toggleAppliedPaid('${escapeHtml(app.id)}')">
          ${paid ? "↩️ Mark Unpaid" : "💳 Mark as Paid"}
        </button>
        <button class="btn btn-outline btn-sm" onclick="removeAppliedEntry('${escapeHtml(app.id)}', '${escapeHtml(app.jobId)}')" style="color: #f43f5e; border-color: rgba(244,63,94,0.3);">
          🗑️ Remove
        </button>
      </div>
    </div>
  `;
}

// -------------------------------------------------------------
// Confirmation popup (styled, promise-based)
// -------------------------------------------------------------
let confirmDialogResolver = null;

function showConfirmDialog({
  title = "Please confirm",
  message = "Are you sure?",
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
} = {}) {
  const modal = document.getElementById("modalConfirm");
  if (!modal) return Promise.resolve(window.confirm(message));

  if (confirmDialogResolver) closeConfirmDialog(false);

  const titleEl = document.getElementById("confirmTitle");
  const messageEl = document.getElementById("confirmMessage");
  const okBtn = document.getElementById("btnConfirmOk");
  const cancelBtn = document.getElementById("btnConfirmCancel");

  if (titleEl) titleEl.textContent = title;
  if (messageEl) messageEl.textContent = message;
  if (okBtn) {
    okBtn.textContent = confirmLabel;
    okBtn.className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
  }
  if (cancelBtn) cancelBtn.textContent = cancelLabel;

  modal.style.display = "flex";
  okBtn?.focus();

  return new Promise((resolve) => {
    confirmDialogResolver = resolve;
  });
}

function closeConfirmDialog(result) {
  const modal = document.getElementById("modalConfirm");
  if (modal) modal.style.display = "none";
  const resolve = confirmDialogResolver;
  confirmDialogResolver = null;
  if (resolve) resolve(Boolean(result));
}

window.toggleJobApplied = async function (jobId) {
  const job =
    (rawAllJobsCache || []).find((j) => String(j.id) === String(jobId)) ||
    (allJobs || []).find((j) => String(j.id) === String(jobId));

  if (!job) {
    showToast("⚠️ Could not find that job. Refresh and try again.", "error");
    return;
  }

  const existing = findAppliedEntry(job);

  const confirmed = await showConfirmDialog(
    existing
      ? {
          title: "Remove Application?",
          message: `Remove "${job.title}" (Job ID: ${getAppliedJobId(job)}) from your applications?\n\nIts paid status will also be cleared.`,
          confirmLabel: "🗑️ Remove",
          danger: true,
        }
      : {
          title: "Mark as Applied?",
          message: `Record this job as one you have applied for?\n\n${job.title}\nJob ID: ${getAppliedJobId(job)}`,
          confirmLabel: "✅ Mark Applied",
        }
  );
  if (!confirmed) return;

  try {
    if (existing) {
      const res = await fetch(`/api/applied-jobs/${encodeURIComponent(existing.id)}`, { method: "DELETE" });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to remove");
      showToast(`Removed "${job.title}" from your applications.`, "info");
    } else {
      const res = await fetch("/api/applied-jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jobId: getAppliedJobId(job),
          title: job.title,
          organization: job.category || (job.source === "bb" ? "Bangladesh Bank" : "Government Portal"),
          source: job.source === "bb" ? "bb" : "teletalk",
          applied: true,
          paid: false,
          appliedDate: new Date().toISOString().split("T")[0],
          sendEmailImmediately: false,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to save");
      showToast(`✅ Marked "${job.title}" as applied.`, "success");
    }
    await refreshAppliedState();
  } catch (err) {
    showToast(`❌ ${err.message}`, "error");
  }
};

window.toggleAppliedPaid = async function (recordId) {
  const entry =
    appliedJobsList.find((a) => String(a.id) === String(recordId)) ||
    appliedJobsList.find((a) => String(a.jobId) === String(recordId));
  if (!entry) return;

  const nextPaid = !entry.paid;
  const confirmed = await showConfirmDialog({
    title: nextPaid ? "Mark Fee as Paid?" : "Mark Fee as Unpaid?",
    message: nextPaid
      ? `Remember that the application fee for Job ID ${entry.jobId} has been paid?`
      : `Mark the application fee for Job ID ${entry.jobId} as not paid?`,
    confirmLabel: nextPaid ? "💳 Yes, Paid" : "↩️ Mark Unpaid",
    danger: !nextPaid,
  });
  if (!confirmed) return;

  try {
    const res = await fetch(`/api/applied-jobs/${encodeURIComponent(entry.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paid: nextPaid }),
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || "Failed to update");
    showToast(
      nextPaid ? `💳 Marked Job ID ${entry.jobId} as paid.` : `Marked Job ID ${entry.jobId} as unpaid.`,
      nextPaid ? "success" : "info"
    );
    await refreshAppliedState();
  } catch (err) {
    showToast(`❌ ${err.message}`, "error");
  }
};

window.removeAppliedEntry = async function (id, jobId) {
  const confirmed = await showConfirmDialog({
    title: "Remove Application?",
    message: `Remove Job ID ${jobId} from your applications?\n\nAny paid status will also be cleared.`,
    confirmLabel: "🗑️ Remove",
    danger: true,
  });
  if (!confirmed) return;

  try {
    const res = await fetch(`/api/applied-jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || "Failed to remove");
    showToast(`🗑️ Removed Job ID ${jobId} from your applications.`, "info");
    await refreshAppliedState();
  } catch (err) {
    showToast(`❌ ${err.message}`, "error");
  }
};

async function updateTabCounts() {
  const appliedCountEl = document.getElementById("tabCountApplied");
  if (appliedCountEl) appliedCountEl.textContent = appliedJobsList.length;

  try {
    // Always use the server totals. Counting the currently loaded filter
    // under-reports "All Jobs", "Other Roles", and BB counts when the active
    // tab only contains matched jobs.
    const [matchedRes, allRes, bbRes, otherRes, noticesRes] = await Promise.all([
      safeJsonFetch("/api/jobs?filter=matched", "/data/jobs.json"),
      safeJsonFetch("/api/jobs?filter=all", "/data/jobs.json"),
      safeJsonFetch("/api/jobs?filter=bb", "/data/jobs.json"),
      safeJsonFetch("/api/jobs?filter=other", "/data/jobs.json"),
      safeJsonFetch("/api/bb/notices", "/data/bb-notices.json"),
    ]);

    const count = (payload, fallback) => {
      if (!payload) return null;
      if (typeof payload.total === "number") return payload.total;
      if (Array.isArray(payload)) return fallback(payload);
      return null;
    };
    const setCount = (id, value) => {
      if (value === null) return;
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    };

    setCount("tabCountMatched", count(matchedRes, (list) => list.filter((j) => j.isMatch).length));
    setCount("tabCountAll", count(allRes, (list) => list.length));
    setCount("tabCountBB", count(bbRes, (list) => list.filter((j) => j.source === "bb").length));
    setCount(
      "tabCountOther",
      count(otherRes, (list) => list.filter((j) => !j.isMatch && j.source !== "bb").length)
    );
    setCount("tabCountNotices", count(noticesRes, (list) => list.length));
  } catch (e) {}
}

function applyHideExpiredPreference(value, persist = true) {
  hideExpired = Boolean(value);
  if (persist) {
    try {
      localStorage.setItem("teletalk_hide_expired", hideExpired ? "1" : "0");
    } catch (_) {}
  }
  const checkbox = document.getElementById("chkHideExpired");
  if (checkbox) checkbox.checked = hideExpired;
  updateTabCounts();
  renderJobs(allJobs);
}

function renderJobs(jobs) {
  const grid = document.getElementById("jobsGrid");
  const search = document.getElementById("inputSearchJobs").value.trim().toLowerCase();

  let filtered = jobs;
  if (search) {
    filtered = jobs.filter(
      (j) =>
        (j.title && j.title.toLowerCase().includes(search)) ||
        (j.category && j.category.toLowerCase().includes(search)) ||
        (j.id && j.id.toLowerCase().includes(search)) ||
        (j.matchedKeywords && j.matchedKeywords.some((k) => k.toLowerCase().includes(search)))
    );
  }

  const hiddenExpiredCount = hideExpired
    ? filtered.filter((j) => isJobDeadlinePassed(j.deadline)).length
    : 0;
  if (hideExpired) {
    filtered = filtered.filter((j) => !isJobDeadlinePassed(j.deadline));
  }

  if (filtered.length === 0) {
    if (hiddenExpiredCount > 0) {
      grid.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">✅</div>
          <div class="empty-title">No Active Jobs</div>
          <div class="empty-desc">${hiddenExpiredCount} expired job${hiddenExpiredCount === 1 ? "" : "s"} ${hiddenExpiredCount === 1 ? "is" : "are"} hidden by the "Hide expired jobs" filter.</div>
          <button class="btn btn-secondary btn-sm" id="btnShowExpiredJobs" style="margin-top: 14px;">Show expired jobs</button>
        </div>
      `;
      const showExpiredButton = document.getElementById("btnShowExpiredJobs");
      if (showExpiredButton) {
        showExpiredButton.addEventListener("click", () => applyHideExpiredPreference(false));
      }
      return;
    }

    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔍</div>
        <div class="empty-title">No Jobs Found</div>
        <div class="empty-desc">No job posts match the current filter or search criteria. Click "Scrape Now" to fetch live posts from Teletalk.</div>
      </div>
    `;
    return;
  }

  grid.innerHTML = filtered.map((job) => createJobCardHtml(job)).join("");
}

function createJobCardHtml(job) {
  const kwList = Array.isArray(job.matchedKeywords) ? job.matchedKeywords : [];
  const kwBadges = kwList.map((k) => `<span class="kw-tag">${escapeHtml(k)}</span>`).join("");
  const isMatch = Boolean(job.isMatch);
  const isBB = job.source === "bb";
  const appliedEntry = findAppliedEntry(job);
  const isApplied = Boolean(appliedEntry);
  const isPaid = Boolean(appliedEntry?.paid);
  const eligibilityWarnings = Array.isArray(job.eligibility?.warnings)
    ? job.eligibility.warnings.map((w) => (typeof w === "string" ? w : w?.text)).filter(Boolean)
    : [];
  const isEligibilityRestricted = job.eligibility?.status === "restricted" && eligibilityWarnings.length > 0;

  // Format the scraper's raw deadline into a human date.
  const deadlineStr = formatDate(job.deadline);

  // BB-specific metadata section
  const bbMeta = isBB ? `
    <div class="bb-meta">
      ${job.salary ? `<div class="bb-meta-item"><span class="bb-meta-label">Salary</span><span class="bb-meta-value">${escapeHtml(job.salary)}</span></div>` : ""}
      ${job.noOfPost ? `<div class="bb-meta-item"><span class="bb-meta-label">Posts</span><span class="bb-meta-value">${escapeHtml(job.noOfPost)}</span></div>` : ""}
      ${job.payment ? `<div class="bb-meta-item"><span class="bb-meta-label">Fee</span><span class="bb-meta-value">${escapeHtml(job.payment)}</span></div>` : ""}
      ${job.educationalReq ? `<div class="bb-meta-item full-width"><span class="bb-meta-label">Education</span><span class="bb-meta-value bb-edu">${escapeHtml(job.educationalReq.slice(0, 120))}${job.educationalReq.length > 120 ? '...' : ''}</span></div>` : ""}
    </div>` : "";

  const safeId = String(job.id || Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9_-]/g, "_");
  const expired = isJobDeadlinePassed(job.deadline);

  // Action button. The live terminal is rendered full-width below the actions
  // so it can never squeeze the button grid on narrow (phone) screens.
  const autofillBtn = isBB ? `` : `
    ${expired
      ? `<button class="btn btn-sm" disabled title="The application deadline for this circular has passed — the portal only shows the advertisement now" style="opacity: 0.6; cursor: not-allowed; background: #334155; color: #94a3b8; border: 1px solid #475569; grid-column: 1 / -1;">⛔ Deadline Passed</button>`
      : `<button class="btn btn-autofill btn-sm" id="btn-autofill-${safeId}" onclick="runInlineAutofill('${safeId}', '${escapeHtml(job.applyUrl)}', '${escapeHtml(job.title)}')" title="Run autofill with live terminal output">
        🤖 Autofill
      </button>`}`;

  const inlineTerminal = isBB ? `` : `
    <div class="inline-terminal-wrap" id="wrap-term-${safeId}" style="display: none;">
      <div class="inline-terminal-box">
        <div class="inline-terminal-head">
          <span class="inline-terminal-title">
            <span class="inline-terminal-dot"></span>
            <span>LIVE TERMINAL OUTPUT</span>
          </span>
          <span class="inline-term-pill" id="term-pill-${safeId}" style="display: none;">
            ⏳ Connecting...
          </span>
          <span id="term-status-${safeId}" class="inline-terminal-status">ACTIVE</span>
        </div>
        <div id="term-text-${safeId}" class="inline-term-text">Ready...</div>
        <div id="term-fallback-${safeId}" style="display: none; margin-top: 8px;"></div>
      </div>
    </div>`;

  return `
    <div class="job-card ${isMatch ? 'is-matched' : ''} ${isBB ? 'is-bb' : ''}">
      <div>
        <div class="card-top">
          <span class="job-id-badge">${escapeHtml(job.id || "N/A")}</span>
          ${isBB ? `<span class="source-badge-bb">🏦 Bangladesh Bank</span>` : ""}
          ${isMatch ? `<span class="match-badge">🎯 CSE / IT MATCH</span>` : ""}
          ${isApplied ? `<span class="status-pill-applied">✅ Applied</span>` : ""}
          ${isPaid ? `<span class="status-pill-paid">💳 Fee Paid</span>` : ""}
          ${isEligibilityRestricted ? `<span class="match-badge" title="${escapeHtml(eligibilityWarnings.join(" | "))}" style="background: rgba(127, 29, 29, 0.35); color: #fca5a5; border: 1px solid #7f1d1d;">⛔ CHECK REQUIREMENTS</span>` : ""}
        </div>

        <h3 class="job-title">${escapeHtml(job.title)}</h3>
        <div class="job-org">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21h18M3 7v14M21 7v14M6 21V11M10 21V11M14 21V11M18 21V11M12 3l9 4H3l9-4z"></path></svg>
          <span>${escapeHtml(job.category || "Government Portal")}</span>
        </div>

        ${bbMeta}
        ${kwBadges ? `<div class="keywords-list">${kwBadges}</div>` : ""}

        <div class="meta-row">
          <span>Deadline: <strong class="deadline-tag">${escapeHtml(deadlineStr)}</strong></span>
          ${job.eligibility?.warningSentAt
            ? `<span class="alert-status-badge">⛔ Warning Sent</span>`
            : job.notifiedAt
              ? `<span class="alert-status-badge">✅ Alert Sent</span>`
              : `<span style="color: var(--text-dim);">⏳ Not Sent</span>`}
        </div>
      </div>

      <div class="card-actions">
        <a href="${escapeHtml(isBB ? "https://erecruitment.bb.org.bd/onlineapp/joblist.php" : job.applyUrl)}" target="_blank" rel="noreferrer" class="btn btn-primary btn-sm">
          🔗 Apply Online
        </a>
        ${job.pdfUrl ? `
          <a href="${escapeHtml(job.pdfUrl)}" target="_blank" rel="noreferrer" class="btn btn-secondary btn-sm" title="View Circular PDF">
            📄 Circular PDF
          </a>` : `
          <button class="btn btn-secondary btn-sm" disabled style="opacity: 0.5;">
            📄 No PDF
          </button>
        `}
        ${autofillBtn}
        <button class="btn btn-sm ${isApplied ? "btn-applied" : "btn-outline"}" onclick="toggleJobApplied('${escapeHtml(job.id)}')" title="${isApplied ? "Click to remove from your applications" : "Record that you applied for this job"}">
          ${isApplied ? "✅ Applied" : "☑️ Mark Applied"}
        </button>
        ${isApplied ? `
          <button class="btn btn-sm ${isPaid ? "btn-paid" : "btn-outline"}" onclick="toggleAppliedPaid('${escapeHtml(appliedEntry.id)}')" title="Remember whether the application fee was paid">
            ${isPaid ? "💳 Paid" : "💳 Mark Paid"}
          </button>
        ` : ""}
        ${isBB ? `
          <button class="btn-track-applied" onclick="trackJobAsApplied('${escapeHtml(job.id)}')" title="Enter roll number / tracking ID and get exam & result notices">
            ⭐ ${isApplied ? "Edit Details" : "Track with Roll No."}
          </button>
        ` : ""}
        <button class="btn btn-outline btn-sm" onclick="openSendAlertModal('${escapeHtml(job.id)}')" title="Send Titan SMTP Email alert">
          ✉️ Send Alert
        </button>
      </div>
      ${inlineTerminal}
    </div>
  `;
}

// -------------------------------------------------------------
// Bangladesh Bank Notice Board Rendering
// -------------------------------------------------------------
function renderNotices(notices) {
  const grid = document.getElementById("jobsGrid");
  const search = document.getElementById("inputSearchJobs").value.trim().toLowerCase();

  let filtered = notices;
  if (search) {
    filtered = notices.filter(
      (n) =>
        (n.title && n.title.toLowerCase().includes(search)) ||
        (n.circularFor && n.circularFor.toLowerCase().includes(search)) ||
        (n.jobId && String(n.jobId).toLowerCase().includes(search)) ||
        (n.matchedKeywords && n.matchedKeywords.some((k) => k.toLowerCase().includes(search)))
    );
  }

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📋</div>
        <div class="empty-title">No Notices Found</div>
        <div class="empty-desc">No notices match your criteria. Click "Sync BB Now" to pull fresh notices from Bangladesh Bank portal.</div>
      </div>
    `;
    return;
  }

  grid.innerHTML = filtered.map((notice) => createNoticeCardHtml(notice)).join("");
}

function createNoticeCardHtml(notice) {
  const isMatch = Boolean(notice.isMatch);
  const kwList = Array.isArray(notice.matchedKeywords) ? notice.matchedKeywords : [];
  const kwBadges = kwList.map((k) => `<span class="kw-tag">${escapeHtml(k)}</span>`).join("");
  const circularForClass = getCircularForBadgeClass(notice.circularFor);

  return `
    <div class="job-card is-notice-card ${isMatch ? 'is-matched notice-matched' : ''}">
      <div>
        <div class="card-top">
          <span class="job-id-badge">Job ID: ${escapeHtml(notice.jobId || "N/A")}</span>
          <span class="badge-circular-for ${circularForClass}">${escapeHtml(notice.circularFor || "Notice")}</span>
          ${isMatch ? `<span class="match-badge">🎯 IT / CSE MATCH</span>` : ""}
        </div>

        <h3 class="job-title notice-title ${isMatch ? 'text-highlight-it' : ''}">
          ${escapeHtml(notice.title)}
        </h3>

        <div class="job-org">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21h18M3 7v14M21 7v14M6 21V11M10 21V11M14 21V11M18 21V11M12 3l9 4H3l9-4z"></path></svg>
          <span>Bangladesh Bank (BSCS)</span>
        </div>

        ${kwBadges ? `<div class="keywords-list">${kwBadges}</div>` : ""}

        <div class="notice-meta-grid">
          <div class="notice-date-item">
            <span class="notice-date-label">Published</span>
            <strong class="notice-date-val">${escapeHtml(formatDate(notice.publishDate || "N/A"))}</strong>
          </div>
          <div class="notice-date-item">
            <span class="notice-date-label">Exam / Deadline</span>
            <strong class="notice-date-val ${isMatch ? 'text-gold' : ''}">${escapeHtml(formatDate(notice.closeDate || "N/A"))}</strong>
          </div>
        </div>
      </div>

      <div class="card-actions notice-card-actions">
        ${notice.pdfUrl ? `
          <a href="${escapeHtml(notice.pdfUrl)}" target="_blank" rel="noreferrer" class="btn btn-primary btn-sm" title="View Official PDF Circular / Results">
            📄 Details
          </a>
          <a href="${escapeHtml(notice.pdfUrl)}" download target="_blank" rel="noreferrer" class="btn btn-secondary btn-sm" title="Download Official PDF">
            ⬇️ PDF
          </a>
        ` : `
          <button class="btn btn-secondary btn-sm" disabled style="opacity: 0.5;">
            📄 No PDF
          </button>
        `}
      </div>
    </div>
  `;
}

function getCircularForBadgeClass(circularFor = "") {
  const c = String(circularFor).toLowerCase();
  if (c.includes("selected")) return "badge-selected";
  if (c.includes("viva")) return "badge-viva";
  if (c.includes("mcq")) return "badge-mcq";
  if (c.includes("written")) return "badge-written";
  return "badge-default";
}

// -------------------------------------------------------------
// Notice Board Modal Logic
// -------------------------------------------------------------
// -------------------------------------------------------------
// Notice Board & Applied Bank Jobs Modal Logic
// -------------------------------------------------------------
async function openNoticeBoardModal() {
  const modal = document.getElementById("modalNoticeBoard");
  if (!modal) return;
  modal.style.display = "flex";

  const emailSpan = document.getElementById("appliedJobAlertRecipientEmail");
  if (emailSpan) emailSpan.textContent = defaultNotifyEmail;

  try {
    const [noticesData, appliedData] = await Promise.all([
      safeJsonFetch("/api/bb/notices", "/data/bb-notices.json"),
      safeJsonFetch("/api/applied-jobs"),
    ]);

    allNotices = (noticesData && noticesData.notices) || (Array.isArray(noticesData) ? noticesData : []);
    if (appliedData && Array.isArray(appliedData.appliedJobs)) {
      appliedJobsList = appliedData.appliedJobs;
    }

    updateNoticeBoardCounts();
    setNoticeTab(noticeFilterMode || "all");
  } catch (err) {
    console.error("Error opening notice modal:", err);
  }
}

function updateNoticeBoardCounts() {
  const countAll = allNotices.length;
  const countMatched = allNotices.filter((n) => n.isMatch).length;
  const countApplied = allNotices.filter((n) => n.isAppliedMatch).length;
  const countTracked = getBankAppliedJobs().length;

  const elAll = document.getElementById("modalNoticeCountAll");
  if (elAll) elAll.textContent = countAll;
  const elMatched = document.getElementById("modalNoticeCountMatched");
  if (elMatched) elMatched.textContent = countMatched;
  const elApplied = document.getElementById("modalNoticeCountApplied");
  if (elApplied) elApplied.textContent = countApplied;
  const elTracked = document.getElementById("modalAppliedJobsCount");
  if (elTracked) elTracked.textContent = countTracked;
  const elListCount = document.getElementById("trackedAppliedJobsListCount");
  if (elListCount) elListCount.textContent = countTracked;

  const navNoticesEl = document.getElementById("navNoticesCount");
  if (navNoticesEl) navNoticesEl.textContent = countAll;
  const tabNoticesEl = document.getElementById("tabCountNotices");
  if (tabNoticesEl) tabNoticesEl.textContent = countAll;
}

function setNoticeTab(tab) {
  noticeFilterMode = tab;

  const btnAll = document.getElementById("btnNoticeFilterAll");
  const btnApplied = document.getElementById("btnNoticeFilterApplied");
  const btnMatched = document.getElementById("btnNoticeFilterMatched");
  const btnManage = document.getElementById("btnNoticeTabManageApplied");

  if (btnAll) btnAll.className = tab === "all" ? "btn btn-sm btn-outline active" : "btn btn-sm btn-outline";
  if (btnApplied) btnApplied.className = tab === "applied" ? "btn btn-sm btn-gold active" : "btn btn-sm btn-gold";
  if (btnMatched) btnMatched.className = tab === "matched" ? "btn btn-sm btn-emerald active" : "btn btn-sm btn-emerald";
  if (btnManage) btnManage.className = tab === "manage-applied" ? "btn btn-sm btn-secondary active" : "btn btn-sm btn-secondary";

  const listContainer = document.getElementById("noticeBoardListContainer");
  const panelContainer = document.getElementById("appliedJobsPanelContainer");

  if (tab === "manage-applied") {
    if (listContainer) listContainer.style.display = "none";
    if (panelContainer) panelContainer.style.display = "block";
    renderTrackedAppliedJobsList();
  } else {
    if (panelContainer) panelContainer.style.display = "none";
    if (listContainer) listContainer.style.display = "block";
    renderModalNotices();
  }
}

function renderModalNotices() {
  const container = document.getElementById("noticeBoardList");
  const search = (document.getElementById("inputSearchNotices")?.value || "").trim().toLowerCase();

  let list = allNotices;
  if (noticeFilterMode === "matched") {
    list = list.filter((n) => n.isMatch);
  } else if (noticeFilterMode === "applied") {
    list = list.filter((n) => n.isAppliedMatch);
  }

  if (search) {
    list = list.filter(
      (n) =>
        (n.title && n.title.toLowerCase().includes(search)) ||
        (n.circularFor && n.circularFor.toLowerCase().includes(search)) ||
        (n.jobId && String(n.jobId).toLowerCase().includes(search)) ||
        (n.appliedJobTitle && n.appliedJobTitle.toLowerCase().includes(search)) ||
        (n.matchedKeywords && n.matchedKeywords.some((k) => k.toLowerCase().includes(search)))
    );
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="padding: 28px;">
        <div class="empty-icon">${noticeFilterMode === "applied" ? "⭐" : "🔍"}</div>
        <div class="empty-title">${noticeFilterMode === "applied" ? "No Notices Found for Applied Bank Jobs" : "No Notices Found"}</div>
        <div class="empty-desc" style="max-width: 480px; margin: 0 auto;">
          ${noticeFilterMode === "applied"
            ? "No published notices currently match your tracked Job ID codes. Click 'Applied Bank Jobs' to add your application Job ID code (e.g. 10225)!"
            : "No notices match the filter. Try switching to 'All Notices' or clearing search."}
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map((n) => {
      const isMatch = Boolean(n.isMatch);
      const isApplied = Boolean(n.isAppliedMatch);
      const kwBadges = (n.matchedKeywords || []).map((k) => `<span class="kw-tag">${escapeHtml(k)}</span>`).join("");
      const circClass = getCircularForBadgeClass(n.circularFor);

      return `
        <div class="modal-notice-row ${isApplied ? 'applied-match-row' : isMatch ? 'matched-row' : ''}">
          <div class="modal-notice-left">
            <div class="modal-notice-top">
              <span class="job-id-badge ${isApplied ? 'badge-gold-bg' : ''}">Job ID: ${escapeHtml(n.jobId || "N/A")}</span>
              <span class="badge-circular-for ${circClass}">${escapeHtml(n.circularFor || "Notice")}</span>
              ${isApplied ? `<span class="badge-applied-job">⭐ APPLIED POST</span>` : ""}
              ${isMatch && !isApplied ? `<span class="match-badge">🎯 IT / CSE MATCH</span>` : ""}
            </div>
            <div class="modal-notice-title ${isApplied ? 'applied-title' : isMatch ? 'matched-title' : ''}">
              ${escapeHtml(n.title)}
            </div>
            <div class="modal-notice-meta">
              <div class="notice-meta-dates">
                <span>📅 <strong>${escapeHtml(formatDate(n.publishDate || "N/A"))}</strong></span>
                <span>⏰ Exam: <strong>${escapeHtml(formatDate(n.closeDate || "N/A"))}</strong></span>
                ${n.appliedJobRoll ? `<span>Roll: <strong style="color: #fbbf24;">${escapeHtml(n.appliedJobRoll)}</strong></span>` : ""}
              </div>
              ${kwBadges ? `<div class="notice-kw-row">${kwBadges}</div>` : ""}
            </div>
          </div>
          <div class="modal-notice-actions">
            ${isApplied ? `
              <button class="btn btn-gold btn-sm btn-notice-action" onclick="sendNoticeAlertEmail('${escapeHtml(n.id || n.jobId)}', '${escapeHtml(n.jobId)}')" title="Send urgent alert email for this notice now">
                ✉️ Email Alert
              </button>
            ` : ""}
            ${n.pdfUrl ? `
              <a href="${escapeHtml(n.pdfUrl)}" target="_blank" rel="noreferrer" class="btn btn-primary btn-sm btn-notice-action">
                📄 View Details
              </a>
              <a href="${escapeHtml(n.pdfUrl)}" download target="_blank" rel="noreferrer" class="btn btn-outline btn-sm btn-notice-action">
                ⬇️ PDF
              </a>
            ` : `
              <span class="no-pdf-tag">No PDF</span>
            `}
          </div>
        </div>
      `;
    })
    .join("");
}

function renderTrackedAppliedJobsList() {
  const container = document.getElementById("trackedAppliedJobsList");
  if (!container) return;

  const bankList = getBankAppliedJobs();
  if (bankList.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="padding: 24px; border: 1px dashed var(--border-color); border-radius: var(--radius-sm);">
        <div class="empty-icon">💼</div>
        <div class="empty-title">No Applied Bank Jobs Tracked Yet</div>
        <div class="empty-desc">Enter your application Job ID code (e.g. 10225, 10226) in the form above. The notifier will monitor Bangladesh Bank notices and send alerts directly to your email!</div>
      </div>
    `;
    return;
  }

  container.innerHTML = bankList
    .map((app) => {
      const matchingCount = app.noticesCount || 0;
      return `
        <div class="applied-job-card ${matchingCount > 0 ? 'has-notices' : ''}">
          <div style="flex: 1;">
            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap;">
              <span class="job-id-badge" style="background: rgba(245, 158, 11, 0.2); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.4); font-size: 12px; font-weight: 800;">
                Job ID: ${escapeHtml(app.jobId)}
              </span>
              <span style="font-weight: 700; font-size: 14px; color: var(--text-main);">${escapeHtml(app.title)}</span>
              <span style="font-size: 12px; color: var(--text-muted);">&bull; ${escapeHtml(app.organization)}</span>
              <span class="status-pill-${app.paid ? "paid" : "unpaid"}">${app.paid ? "💳 Fee Paid" : "💳 Fee Not Paid"}</span>
            </div>
            <div style="display: flex; gap: 14px; font-size: 11.5px; color: var(--text-dim); flex-wrap: wrap;">
              ${app.rollNo ? `<span>Roll No: <strong style="color: #cbd5e1;">${escapeHtml(app.rollNo)}</strong></span>` : ""}
              ${app.trackingNo ? `<span>Tracking No: <strong style="color: #cbd5e1;">${escapeHtml(app.trackingNo)}</strong></span>` : ""}
              <span>Applied: <strong>${escapeHtml(app.appliedDate ? formatDate(app.appliedDate) : "Recorded")}</strong></span>
              ${matchingCount > 0 ? `<span style="color: #fbbf24; font-weight: 700;">🎯 ${matchingCount} Official Notice(s) Found!</span>` : `<span style="color: #94a3b8;">No notices published yet</span>`}
            </div>
          </div>
          <div style="display: flex; gap: 8px; align-items: center; flex-shrink: 0;">
            ${matchingCount > 0 ? `
              <button class="btn btn-gold btn-sm" onclick="filterNoticesByJobId('${escapeHtml(app.jobId)}')" title="View notices for this Job ID">
                🔍 View ${matchingCount} Notice${matchingCount > 1 ? 's' : ''}
              </button>
            ` : ""}
            <button class="btn btn-sm ${app.paid ? "btn-secondary" : "btn-paid"}" onclick="toggleAppliedPaid('${escapeHtml(app.id)}')" title="Remember whether the application fee was paid">
              ${app.paid ? "↩️ Mark Unpaid" : "💳 Mark Paid"}
            </button>
            <button class="btn btn-outline btn-sm" onclick="removeAppliedJob('${escapeHtml(app.id)}', '${escapeHtml(app.jobId)}')" style="color: #f43f5e; border-color: rgba(244,63,94,0.3);" title="Remove from tracked jobs">
              🗑️ Delete
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

window.filterNoticesByJobId = function (jobId) {
  setNoticeTab("all");
  const searchInput = document.getElementById("inputSearchNotices");
  if (searchInput) {
    searchInput.value = jobId;
    renderModalNotices();
  }
};

window.sendNoticeAlertEmail = async function (noticeId, jobId) {
  showToast(`✉️ Sending alert email for Job ID ${jobId} to ${defaultNotifyEmail}...`, "info");
  try {
    const res = await fetch("/api/bb/notices/notify-test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ noticeId, recipientEmail: defaultNotifyEmail }),
    });
    const data = await res.json();
    if (data.success) {
      showToast(`✅ ${data.message}`, "success");
    } else {
      showToast(`❌ ${data.error}`, "error");
    }
  } catch (err) {
    showToast(`❌ Error: ${err.message}`, "error");
  }
};

window.removeAppliedJob = async function (id, jobId) {
  const confirmed = await showConfirmDialog({
    title: "Stop Tracking Job?",
    message: `Stop tracking exam/result notices for Job ID ${jobId}?`,
    confirmLabel: "🗑️ Delete",
    danger: true,
  });
  if (!confirmed) return;

  try {
    const res = await fetch(`/api/bb/applied-jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      showToast(`🗑️ Removed Job ID ${jobId} from tracked jobs.`, "info");
      await openNoticeBoardModal();
    }
  } catch (err) {
    showToast(`Error deleting applied job: ${err.message}`, "error");
  }
};

window.trackJobAsApplied = async function (jobId) {
  const job =
    (rawAllJobsCache || []).find((j) => String(j.id) === String(jobId)) ||
    (allJobs || []).find((j) => String(j.id) === String(jobId)) ||
    {};
  const cleanJobId = String(jobId).replace(/^bb[-_]/i, "").trim();
  await openNoticeBoardModal();
  setNoticeTab("manage-applied");

  const idInput = document.getElementById("appliedInputJobId");
  const titleInput = document.getElementById("appliedInputTitle");
  const orgInput = document.getElementById("appliedInputOrg");
  const rollInput = document.getElementById("appliedInputRoll");
  const paidInput = document.getElementById("appliedInputPaid");

  if (idInput) idInput.value = cleanJobId;
  if (titleInput) titleInput.value = job.title || "";
  if (orgInput) orgInput.value = job.category || "Bangladesh Bank";
  if (paidInput) paidInput.checked = Boolean(findAppliedEntry(job)?.paid);
  if (rollInput) rollInput.focus();

  showToast(`⭐ Ready to track Job ID ${cleanJobId}. Fill in your roll number if available and click "Save & Start Tracking"!`, "info");
};

// -------------------------------------------------------------
// Live SSE Logs
// -------------------------------------------------------------
// Live scrape console. Polls a small JSON endpoint instead of using SSE:
// proxies/tunnels (e.g. Cloudflare) can buffer event streams, which leaves
// the terminal empty even while a scan is actually running.
let logPollTimer = null;
let lastRenderedLogsKey = "";
let lastCompletionKey = "";

function connectLiveLogEvents() {
  const terminalLogs = document.getElementById("terminalLogs");
  const bannerLog = document.getElementById("scraperBannerLog");

  const render = (logs) => {
    if (!terminalLogs) return;
    const key = (logs || []).map((l) => `${l.time}|${l.message}|${l.isComplete ? 1 : 0}`).join("\n");
    if (key === lastRenderedLogsKey) return;
    lastRenderedLogsKey = key;

    terminalLogs.innerHTML = "";
    (logs || []).forEach((data) => {
      if (!data.message) return;
      if (bannerLog) bannerLog.textContent = data.message;
      const logEl = document.createElement("div");
      logEl.className = `log-entry ${data.isError ? "error" : data.message.includes("MATCH") ? "match" : ""}`;
      logEl.textContent = `[${data.time || new Date().toLocaleTimeString()}] ${data.message}`;
      terminalLogs.appendChild(logEl);
    });

    const autoScroll = document.getElementById("chkAutoScroll");
    if (!autoScroll || autoScroll.checked) {
      terminalLogs.scrollTop = terminalLogs.scrollHeight;
    }

    const doneEntry = (logs || []).find((l) => l.isComplete);
    const doneKey = doneEntry ? `${doneEntry.time}|${doneEntry.message}` : "";
    if (doneEntry && doneKey !== lastCompletionKey) {
      lastCompletionKey = doneKey;
      loadOverview();
      loadJobs();
      showToast("Scrape completed successfully!", "success");
    }
  };

  const tick = async () => {
    try {
      const res = await fetch(`/api/scrape/logs?t=${Date.now()}`);
      if (!res.ok) return;
      const data = await res.json();
      render(data.logs);
    } catch (_) {}
  };

  if (logPollTimer) clearInterval(logPollTimer);
  logPollTimer = setInterval(tick, 2000);
  tick();
}

// -------------------------------------------------------------
// Send Job Alert Modal
// -------------------------------------------------------------
window.openSendAlertModal = function (jobId) {
  const job = allJobs.find((j) => j.id === jobId);
  if (!job) return;
  currentAlertJob = job;

  const preview = document.getElementById("sendAlertJobPreview");
  preview.innerHTML = `
    <div class="preview-title">${escapeHtml(job.title)}</div>
    <div class="preview-org">${escapeHtml(job.category || 'Government Organization')}</div>
    <div style="font-size: 12px; color: var(--text-dim); margin-top: 4px;">Job ID: ${escapeHtml(job.id)}</div>
  `;

  document.getElementById("inputAlertRecipient").value = defaultNotifyEmail;
  document.getElementById("modalSendAlert").style.display = "flex";
};

async function handleConfirmSendAlert() {
  if (!currentAlertJob) return;
  const recipient = document.getElementById("inputAlertRecipient").value.trim();
  if (!recipient) {
    showToast("Please provide a recipient email address.", "error");
    return;
  }

  const btn = document.getElementById("btnConfirmSendAlert");
  btn.disabled = true;
  btn.textContent = "Sending via Titan SMTP...";

  try {
    const res = await fetch("/api/jobs/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId: currentAlertJob.id, emailTo: recipient }),
    });
    const data = await res.json();

    if (data.success) {
      showToast(`Email alert delivered to ${recipient}!`, "success");
      document.getElementById("modalSendAlert").style.display = "none";
      loadJobs();
    } else {
      showToast(data.message || "Failed to send email alert", "error");
    }
  } catch (err) {
    showToast("Error sending email: " + err.message, "error");
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg> Send Email Now`;
  }
}

// -------------------------------------------------------------
// Keywords Management
// -------------------------------------------------------------
async function loadKeywords() {
  try {
    const data = await safeJsonFetch("/api/keywords", "/data/keywords.json");
    if (data && data.keywords) {
      targetKeywords = Array.isArray(data.keywords) ? data.keywords : (data.keywords.include || []);
      document.getElementById("navKeywordsCount").textContent = targetKeywords.length;
      renderKeywordTags();
    }
  } catch (err) {
    console.error("Error loading keywords:", err);
  }
}

function renderKeywordTags() {
  const container = document.getElementById("keywordTagsList");
  container.innerHTML = targetKeywords
    .map(
      (kw, idx) => `
      <div class="kw-badge-removable">
        <span>${escapeHtml(kw)}</span>
        <span class="remove-kw" onclick="removeKeywordTag(${idx})">&times;</span>
      </div>
    `
    )
    .join("");
}

window.removeKeywordTag = function (idx) {
  targetKeywords.splice(idx, 1);
  renderKeywordTags();
};

async function saveKeywordsList() {
  try {
    const res = await fetch("/api/keywords", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keywords: targetKeywords }),
    });
    const data = await res.json();
    if (data.success) {
      showToast("Keywords updated successfully!", "success");
      document.getElementById("navKeywordsCount").textContent = targetKeywords.length;
      document.getElementById("modalKeywords").style.display = "none";
      loadJobs();
    }
  } catch (err) {
    showToast("Failed to save keywords: " + err.message, "error");
  }
}

// -------------------------------------------------------------
// Settings & SMTP
// -------------------------------------------------------------
async function loadSettings() {
  let s = null;
  try {
    const data = await safeJsonFetch("/api/settings", "/api/settings.json");
    if (data && data.success && data.settings) {
      s = data.settings;
    }
  } catch (err) {
    console.warn("Server settings fetch fallback:", err);
  }

  // Overlay locally saved settings if present
  try {
    const local = localStorage.getItem("teletalk_settings");
    if (local) {
      const parsed = JSON.parse(local);
      s = { ...(s || {}), ...parsed };
    }
  } catch (_) {}

  if (s) {
    const activeEmail = localStorage.getItem("teletalk_active_email") || "";
    document.getElementById("cfgSmtpHost").value = s.smtpHost || "smtp.titan.email";
    document.getElementById("cfgSmtpPort").value = s.smtpPort || 587;
    document.getElementById("cfgSmtpUser").value = s.smtpUser || "";
    document.getElementById("cfgNotifyEmail").value = s.notifyEmail || activeEmail;
    document.getElementById("cfgAutoScrapeEnabled").checked = Boolean(s.autoScrapeEnabled);
    document.getElementById("cfgAutoScrapeInterval").value = s.autoScrapeIntervalMinutes || 360;

    if (s.notifyEmail || activeEmail) {
      defaultNotifyEmail = s.notifyEmail || activeEmail;
      const headerEl = document.getElementById("headerRecipientEmail");
      if (headerEl) headerEl.textContent = defaultNotifyEmail;
    }
  }
}

async function saveSettingsData() {
  const settings = {
    smtpHost: document.getElementById("cfgSmtpHost").value.trim(),
    smtpPort: parseInt(document.getElementById("cfgSmtpPort").value, 10) || 587,
    smtpUser: document.getElementById("cfgSmtpUser").value.trim(),
    notifyEmail: document.getElementById("cfgNotifyEmail").value.trim(),
    autoScrapeEnabled: document.getElementById("cfgAutoScrapeEnabled").checked,
    autoScrapeIntervalMinutes: parseInt(document.getElementById("cfgAutoScrapeInterval").value, 10) || 360,
  };

  const pass = document.getElementById("cfgSmtpPass").value.trim();
  if (pass) {
    settings.smtpPass = pass;
  }

  // 1. Immediately persist to localStorage
  try {
    localStorage.setItem("teletalk_settings", JSON.stringify(settings));
  } catch (_) {}

  if (settings.notifyEmail) {
    defaultNotifyEmail = settings.notifyEmail;
    const headerEl = document.getElementById("headerRecipientEmail");
    if (headerEl) headerEl.textContent = defaultNotifyEmail;
  }

  // 2. Synchronize to server/Worker
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });

    if (res.ok) {
      try {
        const text = await res.text();
        if (text) JSON.parse(text);
      } catch (_) {}
    }
  } catch (err) {
    console.warn("Server settings sync note:", err);
  }

  showToast("Configuration saved successfully!", "success");
  document.getElementById("modalSettings").style.display = "none";
  loadOverview();
}

async function testSmtpAction() {
  const btn = document.getElementById("btnTestSmtp");
  const resultEl = document.getElementById("smtpTestResult");

  btn.disabled = true;
  btn.textContent = "Connecting & sending test email...";
  resultEl.textContent = "";
  resultEl.className = "test-result";

  const host = document.getElementById("cfgSmtpHost").value.trim();
  const port = parseInt(document.getElementById("cfgSmtpPort").value, 10);
  const user = document.getElementById("cfgSmtpUser").value.trim();
  const pass = document.getElementById("cfgSmtpPass").value.trim();
  const to = document.getElementById("cfgNotifyEmail").value.trim();

  try {
    const res = await fetch("/api/test-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host, port, user, pass, to }),
    });

    let data = { success: res.ok };
    try {
      const text = await res.text();
      if (text) data = JSON.parse(text);
    } catch (_) {}

    if (data.success) {
      resultEl.textContent = `✅ Success: Test email delivered to ${to}!`;
      resultEl.className = "test-result success";
      showToast(`SMTP Verified! Test email sent to ${to}.`, "success");
    } else {
      resultEl.textContent = `❌ ${data.message || data.error || "Failed to send test email"}`;
      resultEl.className = "test-result error";
      showToast("SMTP Test Failed", "error");
    }
  } catch (err) {
    resultEl.textContent = `❌ ${err.message}`;
    resultEl.className = "test-result error";
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg> Send Live Test Email to Recipient`;
  }
}

// -------------------------------------------------------------
// History Modal
// -------------------------------------------------------------
async function openHistoryModal() {
  const container = document.getElementById("historyTableContainer");
  container.innerHTML = "<p style='color: #94a3b8; padding: 20px;'>Loading scrape history...</p>";
  document.getElementById("modalHistory").style.display = "flex";

  try {
    const res = await fetch("/api/scrape/history");
    const data = await res.json();
    if (!data.success || data.history.length === 0) {
      container.innerHTML = "<p style='color: #94a3b8; padding: 20px;'>No previous scrape history recorded yet.</p>";
      return;
    }

    container.innerHTML = `
      <table class="history-table">
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>Type</th>
            <th>Circulars</th>
            <th>Posts Found</th>
            <th>Matches</th>
            <th>New Alerts</th>
            <th>Duration</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${data.history
            .map(
              (h) => `
            <tr>
              <td>${escapeHtml(formatDate(h.timestamp))}</td>
              <td>${h.dryRun ? '<span style="color: #eab308;">Dry Run</span>' : '<span style="color: #34d399;">Live</span>'}</td>
              <td>${h.circularsScanned || 0}</td>
              <td>${h.totalPostsFound || 0}</td>
              <td><strong>${h.matchedPosts || 0}</strong></td>
              <td><span style="color: ${h.notificationsSent ? '#38bdf8' : '#94a3b8'}">${h.notificationsSent || 0} sent</span></td>
              <td>${h.durationSeconds || 0}s</td>
              <td><span style="color: ${h.status === 'completed' ? '#34d399' : '#f87171'}">${h.status}</span></td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    `;
  } catch (err) {
    container.innerHTML = `<p style="color: #f87171; padding: 20px;">Failed to load history: ${err.message}</p>`;
  }
}

// -------------------------------------------------------------
// Scraper Action Handlers
// -------------------------------------------------------------
async function runScanAction(commandType, { dryRun = false, label = "Scrape" } = {}) {
  const terminalSection = document.getElementById("terminalSection");
  if (terminalSection) terminalSection.style.display = "block";
  const isBB = commandType === "scan.bb";

  // 1. Local dashboard: same-origin API.
  if (isLoopbackPage()) {
    const res = await fetch(isBB ? "/api/bb/scrape" : "/api/scrape", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: isBB ? undefined : JSON.stringify({ dryRun, ignoreSeen: dryRun }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      showToast(data.error || data.message || `Could not start ${label}.`, "error");
    } else {
      loadOverview();
    }
    return;
  }

  // 2. Hosted page on a desktop that is running the helper: run here.
  const bridge = await probeLocalBridge(2500);
  updateBridgeStatus();
  if (bridge.available) {
    const res = await __nativeFetch(bridgeUrl(isBB ? "/api/bridge/bb/scrape" : "/api/bridge/scrape"), {
      method: "POST",
      headers: bridgeHeaders(isBB ? {} : { "Content-Type": "application/json" }),
      body: isBB ? undefined : JSON.stringify({ dryRun, ignoreSeen: dryRun }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      showToast(data.error || data.message || `Could not start ${label} on this PC.`, "error");
      return;
    }
    showToast(`${label} started on this PC.`, "success");
    startBridgeScrapePolling();
    return;
  }

  // 3. No helper (phones/tablets always land here): use a paired PC.
  const health = await agentQueueHealth(true);
  if (health.available && Number(health.agentsOnline) > 0) {
    await queueControlCommand(commandType, {
      payload: isBB ? {} : { notify: !dryRun },
      label,
      showTerminal: true,
    });
    return;
  }

  if (isMobilePlatform()) {
    showMobileDispatchModal(commandType, label);
  } else {
    showBridgeInstallModal(
      "No local helper on this PC and no paired PC is online. Start the helper below, or open Devices to pair a machine."
    );
  }
}

async function triggerScrape(dryRun = false) {
  try {
    const terminalSection = document.getElementById("terminalSection");
    if (terminalSection) terminalSection.style.display = "block";
    showToast(`Launching ${dryRun ? "Dry Run" : "Live"} scrape...`, "info");
    await runScanAction("scan.teletalk", { dryRun, label: dryRun ? "Dry run" : "Scrape" });
  } catch (err) {
    showToast("Failed to launch scraper: " + err.message, "error");
  }
}

let currentAutofillJob = { url: "", postTitle: "" };

// Removed: the old bookmarklet embedded the complete profile in the page
// and clipboard. Autofill now runs on the paired PC or the server-side route.

window.openAndAutofillInUserBrowser = async function (safeId, url, postTitle) {
  // The profile stays encrypted on the server. The paired PC (or the
  // control-plane queue) fills the form; nothing sensitive is copied to the
  // clipboard or the page.
  const queued = await queueControlCommand("apply.prepare", {
    payload: {
      jobId: String(safeId || url).slice(0, 200),
      url,
      postTitle: postTitle || "",
    },
    label: "Autofill",
    showTerminal: true,
  });
  if (!queued.ok) {
    showMobileDispatchModal("apply.prepare", "Autofill", {
      jobId: String(safeId || url).slice(0, 200),
      url,
      postTitle: postTitle || "",
    });
  }
};

let activeInlineAutofillPoller = null;
let agentQueueHealthCache = null;

async function agentQueueHealth(force = false) {
  if (!force && agentQueueHealthCache) return agentQueueHealthCache;
  try {
    const res = await fetch("/api/health", { headers: { Accept: "application/json" } });
    if (!res.ok) {
      agentQueueHealthCache = { available: false };
      return agentQueueHealthCache;
    }
    const data = await res.json().catch(() => ({}));
    agentQueueHealthCache = { available: Boolean(data && data.d1), ...data };
  } catch (_) {
    agentQueueHealthCache = { available: false };
  }
  return agentQueueHealthCache;
}

// Queue an apply.prepare command on the Cloudflare control plane and stream the
// agent logs back into the inline terminal. Returns false when the control plane
// is unavailable so the caller can use the legacy local/cloud flow.
async function runAgentAutofillQueue({
  safeId,
  url,
  postTitle,
  textEl,
  btn,
  fallbackEl,
  appendInlineTerm,
}) {
  const health = await agentQueueHealth();
  if (!health.available) return false;

  let command;
  try {
    const res = await fetch("/api/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        type: "apply.prepare",
        payload: {
          jobId: String(safeId || url).slice(0, 200),
          url,
          postTitle: postTitle || "",
        },
        idempotencyKey: `apply:${String(url).slice(0, 170)}:${Date.now()}`,
      }),
    });
    if (res.status === 503 || res.status === 404) return false;
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.command) {
      appendInlineTerm(
        `Agent queue rejected the job: ${data.error || `HTTP ${res.status}`}`,
        false,
        true
      );
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Retry autofill";
      }
      return true;
    }
    command = data.command;
  } catch (_) {
    return false;
  }

  appendInlineTerm(`Queued on the control plane (${String(command.id).slice(0, 16)}...).`);
  if (!Number(health.agentsOnline)) {
    appendInlineTerm(
      "No local agent is online yet. The command will run when one reconnects.",
      false,
      true
    );
  }

  let lastSeq = 0;
  let polls = 0;
  let finished = false;
  let poller = null;

  const setButton = (label, disabled) => {
    if (!btn) return;
    btn.disabled = disabled;
    btn.textContent = label;
  };

  const linkScreenshot = (shotId) => {
    if (!textEl || !shotId) return;
    const line = document.createElement("div");
    line.appendChild(document.createTextNode(`[${new Date().toLocaleTimeString()}] `));
    const link = document.createElement("a");
    link.href = `/api/screenshots/${encodeURIComponent(shotId)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Open review screenshot";
    link.style.color = "#38bdf8";
    link.style.textDecoration = "underline";
    line.appendChild(link);
    textEl.appendChild(line);
    textEl.scrollTop = textEl.scrollHeight;
  };

  const finish = (ok, message) => {
    if (finished) return;
    finished = true;
    if (poller) clearInterval(poller);
    if (activeInlineAutofillPoller === poller) activeInlineAutofillPoller = null;
    if (message) appendInlineTerm(message, ok, !ok);
    setButton(ok ? "Ready to review" : "Retry autofill", false);
  };

  const tick = async () => {
    if (finished) return;
    polls += 1;
    try {
      const res = await fetch(`/api/commands/${encodeURIComponent(command.id)}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        if (res.status === 404) finish(false, "Command disappeared from the control plane.");
        return;
      }
      const data = await res.json().catch(() => ({}));
      const cmd = data.command;
      for (const ev of Array.isArray(data.events) ? data.events : []) {
        if (Number(ev.seq) > lastSeq) {
          lastSeq = Number(ev.seq);
          appendInlineTerm(ev.message, false, ev.level === "error");
        }
      }
      if (!cmd) return;

      const shotId = cmd.result && cmd.result.screenshotId;
      if (cmd.status === "ready_for_review") {
        if (shotId) linkScreenshot(shotId);
        finish(
          true,
          "Form filled. Review the screenshot and click Submit yourself on the portal."
        );
        showToast("Agent finished. Review and submit manually.", "success");
      } else if (cmd.status === "needs_login") {
        if (shotId) linkScreenshot(shotId);
        finish(
          false,
          cmd.error || "Portal login required. Open Devices and queue a Portal login command."
        );
      } else if (["failed", "cancelled", "expired"].includes(cmd.status)) {
        if (shotId) linkScreenshot(shotId);
        finish(false, cmd.error || `Command ${cmd.status}.`);
        if (fallbackEl) {
          fallbackEl.style.display = "flex";
          fallbackEl.innerHTML =
            '<a href="/devices.html" class="btn btn-secondary" style="font-size:12px;padding:6px 12px;">Open Devices</a>';
        }
      } else if (cmd.status === "queued" && polls >= 40) {
        finish(
          false,
          "Still queued. Open Devices to check which agent is online; the command will run when one connects."
        );
      } else if (polls >= 240) {
        finish(false, "Timed out waiting for the agent. Open Devices to inspect the command.");
      }
    } catch (_) {
      // Transient network error. Keep polling; close() will stop eventually.
    }
  };

  poller = setInterval(tick, 1500);
  activeInlineAutofillPoller = poller;
  tick();
  return true;
}

window.runInlineAutofill = async function (safeId, url, postTitle) {
  const pill = document.getElementById(`term-pill-${safeId}`);
  const wrap = document.getElementById(`wrap-term-${safeId}`);
  const textEl = document.getElementById(`term-text-${safeId}`);
  const statusEl = document.getElementById(`term-status-${safeId}`);
  const fallbackEl = document.getElementById(`term-fallback-${safeId}`);
  const btn = document.getElementById(`btn-autofill-${safeId}`);

  if (pill) {
    pill.style.display = "inline-flex";
    pill.textContent = "⏳ Launching...";
    pill.style.color = "#38bdf8";
    pill.style.borderColor = "rgba(56, 189, 248, 0.4)";
    pill.style.background = "rgba(56, 189, 248, 0.1)";
  }
  if (wrap) {
    wrap.style.display = "block";
  }
  if (fallbackEl) {
    fallbackEl.style.display = "none";
    fallbackEl.innerHTML = "";
  }
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `⏳ Filling...`;
  }
  if (textEl) {
    textEl.innerHTML = "";
  }

  function appendInlineTerm(msg, isDone = false, isError = false) {
    const time = new Date().toLocaleTimeString();
    if (pill) {
      pill.textContent = msg.length > 32 ? msg.slice(0, 32) + "..." : msg;
      if (isError) {
        pill.style.color = "#f87171";
        pill.style.borderColor = "rgba(248, 113, 113, 0.4)";
        pill.style.background = "rgba(239, 68, 68, 0.1)";
      } else if (isDone) {
        pill.style.color = "#34d399";
        pill.style.borderColor = "rgba(52, 211, 153, 0.4)";
        pill.style.background = "rgba(16, 185, 129, 0.1)";
      }
    }
    if (textEl) {
      const line = document.createElement("div");
      line.textContent = `[${time}] ${msg}`;
      if (isError) line.style.color = "#f87171";
      else if (isDone) line.style.color = "#34d399";
      textEl.appendChild(line);
      textEl.scrollTop = textEl.scrollHeight;
    }
    if (statusEl) {
      statusEl.textContent = isError ? "FAILED" : isDone ? "COMPLETED" : "RUNNING";
      statusEl.style.color = isError ? "#f87171" : isDone ? "#34d399" : "#38bdf8";
    }
  }

  appendInlineTerm(`🚀 Starting autofill for "${postTitle || "Job"}"...`);
  appendInlineTerm(`🌐 Target Portal: ${url}`);

  let handledLocal = false;

  // Always try the home-server autofill agent first: it is reachable both
  // from localhost and through tunnels (Cloudflare, etc.). Only when this
  // endpoint is unavailable (e.g. a static Cloudflare Pages deployment) do
  // we fall back to the cloud edge isolate below.
  if (activeInlineAutofillPoller) {
    clearInterval(activeInlineAutofillPoller);
    activeInlineAutofillPoller = null;
  }

  // Hosted dashboard: prefer this PC's local helper when it is running.
  if (!isLoopbackPage()) {
    const bridge = await probeLocalBridge();
    updateBridgeStatus();
    if (bridge.available) {
      const handledByBridge = await runBridgeAutofill({
        url,
        postTitle,
        textEl,
        btn,
        appendInlineTerm,
      });
      if (handledByBridge) return;
    }
  }

  const handledByAgentQueue = await runAgentAutofillQueue({
    safeId,
    url,
    postTitle,
    textEl,
    btn,
    fallbackEl,
    appendInlineTerm,
  });
  if (handledByAgentQueue) return;

  try {
    const res = await fetch("/api/autofill/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, postTitle }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && !data.isCloud) {
        handledLocal = true;
        appendInlineTerm("🖥️ Server autofill agent launched — filling the form now...");
        showToast("Server autofill agent launched — live progress below.", "success");

        // Stream progress by polling (proxies/tunnels buffer SSE streams).
        let renderedCount = 0;
        let finished = false;
        const pollTick = async () => {
          if (finished) return;
          try {
            const logRes = await fetch(`/api/autofill/logs?t=${Date.now()}`);
            if (!logRes.ok) return;
            const logData = await logRes.json();
            const logs = Array.isArray(logData.logs) ? logData.logs : [];
            if (logs.length < renderedCount) renderedCount = 0;
            for (let i = renderedCount; i < logs.length; i++) {
              const entry = logs[i];
              if (!entry || !entry.line) continue;
              const isErr = entry.type === "error";
              appendInlineTerm(entry.line, Boolean(entry.done) && !isErr, isErr);
              if (entry.done && !finished) {
                finished = true;
                if (activeInlineAutofillPoller) {
                  clearInterval(activeInlineAutofillPoller);
                  activeInlineAutofillPoller = null;
                }
                if (isErr) {
                  if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = `🤖 Autofill`;
                  }
                } else {
                  if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = `✅ Filled`;
                  }
                  if (textEl) {
                    const shotLine = document.createElement("div");
                    shotLine.innerHTML = `[${new Date().toLocaleTimeString()}] 📸 <a href="/screenshots/autofill-preview.png" target="_blank" style="color: #38bdf8; text-decoration: underline;">View verification screenshot</a>`;
                    textEl.appendChild(shotLine);
                    textEl.scrollTop = textEl.scrollHeight;
                  }
                }
              }
            }
            renderedCount = logs.length;
          } catch (_) {}
        };
        activeInlineAutofillPoller = setInterval(pollTick, 1500);
        pollTick();
      }
    }
  } catch (_) {}

  // If local server launch wasn't available (e.g. running on Cloudflare), run Cloudflare Edge autofill
  if (!handledLocal) {
    appendInlineTerm("☁️ Connecting to Cloudflare Playwright edge isolate...");


    const progressSteps = [
      "🔍 Launching headless Chromium session in Cloudflare global network...",
      "📄 Navigating to Teletalk portal and parsing DOM layout...",
      "✍️ Matching post title radio button and advancing to form...",
      "📋 Populating applicant identity, present/permanent address...",
    ];
    let stepIdx = 0;
    const progressTimer = setInterval(() => {
      if (stepIdx < progressSteps.length) {
        appendInlineTerm(progressSteps[stepIdx]);
        stepIdx++;
      }
    }, 2800);

    try {
      const cfRes = await fetch("/api/autofill/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, postTitle }),
      });
      clearInterval(progressTimer);
      const cfData = await cfRes.json();

      if (cfData.logs && Array.isArray(cfData.logs)) {
        cfData.logs.forEach((l) => appendInlineTerm(l));
      }

      if (cfData.success) {
        appendInlineTerm(`✅ ${cfData.message}`, true);
        showToast("Form autofilled successfully!", "success");
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `✅ Filled`;
        }
      } else {
        const errMsg = cfData.error || cfData.message || "Failed";
        appendInlineTerm(`❌ ${errMsg}`, false, true);

        // Render instant 1-click fallback in mini terminal
        if (fallbackEl) {
          fallbackEl.style.display = "flex";
          fallbackEl.style.flexDirection = "column";
          fallbackEl.style.gap = "6px";
          fallbackEl.innerHTML = `
            <div style="color: #fbbf24; font-size: 10px;">⚡ Teletalk blocked the cloud connection. Retry on your paired PC:</div>
            <button class="btn btn-primary btn-sm" onclick="openAndAutofillInUserBrowser('${safeId}', '${escapeHtml(url)}', '${escapeHtml(postTitle)}')" style="width: 100%; justify-content: center; font-size: 11px; padding: 6px 12px; background: #2563eb;">
              🖥️ Run autofill on paired PC
            </button>
          `;
        }

        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `🤖 Autofill`;
        }
      }
    } catch (err) {
      clearInterval(progressTimer);
      appendInlineTerm(`❌ Network error: ${err.message}`, false, true);
      if (fallbackEl) {
        fallbackEl.style.display = "block";
        fallbackEl.innerHTML = `
          <button class="btn btn-primary btn-sm" onclick="openAndAutofillInUserBrowser('${safeId}', '${escapeHtml(url)}', '${escapeHtml(postTitle)}')" style="width: 100%; justify-content: center; font-size: 11px; padding: 6px 12px; background: #2563eb; margin-top: 4px;">
            🖥️ Run autofill on paired PC
          </button>
        `;
      }
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `🤖 Autofill`;
      }
    }
  }
};

window.launchAutofillForJob = async function (url, postTitle) {
  // Never open dark popup modal — delegate directly to inline card terminal
  const safeId = String(url || "").replace(/[^a-zA-Z0-9_-]/g, "_");
  const cardBtn = document.querySelector(`button[onclick*="${escapeHtml(url)}"]`);
  if (cardBtn) {
    cardBtn.click();
  } else {
    window.runInlineAutofill(safeId, url, postTitle);
  }
};

let autofillEventSource = null;

function appendAutofillLog(text, type = "info") {
  const consoleBox = document.getElementById("autofillLiveConsole");
  const logStream = document.getElementById("autofillLogStream");
  if (!consoleBox || !logStream) return;

  consoleBox.style.display = "block";
  const line = document.createElement("div");
  line.style.marginBottom = "3px";

  const timeStr = new Date().toLocaleTimeString();
  const timeSpan = `<span style="color: #64748b; margin-right: 6px;">[${timeStr}]</span>`;

  if (type === "success") {
    line.innerHTML = `${timeSpan}<span style="color: #34d399; font-weight: 600;">${escapeHtml(text)}</span>`;
  } else if (type === "error") {
    line.innerHTML = `${timeSpan}<span style="color: #f87171; font-weight: 600;">${escapeHtml(text)}</span>`;
  } else if (type === "warn") {
    line.innerHTML = `${timeSpan}<span style="color: #fbbf24;">${escapeHtml(text)}</span>`;
  } else {
    line.innerHTML = `${timeSpan}<span style="color: #cbd5e1;">${escapeHtml(text)}</span>`;
  }

  logStream.appendChild(line);
  logStream.scrollTop = logStream.scrollHeight;
}

function clearAutofillLogs() {
  const logStream = document.getElementById("autofillLogStream");
  if (logStream) logStream.innerHTML = "";
  const statusBadge = document.getElementById("autofillConsoleStatus");
  if (statusBadge) {
    statusBadge.textContent = "READY";
    statusBadge.style.color = "#94a3b8";
  }
}

// Autofill console polling — same reason as the scrape console. SSE can be
// buffered by the tunnel, so poll the log history instead.
let autofillPollTimer = null;
let autofillRenderedCount = 0;
let autofillFinished = false;

function stopAutofillPolling() {
  if (autofillPollTimer) {
    clearInterval(autofillPollTimer);
    autofillPollTimer = null;
  }
}

function startAutofillPolling() {
  stopAutofillPolling();
  autofillRenderedCount = 0;
  autofillFinished = false;

  const tick = async () => {
    try {
      const res = await fetch(`/api/autofill/logs?t=${Date.now()}`);
      if (!res.ok) return;
      const data = await res.json();
      const logs = Array.isArray(data.logs) ? data.logs : [];
      if (logs.length < autofillRenderedCount) autofillRenderedCount = 0;

      for (let i = autofillRenderedCount; i < logs.length; i++) {
        const entry = logs[i];
        if (entry && entry.line) appendAutofillLog(entry.line, entry.type || "info");
        if (entry && entry.done && !autofillFinished) {
          autofillFinished = true;
          const badge = document.getElementById("autofillConsoleStatus");
          if (badge) {
            badge.textContent = "COMPLETED";
            badge.style.color = "#34d399";
          }
          // Show the verification screenshot the agent saved after filling.
          const shot = document.getElementById("cfPlaywrightScreenshotImg");
          const shotBox = document.getElementById("cfPlaywrightScreenshotContainer");
          if (shot && shotBox) {
            shot.onerror = () => { shotBox.style.display = "none"; };
            shot.src = `/screenshots/autofill-preview.png?t=${Date.now()}`;
            shotBox.style.display = "block";
          }
          stopAutofillPolling();
        }
      }
      autofillRenderedCount = logs.length;
    } catch (_) {}
  };

  autofillPollTimer = setInterval(tick, 1500);
  tick();
}

async function executeDesktopAutofill() {
  const { url, postTitle } = currentAutofillJob;
  const btn = document.getElementById("btnLaunchPlaywrightBrowser");
  const statusBadge = document.getElementById("autofillConsoleStatus");
  btn.disabled = true;
  btn.textContent = "Launching agent...";

  clearAutofillLogs();
  if (statusBadge) {
    statusBadge.textContent = "STREAMING";
    statusBadge.style.color = "#38bdf8";
  }

  appendAutofillLog(`🚀 Launching Chromium window for "${postTitle || "Job"}"...`, "info");
  appendAutofillLog(`🌐 Target: ${url}`, "info");

  try {
    showToast(`Launching Chromium window for "${postTitle}"...`, "info");
    const res = await fetch("/api/autofill/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, postTitle }),
    });
    const data = await res.json();
    startAutofillPolling();
    if (data.success) {
      appendAutofillLog(`✅ ${data.message}`, "success");
      showToast("Playwright browser launched — live progress is streaming below.", "success");
    } else {
      appendAutofillLog(`❌ ${data.message || "Launch failed"}`, "error");
      showToast(data.error || data.message || "Could not launch the autofill browser.", "error");
    }
  } catch (err) {
    appendAutofillLog(`❌ Error: ${err.message}`, "error");
    showToast("Error launching autofill: " + err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "🤖 Run Server-Side Autofill Agent";
  }
}

async function executeCloudflarePlaywright() {
  const { url, postTitle } = currentAutofillJob;
  const btn = document.getElementById("btnRunCloudflarePlaywright");
  const statusEl = document.getElementById("cfPlaywrightStatus");
  const container = document.getElementById("cfPlaywrightScreenshotContainer");
  const img = document.getElementById("cfPlaywrightScreenshotImg");
  const statusBadge = document.getElementById("autofillConsoleStatus");

  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "⏳ Running in Cloud...";
  statusEl.style.display = "block";
  statusEl.style.color = "#38bdf8";
  statusEl.style.background = "rgba(56, 189, 248, 0.1)";
  statusEl.style.borderColor = "rgba(56, 189, 248, 0.2)";
  statusEl.textContent = "Launching Cloudflare Playwright in edge cloud... (takes ~15-25s)";
  container.style.display = "none";

  clearAutofillLogs();
  if (statusBadge) {
    statusBadge.textContent = "RUNNING";
    statusBadge.style.color = "#38bdf8";
  }

  appendAutofillLog(`☁️ Initializing Cloudflare Playwright edge isolate...`, "info");
  appendAutofillLog(`🌐 Connecting to: ${url}`, "info");
  appendAutofillLog(`🎯 Target Post: "${postTitle || "Job"}"`, "info");

  // Stream animated progress in live console while Edge Chromium executes
  const edgeSteps = [
    "🔍 Launching headless Chromium session in Cloudflare global network...",
    "📄 Navigating to Teletalk portal and parsing DOM layout...",
    "✍️ Matching post title radio button and advancing to form...",
    "📋 Populating applicant identity, present/permanent address...",
    "🎓 Filling SSC, HSC, and Graduation qualifications...",
    "🤖 Inspecting CAPTCHA with Cloudflare AI Vision cascade...",
    "📸 Rendering full-page verified submission screenshot...",
  ];
  let stepI = 0;
  const progressInterval = setInterval(() => {
    if (stepI < edgeSteps.length) {
      appendAutofillLog(edgeSteps[stepI], "info");
      stepI++;
    }
  }, 3200);

  try {
    const res = await fetch("/api/autofill/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, postTitle }),
    });
    clearInterval(progressInterval);
    const data = await res.json();

    if (data.logs && Array.isArray(data.logs)) {
      data.logs.forEach((l) => appendAutofillLog(l, "info"));
    }

    if (data.success) {
      statusEl.style.color = "#34d399";
      statusEl.style.background = "rgba(16, 185, 129, 0.1)";
      statusEl.style.borderColor = "rgba(16, 185, 129, 0.2)";
      statusEl.innerHTML = `✅ ${data.message} ${data.captchaSolved ? "• 🤖 AI CAPTCHA solved!" : ""}`;
      appendAutofillLog(`✅ ${data.message}`, "success");
      if (statusBadge) {
        statusBadge.textContent = "SUCCESS";
        statusBadge.style.color = "#34d399";
      }
      if (data.screenshot) {
        img.src = data.screenshot;
        container.style.display = "block";
      }
      showToast("Cloudflare Playwright filled the form successfully!", "success");
    } else if (data.browserNotConfigured) {
      statusEl.style.color = "#fbbf24";
      statusEl.style.background = "rgba(245, 158, 11, 0.1)";
      statusEl.style.borderColor = "rgba(245, 158, 11, 0.2)";
      statusEl.innerHTML = `⚠️ <strong>Browser Run not enabled yet:</strong> ${data.message}`;
      appendAutofillLog(`⚠️ ${data.message}`, "warn");
      if (statusBadge) {
        statusBadge.textContent = "WAITING";
        statusBadge.style.color = "#fbbf24";
      }
    } else {
      statusEl.style.color = "#f87171";
      statusEl.style.background = "rgba(239, 68, 68, 0.1)";
      statusEl.style.borderColor = "rgba(239, 68, 68, 0.2)";
      statusEl.textContent = "Error: " + (data.error || data.message || "Failed to run Cloudflare Playwright");
      appendAutofillLog(`❌ Error: ${data.error || data.message}`, "error");
      if (statusBadge) {
        statusBadge.textContent = "FAILED";
        statusBadge.style.color = "#f87171";
      }
    }
  } catch (err) {
    clearInterval(progressInterval);
    statusEl.style.color = "#f87171";
    statusEl.textContent = "Network error: " + err.message;
    appendAutofillLog(`❌ Network error: ${err.message}`, "error");
    if (statusBadge) {
      statusBadge.textContent = "FAILED";
      statusBadge.style.color = "#f87171";
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "☁️ Run Cloudflare Playwright Fill";
  }
}

// -------------------------------------------------------------
// UI Event Handlers
// -------------------------------------------------------------
function setupEventListeners() {
  // Confirmation popup
  const confirmModal = document.getElementById("modalConfirm");
  if (confirmModal) {
    document.getElementById("btnConfirmOk")?.addEventListener("click", () => closeConfirmDialog(true));
    document.getElementById("btnConfirmCancel")?.addEventListener("click", () => closeConfirmDialog(false));
    document.getElementById("btnConfirmClose")?.addEventListener("click", () => closeConfirmDialog(false));
    confirmModal.addEventListener("click", (e) => {
      if (e.target === confirmModal) closeConfirmDialog(false);
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && confirmModal && confirmModal.style.display !== "none") {
      closeConfirmDialog(false);
    }
  });

  // Mobile Quick Drawer & Mobile Menu Trigger
  const btnToggleMobileMenu = document.getElementById("btnToggleMobileMenu");
  const drawerBackdrop = document.getElementById("mobileDrawerBackdrop");
  const btnCloseDrawer = document.getElementById("btnCloseMobileDrawer");

  const openDrawer = () => {
    if (drawerBackdrop) {
      const mDrawerKeywords = document.getElementById("mDrawerKeywordsCount");
      if (mDrawerKeywords && targetKeywords) mDrawerKeywords.textContent = targetKeywords.length;
      drawerBackdrop.style.display = "flex";
    }
  };

  const closeDrawer = () => {
    if (drawerBackdrop) drawerBackdrop.style.display = "none";
  };

  if (btnToggleMobileMenu) btnToggleMobileMenu.addEventListener("click", openDrawer);
  if (btnCloseDrawer) btnCloseDrawer.addEventListener("click", closeDrawer);
  if (drawerBackdrop) {
    drawerBackdrop.addEventListener("click", (e) => {
      if (e.target === drawerBackdrop) closeDrawer();
    });
  }

  // Mobile Drawer Tiles
  const bindTile = (id, action) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("click", () => {
        closeDrawer();
        action();
      });
    }
  };

  bindTile("mDrawerBtnNotices", openNoticeBoardModal);
  bindTile("mDrawerBtnKeywords", () => {
    document.getElementById("modalKeywords").style.display = "flex";
  });
  bindTile("mDrawerBtnAi", () => {
    loadAiSettings();
    document.getElementById("modalAiSettings").style.display = "flex";
  });
  bindTile("mDrawerBtnSettings", () => {
    document.getElementById("modalSettings").style.display = "flex";
  });
  bindTile("mDrawerBtnHistory", openHistoryModal);
  bindTile("mDrawerBtnSyncBB", () => {
    const syncBtn = document.getElementById("btnSyncBB");
    if (syncBtn) syncBtn.click();
  });
  bindTile("mDrawerBtnDryRun", () => {
    triggerScrape(true);
  });

  // Mobile Bottom Navigation Bar Items
  const mNavJobs = document.getElementById("mNavJobs");
  if (mNavJobs) {
    mNavJobs.addEventListener("click", () => {
      document.querySelectorAll(".m-nav-item").forEach(item => item.classList.remove("active"));
      mNavJobs.classList.add("active");
      const section = document.querySelector(".jobs-section");
      if (section) section.scrollIntoView({ behavior: "smooth" });
    });
  }

  const mNavNotices = document.getElementById("mNavNotices");
  if (mNavNotices) {
    mNavNotices.addEventListener("click", () => {
      openNoticeBoardModal();
    });
  }

  const mNavScrape = document.getElementById("mNavScrape");
  if (mNavScrape) {
    mNavScrape.addEventListener("click", () => {
      triggerScrape(false);
    });
  }

  const mNavMenu = document.getElementById("mNavMenu");
  if (mNavMenu) {
    mNavMenu.addEventListener("click", () => {
      openDrawer();
    });
  }

  // Scraper buttons
  document.getElementById("btnScrapeNow").addEventListener("click", () => triggerScrape(false));
  document.getElementById("btnDryRun").addEventListener("click", () => triggerScrape(true));

  // Notice Board top button & stat card
  const btnOpenNotice = document.getElementById("btnOpenNoticeBoard");
  if (btnOpenNotice) btnOpenNotice.addEventListener("click", openNoticeBoardModal);
  const cardNoticeStat = document.getElementById("cardNoticeBoardStat");
  if (cardNoticeStat) cardNoticeStat.addEventListener("click", openNoticeBoardModal);

  // Notice Board modal controls
  const btnCloseNotice = document.getElementById("btnCloseNoticeBoard");
  if (btnCloseNotice) btnCloseNotice.addEventListener("click", () => {
    document.getElementById("modalNoticeBoard").style.display = "none";
  });
  const btnDismissNotice = document.getElementById("btnDismissNoticeBoard");
  if (btnDismissNotice) btnDismissNotice.addEventListener("click", () => {
    document.getElementById("modalNoticeBoard").style.display = "none";
  });

  const btnNoticeFilterAll = document.getElementById("btnNoticeFilterAll");
  const btnNoticeFilterApplied = document.getElementById("btnNoticeFilterApplied");
  const btnNoticeFilterMatched = document.getElementById("btnNoticeFilterMatched");
  const btnNoticeTabManage = document.getElementById("btnNoticeTabManageApplied");

  if (btnNoticeFilterAll) btnNoticeFilterAll.addEventListener("click", () => setNoticeTab("all"));
  if (btnNoticeFilterApplied) btnNoticeFilterApplied.addEventListener("click", () => setNoticeTab("applied"));
  if (btnNoticeFilterMatched) btnNoticeFilterMatched.addEventListener("click", () => setNoticeTab("matched"));
  if (btnNoticeTabManage) btnNoticeTabManage.addEventListener("click", () => setNoticeTab("manage-applied"));

  // Form: Add Tracked Applied Bank Job
  const formAddApplied = document.getElementById("formAddAppliedJob");
  if (formAddApplied) {
    formAddApplied.addEventListener("submit", async (e) => {
      e.preventDefault();
      const jobId = document.getElementById("appliedInputJobId").value.trim();
      const title = document.getElementById("appliedInputTitle").value.trim();
      const org = document.getElementById("appliedInputOrg").value.trim();
      const rollNo = document.getElementById("appliedInputRoll").value.trim();
      const trackingNo = document.getElementById("appliedInputTracking").value.trim();
      const paid = Boolean(document.getElementById("appliedInputPaid")?.checked);

      if (!jobId) {
        showToast("⚠️ Job ID is required.", "error");
        return;
      }

      const confirmed = await showConfirmDialog({
        title: "Save Applied Bank Job?",
        message: `Track Job ID ${jobId}${paid ? " with the application fee marked as paid" : ""} and watch for exam/result notices?`,
        confirmLabel: "➕ Save & Track",
      });
      if (!confirmed) return;

      const btn = document.getElementById("btnAddAppliedJobSubmit");
      btn.disabled = true;
      btn.textContent = "Saving & Checking...";

      try {
        const res = await fetch("/api/applied-jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jobId,
            title,
            organization: org,
            rollNo,
            trackingNo,
            paid,
            source: "bb",
            sendEmailImmediately: true,
          }),
        });

        const data = await res.json();
        if (data.success) {
          formAddApplied.reset();
          const matchMsg = data.matchedNoticesCount > 0 
            ? ` Found ${data.matchedNoticesCount} official notice(s)!${data.emailSent ? " ✉️ Alert sent to your email!" : ""}`
            : " No notices yet — we will monitor and email you as soon as one appears!";
          const paidMsg = paid ? " Marked as fee paid." : "";
          showToast(`⭐ Tracked Job ID ${jobId}.${paidMsg}${matchMsg}`, "success");
          await openNoticeBoardModal();
          await refreshAppliedState();
          if (data.matchedNoticesCount > 0) {
            setNoticeTab("applied");
          }
        } else {
          showToast(`❌ ${data.error}`, "error");
        }
      } catch (err) {
        showToast(`❌ Error saving applied job: ${err.message}`, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "➕ Save & Start Tracking";
      }
    });
  }

  const inputSearchNotices = document.getElementById("inputSearchNotices");
  if (inputSearchNotices) {
    inputSearchNotices.addEventListener("input", renderModalNotices);
  }

  const btnRefreshNotices = document.getElementById("btnRefreshNotices");
  if (btnRefreshNotices) {
    btnRefreshNotices.addEventListener("click", async () => {
      btnRefreshNotices.disabled = true;
      btnRefreshNotices.innerHTML = `<span class="spinner" style="width:12px;height:12px;display:inline-block;margin-right:4px;"></span> Syncing...`;
      showToast("Syncing notices from Bangladesh Bank...", "info");
      try {
        await runScanAction("scan.bb", { label: "BB notices" });
        setTimeout(async () => {
          await openNoticeBoardModal();
          await loadOverview();
          showToast("Notices updated!", "success");
          btnRefreshNotices.disabled = false;
          btnRefreshNotices.innerHTML = `🔄 Sync BB Notices Now`;
        }, 3000);
      } catch (err) {
        showToast("Error syncing notices: " + err.message, "error");
        btnRefreshNotices.disabled = false;
        btnRefreshNotices.innerHTML = `🔄 Sync BB Notices Now`;
      }
    });
  }

  // Bangladesh Bank sync button
  const btnSyncBB = document.getElementById("btnSyncBB");
  if (btnSyncBB) {
    btnSyncBB.addEventListener("click", async () => {
      btnSyncBB.disabled = true;
      btnSyncBB.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;margin-right:5px;"></span> Scanning BB...`;
      document.getElementById("terminalSection").style.display = "block";
      showToast("🏦 Syncing Bangladesh Bank jobs...", "info");
      try {
        await runScanAction("scan.bb", { label: "BB scan" });
      } catch (err) {
        showToast("Failed to start BB sync: " + err.message, "error");
      } finally {
        setTimeout(() => {
          btnSyncBB.disabled = false;
          btnSyncBB.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21h18M3 7v14M21 7v14M6 21V11M10 21V11M14 21V11M18 21V11M12 3l9 4H3l9-4z"></path></svg><span>🏦 Sync BB Now</span>`;
          loadOverview();
          loadJobs();
        }, 3000);
      }
    });
  }

  // Change recipient link
  document.getElementById("btnChangeRecipient").addEventListener("click", () => {
    document.getElementById("modalSettings").style.display = "flex";
  });

  // Autofill Modal Handlers
  document.getElementById("btnCloseAutofill").addEventListener("click", () => {
    document.getElementById("modalAutofill").style.display = "none";
  });
  document.getElementById("btnDismissAutofill").addEventListener("click", () => {
    document.getElementById("modalAutofill").style.display = "none";
  });
  document.getElementById("btnLaunchPlaywrightBrowser").addEventListener("click", executeDesktopAutofill);
  document.getElementById("btnRunCloudflarePlaywright")?.addEventListener("click", executeCloudflarePlaywright);
  document.getElementById("btnClearAutofillLogs")?.addEventListener("click", clearAutofillLogs);
  document.getElementById("btnOpenApplyInTab").addEventListener("click", () => {
    if (currentAutofillJob.url) window.open(currentAutofillJob.url, "_blank");
  });
  document.getElementById("btnCopyCliCommand").addEventListener("click", () => {
    const cmd = document.getElementById("inputAutofillCliCommand").value;
    navigator.clipboard.writeText(cmd);
    showToast("CLI command copied to clipboard!", "success");
  });
  const btnCopyBookmarkletScript = document.getElementById("btnCopyBookmarkletScript");
  if (btnCopyBookmarkletScript) {
    btnCopyBookmarkletScript.addEventListener("click", () => {
      showToast("Bookmarklet autofill was removed for security. Use the paired PC instead.", "info");
    });
  }

  // Send alert modal
  document.getElementById("btnCloseSendAlert").addEventListener("click", () => {
    document.getElementById("modalSendAlert").style.display = "none";
  });
  document.getElementById("btnCancelSendAlert").addEventListener("click", () => {
    document.getElementById("modalSendAlert").style.display = "none";
  });
  document.getElementById("btnConfirmSendAlert").addEventListener("click", handleConfirmSendAlert);

  // Terminal toggle
  document.getElementById("btnToggleTerminal").addEventListener("click", () => {
    const term = document.getElementById("terminalSection");
    term.style.display = term.style.display === "none" ? "block" : "none";
  });
  document.getElementById("btnCloseTerminal").addEventListener("click", () => {
    document.getElementById("terminalSection").style.display = "none";
  });
  document.getElementById("btnClearTerminal").addEventListener("click", () => {
    document.getElementById("terminalLogs").innerHTML = "";
  });

  // Filter Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      e.currentTarget.classList.add("active");
      currentFilter = e.currentTarget.getAttribute("data-filter");
      loadJobs();
    });
  });

  // Hide expired toggle
  const hideExpiredCheckbox = document.getElementById("chkHideExpired");
  if (hideExpiredCheckbox) {
    hideExpiredCheckbox.checked = hideExpired;
    hideExpiredCheckbox.addEventListener("change", () => {
      applyHideExpiredPreference(hideExpiredCheckbox.checked);
    });
  }

  // Search Box
  const searchInput = document.getElementById("inputSearchJobs");
  const clearBtn = document.getElementById("btnClearSearch");
  searchInput.addEventListener("input", (e) => {
    clearBtn.style.display = e.target.value ? "block" : "none";
    if (currentFilter === "applied") renderAppliedJobs();
    else renderJobs(allJobs);
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    clearBtn.style.display = "none";
    if (currentFilter === "applied") renderAppliedJobs();
    else renderJobs(allJobs);
  });

  // Keywords Modal
  document.getElementById("btnOpenKeywords").addEventListener("click", () => {
    document.getElementById("modalKeywords").style.display = "flex";
  });
  document.getElementById("btnCloseKeywords").addEventListener("click", () => {
    document.getElementById("modalKeywords").style.display = "none";
  });
  document.getElementById("btnAddKeyword").addEventListener("click", () => {
    const input = document.getElementById("inputNewKeyword");
    const val = input.value.trim();
    if (val && !targetKeywords.includes(val)) {
      targetKeywords.push(val);
      renderKeywordTags();
      input.value = "";
    }
  });
  document.getElementById("btnSaveKeywords").addEventListener("click", saveKeywordsList);
  document.getElementById("btnResetKeywords").addEventListener("click", () => {
    targetKeywords = [
      "programmer",
      "প্রোগ্রামার",
      "assistant programmer",
      "সহকারী প্রোগ্রামার",
      "software engineer",
      "সফটওয়্যার প্রকৌশলী",
      "software developer",
      "web developer",
      "system analyst",
      "সিস্টেম এনালিস্ট",
      "database administrator",
      "programming officer",
      "it officer"
    ];
    renderKeywordTags();
  });

  // Settings Modal
  document.getElementById("btnOpenSettings").addEventListener("click", () => {
    document.getElementById("modalSettings").style.display = "flex";
  });
  document.getElementById("btnCloseSettings").addEventListener("click", () => {
    document.getElementById("modalSettings").style.display = "none";
  });
  document.getElementById("btnCancelSettings").addEventListener("click", () => {
    document.getElementById("modalSettings").style.display = "none";
  });
  document.getElementById("btnSaveSettings").addEventListener("click", saveSettingsData);
  document.getElementById("btnTestSmtp").addEventListener("click", testSmtpAction);

  // History Modal
  document.getElementById("btnOpenHistory").addEventListener("click", openHistoryModal);
  document.getElementById("btnCloseHistory").addEventListener("click", () => {
    document.getElementById("modalHistory").style.display = "none";
  });
  document.getElementById("btnDismissHistory").addEventListener("click", () => {
    document.getElementById("modalHistory").style.display = "none";
  });

  // AI Settings Modal
  document.getElementById("btnOpenAiSettings").addEventListener("click", () => {
    loadAiSettings();
    document.getElementById("modalAiSettings").style.display = "flex";
  });
  document.getElementById("btnCloseAiSettings").addEventListener("click", () => {
    document.getElementById("modalAiSettings").style.display = "none";
  });
  document.getElementById("btnCancelAiSettings").addEventListener("click", () => {
    document.getElementById("modalAiSettings").style.display = "none";
  });
  document.getElementById("btnSaveAiSettings").addEventListener("click", saveAiSettingsData);
  document.getElementById("btnTestAllAi").addEventListener("click", testAllAiAction);

  // Key Visibility Toggle buttons
  document.querySelectorAll(".btn-icon-toggle").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const targetId = e.currentTarget.getAttribute("data-target");
      const input = document.getElementById(targetId);
      if (input) {
        if (input.type === "password") {
          input.type = "text";
          e.currentTarget.textContent = "🙈";
        } else {
          input.type = "password";
          e.currentTarget.textContent = "👁️";
        }
      }
    });
  });

  // Individual AI Provider Test buttons
  document.querySelectorAll(".btn-test-ai").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const provider = e.currentTarget.getAttribute("data-provider");
      await testSingleAiProvider(provider, e.currentTarget);
    });
  });
}

// -------------------------------------------------------------
// AI Provider Settings & Health Check Logic
// -------------------------------------------------------------
async function loadAiSettings() {
  try {
    const data = await safeJsonFetch("/api/ai/settings");
    if (!data || !data.success || !data.config) return;

    const cfg = data.config;

    // Gemini
    if (cfg.gemini) {
      document.getElementById("inputGeminiKey").value = cfg.gemini.key || "";
      document.getElementById("inputGeminiModel").value = cfg.gemini.model || "gemini-3.6-flash";
      updateAiPill("statusPillGemini", cfg.gemini.configured);
    }

    // Groq
    if (cfg.groq) {
      document.getElementById("inputGroqKey").value = cfg.groq.key || "";
      if (document.getElementById("inputGroqModel")) {
        document.getElementById("inputGroqModel").value = cfg.groq.model || "llama-3.3-70b-versatile";
      }
      updateAiPill("statusPillGroq", cfg.groq.configured);
    }

    // Cloudflare
    if (cfg.cloudflare) {
      document.getElementById("inputCfAccountId").value = cfg.cloudflare.accountId || "";
      document.getElementById("inputCfApiToken").value = cfg.cloudflare.apiToken || "";
      updateAiPill("statusPillCloudflare", cfg.cloudflare.configured);
    }

    // OpenRouter
    if (cfg.openrouter) {
      document.getElementById("inputOpenrouterKey").value = cfg.openrouter.key || "";
      updateAiPill("statusPillOpenRouter", cfg.openrouter.configured);
    }

    // Update Nav Active Count
    let activeCount = 0;
    if (cfg.gemini && cfg.gemini.configured) activeCount++;
    if (cfg.groq && cfg.groq.configured) activeCount++;
    if (cfg.cloudflare && cfg.cloudflare.configured) activeCount++;
    if (cfg.openrouter && cfg.openrouter.configured) activeCount++;

    const navBadge = document.getElementById("navAiActiveCount");
    if (activeCount > 0) {
      navBadge.textContent = `${activeCount} Active`;
      navBadge.style.background = "rgba(16, 185, 129, 0.15)";
      navBadge.style.color = "#10b981";
      navBadge.style.borderColor = "rgba(16, 185, 129, 0.3)";
    } else {
      navBadge.textContent = "0 Active";
      navBadge.style.background = "rgba(244, 63, 94, 0.15)";
      navBadge.style.color = "#f43f5e";
      navBadge.style.borderColor = "rgba(244, 63, 94, 0.3)";
    }
  } catch (err) {
    console.error("Failed to load AI settings:", err);
  }
}

function updateAiPill(elementId, isConfigured) {
  const pill = document.getElementById(elementId);
  if (!pill) return;
  if (isConfigured) {
    pill.className = "ai-status-pill active";
    pill.innerHTML = `<span class="status-dot green"></span><span class="status-text">Active</span>`;
  } else {
    pill.className = "ai-status-pill inactive";
    pill.innerHTML = `<span class="status-dot red"></span><span class="status-text">No Key</span>`;
  }
}

async function testSingleAiProvider(provider, btnElement) {
  const feedbackEl = document.getElementById(`testResult${capitalize(provider)}`);
  const originalText = btnElement.innerHTML;
  btnElement.disabled = true;
  btnElement.innerHTML = `<span class="spinner" style="width:12px;height:12px;display:inline-block;margin-right:4px;"></span> Testing...`;
  if (feedbackEl) {
    feedbackEl.className = "ai-test-feedback";
    feedbackEl.textContent = "Connecting...";
  }

  // Gather current form values as overrides so user can test before saving!
  const overrides = {};
  if (provider === "gemini") {
    overrides.key = document.getElementById("inputGeminiKey").value.trim();
    overrides.model = document.getElementById("inputGeminiModel").value.trim();
  } else if (provider === "groq") {
    overrides.key = document.getElementById("inputGroqKey").value.trim();
    if (document.getElementById("inputGroqModel")) {
      overrides.model = document.getElementById("inputGroqModel").value.trim();
    }
  } else if (provider === "cloudflare") {
    overrides.accountId = document.getElementById("inputCfAccountId").value.trim();
    overrides.apiToken = document.getElementById("inputCfApiToken").value.trim();
  } else if (provider === "openrouter") {
    overrides.key = document.getElementById("inputOpenrouterKey").value.trim();
  }

  try {
    const res = await fetch("/api/ai/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, overrides })
    });
    const result = await res.json();

    if (result.success) {
      if (feedbackEl) {
        feedbackEl.className = "ai-test-feedback success";
        feedbackEl.textContent = `✅ Connected (${result.latencyMs}ms)`;
      }
      showToast(`✅ ${capitalize(provider)} connection verified (${result.latencyMs}ms)`, "success");
    } else {
      if (feedbackEl) {
        feedbackEl.className = "ai-test-feedback error";
        feedbackEl.textContent = `❌ ${result.error.slice(0, 45)}`;
      }
      showToast(`❌ ${capitalize(provider)} error: ${result.error}`, "error");
    }
  } catch (err) {
    if (feedbackEl) {
      feedbackEl.className = "ai-test-feedback error";
      feedbackEl.textContent = `❌ ${err.message}`;
    }
    showToast(`Error testing ${provider}: ${err.message}`, "error");
  } finally {
    btnElement.disabled = false;
    btnElement.innerHTML = originalText;
  }
}

async function testAllAiAction() {
  const btn = document.getElementById("btnTestAllAi");
  const originalText = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;margin-right:6px;"></span> Testing All 4 Providers...`;

  const providers = ["gemini", "groq", "cloudflare", "openrouter"];
  for (const p of providers) {
    const testBtn = document.querySelector(`.btn-test-ai[data-provider="${p}"]`);
    if (testBtn) await testSingleAiProvider(p, testBtn);
  }

  btn.disabled = false;
  btn.innerHTML = originalText;
  showToast("Health check completed for all configured AI providers.", "info");
}

async function saveAiSettingsData() {
  const btn = document.getElementById("btnSaveAiSettings");
  btn.disabled = true;
  btn.textContent = "Saving...";

  const payload = {
    geminiKey: document.getElementById("inputGeminiKey").value.trim(),
    geminiModel: document.getElementById("inputGeminiModel").value.trim(),
    groqKey: document.getElementById("inputGroqKey").value.trim(),
    groqModel: document.getElementById("inputGroqModel") ? document.getElementById("inputGroqModel").value.trim() : "",
    cfAccountId: document.getElementById("inputCfAccountId").value.trim(),
    cfApiToken: document.getElementById("inputCfApiToken").value.trim(),
    openrouterKey: document.getElementById("inputOpenrouterKey").value.trim()
  };

  try {
    const res = await fetch("/api/ai/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (data.success) {
      showToast("✨ AI Provider API keys saved & updated instantly!", "success");
      await loadAiSettings();
      document.getElementById("modalAiSettings").style.display = "none";
    } else {
      showToast(data.message || "Failed to save AI configuration", "error");
    }
  } catch (err) {
    showToast("Error saving AI settings: " + err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save AI Configuration";
  }
}

function capitalize(s) {
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}


// -------------------------------------------------------------
// Utilities
// -------------------------------------------------------------
function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4000);
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Keep this formatter in sync with scripts/notify.mjs. It turns
// "Application Deadline: 2026-11-17 5:00 PM" into
// "17 November 2026, 5:00 PM" and also handles BB's "25/10/2026" and ISO
// timestamps. ISO timestamps are shown in Bangladesh time (UTC+6).
const DATE_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function formatDateClock(hourText, minuteText, ampmText) {
  let hour = Number(hourText);
  const minutes = String(minuteText ?? "00").padStart(2, "0");
  let suffix;

  if (ampmText) {
    suffix = String(ampmText).toUpperCase();
    if (hour === 0) hour = 12;
    else if (hour > 12) hour -= 12;
  } else {
    suffix = hour >= 12 ? "PM" : "AM";
    hour = hour % 12 || 12;
  }

  return `${hour}:${minutes} ${suffix}`;
}

function parseDateParts(value) {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    value = value.toISOString();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    value = new Date(value).toISOString();
  }

  let text = String(value).replace(/\s+/g, " ").trim();
  text = text.replace(/^Application Deadline:\s*/i, "").trim();
  if (!text) return null;

  if (/^(check|n\/a|unknown|not available|recent|recorded|never)\b/i.test(text)) {
    return { text };
  }

  if (
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      text
    )
  ) {
    const parsed = new Date(text.replace(" ", "T"));
    if (!Number.isNaN(parsed.getTime())) {
      const dhaka = new Date(parsed.getTime() + 6 * 60 * 60 * 1000);
      return {
        year: dhaka.getUTCFullYear(),
        month: dhaka.getUTCMonth(),
        day: dhaka.getUTCDate(),
        hour: dhaka.getUTCHours(),
        minute: dhaka.getUTCMinutes(),
      };
    }
  }

  let match = text.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?)?$/i
  );
  if (match) {
    const day = Number(match[3]);
    const month = Number(match[2]) - 1;
    if (DATE_MONTH_NAMES[month] && day >= 1 && day <= 31) {
      const parts = { year: Number(match[1]), month, day };
      if (match[4] !== undefined) {
        parts.hour = Number(match[4]);
        parts.minute = Number(match[5]);
        parts.ampm = match[6] || null;
      }
      return parts;
    }
  }

  match = text.match(
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?)?$/i
  );
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]) - 1;
    if (DATE_MONTH_NAMES[month] && day >= 1 && day <= 31) {
      const parts = { year: Number(match[3]), month, day };
      if (match[4] !== undefined) {
        parts.hour = Number(match[4]);
        parts.minute = Number(match[5]);
        parts.ampm = match[6] || null;
      }
      return parts;
    }
  }

  match = text.match(
    /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?)?$/i
  );
  if (match) {
    const day = Number(match[1]);
    const monthName = match[2].toLowerCase();
    const month = DATE_MONTH_NAMES.findIndex(
      (name) =>
        name.toLowerCase() === monthName || name.slice(0, 3).toLowerCase() === monthName
    );
    if (month >= 0 && day >= 1 && day <= 31) {
      const parts = { year: Number(match[3]), month, day };
      if (match[4] !== undefined) {
        parts.hour = Number(match[4]);
        parts.minute = Number(match[5]);
        parts.ampm = match[6] || null;
      }
      return parts;
    }
  }

  return { text };
}

function formatDate(value, options = {}) {
  if (value === null || value === undefined || value === "") return "Check circular";

  const parsed = parseDateParts(value);
  if (!parsed) return "Check circular";
  if (parsed.text !== undefined) return parsed.text;

  const date = `${parsed.day} ${DATE_MONTH_NAMES[parsed.month]} ${parsed.year}`;
  if (options.dateOnly || parsed.hour === undefined) return date;
  return `${date}, ${formatDateClock(parsed.hour, parsed.minute, parsed.ampm)}`;
}

function formatTime(value) {
  const parsed = parseDateParts(value);
  if (!parsed || parsed.text !== undefined || parsed.hour === undefined) return "";
  return formatDateClock(parsed.hour, parsed.minute, parsed.ampm);
}

// Backwards-compatible alias for code that still calls the old name.
function formatDeadline(value) {
  return formatDate(value);
}

// Returns true when the application deadline has clearly passed (with a
// 24h slack so timezone differences can never disable a job too early).
// Teletalk keeps closed circulars online and only shows the advertisement
// PDF afterwards, so autofill on an expired job can never find a form.
function isJobDeadlinePassed(deadline) {
  if (!deadline) return false;
  const m = String(deadline).match(
    /(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})\s*(AM|PM)?)?/i
  );
  if (!m) return false;
  let hour = m[4] !== undefined ? Number(m[4]) : 23;
  const mins = m[5] !== undefined ? Number(m[5]) : 59;
  if (m[6] && /pm/i.test(m[6]) && hour < 12) hour += 12;
  if (m[6] && /am/i.test(m[6]) && hour === 12) hour = 0;
  const t = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    hour,
    mins,
    59
  ).getTime();
  return Date.now() > t + 24 * 3600 * 1000;
}

function formatRelativeTime(isoString) {
  if (!isoString) return "Never";
  const diffSec = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
  if (diffSec < 60) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}
