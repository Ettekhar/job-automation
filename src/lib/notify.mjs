/** Optional notification channels used by ingest. */

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export async function sendTelegram(env, text) {
  const token = env?.TELEGRAM_BOT_TOKEN;
  const chatId = env?.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent: false, reason: "telegram_not_configured" };

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      return { sent: false, reason: `telegram_http_${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

export async function sendResend(env, { to, subject, text }) {
  if (!env?.RESEND_API_KEY || !to) return { sent: false, reason: "resend_not_configured" };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.RESEND_FROM || "Job Radar <onboarding@resend.dev>",
        to: [to],
        subject,
        text,
      }),
    });
    return res.ok ? { sent: true } : { sent: false, reason: `resend_http_${res.status}` };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

export function formatMatchAlert(user, jobs) {
  const lines = jobs.slice(0, 10).map((job) => {
    const org = job.organization || job.category || "";
    const deadline = job.deadline ? ` — ${escapeHtml(job.deadline)}` : "";
    const link = job.apply_url || job.detail_url;
    const title = link
      ? `<a href="${escapeHtml(link)}">${escapeHtml(job.title)}</a>`
      : escapeHtml(job.title);
    return `• ${title}${org ? `\n  ${escapeHtml(org)}` : ""}${deadline}`;
  });
  return `🔔 <b>${jobs.length} new matching job${jobs.length === 1 ? "" : "s"}</b>\n\n${lines.join("\n\n")}`;
}
