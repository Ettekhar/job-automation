/**
 * Assisted autofill: open the application form, fill the profile, tick the
 * declaration, capture a review screenshot, and STOP before submit.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { runAutofillPipeline } from "../../scripts/lib/autofillCore.mjs";
import { agentHome } from "../config.mjs";

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (_) {
    return null;
  }
}

export async function loadProfile({ api, repoRoot, onEvent = () => {} }) {
  try {
    const sync = await api.sync();
    if (sync?.profile) {
      onEvent("info", "Using encrypted profile from the control plane.");
      return sync.profile;
    }
  } catch (err) {
    onEvent("warn", `Could not sync profile from the control plane: ${err.message}`);
  }

  const localPath = path.join(repoRoot, "config", "profile.json");
  const local = await readJson(localPath);
  if (local) {
    onEvent("info", `Using local profile: ${localPath}`);
    return local;
  }

  throw new Error(
    "No profile found. Save your profile from the dashboard, or copy config/profile.example.json to config/profile.json."
  );
}

function portalFor(url) {
  return String(url || "").includes("bb.org.bd") ? "bb" : "teletalk";
}

export async function runAutofillPrepare({
  command,
  config,
  repoRoot,
  api,
  headless = true,
  onEvent = () => {},
}) {
  const { url, postTitle } = command.payload || {};
  if (!url) throw new Error("Command is missing the application URL");

  const profile = await loadProfile({ api, repoRoot, onEvent });
  if (!profile.name_en && !profile.name) {
    throw new Error("Profile has no name_en/name field; refusing to fill an empty profile.");
  }

  const { chromium } = await import("playwright");
  const portal = portalFor(url);
  const userDataDir = path.join(agentHome(), "state", `browser-${portal}`);
  await fs.mkdir(userDataDir, { recursive: true });

  onEvent("info", `Launching Chromium (headless: ${headless}) for ${portal}.`);
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    viewport: { width: 1366, height: 900 },
    locale: "en-BD",
    timezoneId: "Asia/Dhaka",
    args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
  });
  context.setDefaultTimeout(15_000);

  try {
    const page = context.pages()[0] || (await context.newPage());
    onEvent("info", `Opening ${url}`);
    const result = await runAutofillPipeline({
      page,
      context,
      profile,
      postTitle,
      startUrl: url,
    });

    const formPage = result.formPage || page;
    const filledFields = Number(result.fieldsCount || 0);
    const finalUrl = formPage.url();
    const pageTitle = await formPage.title().catch(() => "");
    const hasPassword = await formPage
      .locator('input[type="password"]')
      .count()
      .catch(() => 0);
    const hasCaptcha = await formPage
      .locator('img[src*="captcha" i], input[name*="captcha" i], #captcha')
      .count()
      .catch(() => 0);

    let screenshot = null;
    try {
      screenshot = await formPage.screenshot({
        type: "jpeg",
        quality: 60,
        fullPage: true,
        timeout: 15_000,
      });
      onEvent("info", `Captured review screenshot (${screenshot.length} bytes).`);
      // Full-page shots of long forms can exceed the D1 fallback limit; retake
      // a viewport shot from the top of the form in that case.
      if (screenshot.length > 1_200_000) {
        await formPage.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await formPage.waitForTimeout(300);
        screenshot = await formPage.screenshot({
          type: "jpeg",
          quality: 55,
          fullPage: false,
          timeout: 10_000,
        });
        onEvent("info", `Full-page shot too large; captured the top of the form instead (${screenshot.length} bytes).`);
      }
    } catch (err) {
      onEvent("warn", `Could not capture screenshot: ${err.message}`);
    }

    let status = "ready_for_review";
    let error = null;
    if (filledFields === 0) {
      if (hasPassword > 0 || /login|signin/i.test(finalUrl)) {
        status = "needs_login";
        error =
          "The portal appears to require a login. Create a portal.login command (headed agent) first.";
      } else if (result.reachedForm) {
        status = "failed";
        error =
          "Reached the application form, but no profile fields matched. Check your profile in Profile Info.";
      } else {
        status = "failed";
        error =
          "Autofill could not reach the application form automatically. Open the apply link, complete any portal step, and try again.";
      }
    }

    return {
      status,
      error,
      screenshot,
      result: {
        filledFields,
        finalUrl,
        pageTitle,
        captcha: hasCaptcha > 0,
        note:
          hasCaptcha > 0
            ? "CAPTCHA is present. Solve it manually on the portal before submitting."
            : "Autofill stopped before submit. Review the screenshot and submit manually.",
      },
    };
  } finally {
    await context.close().catch(() => {});
  }
}
