/**
 * Headed login helper. Opens a persistent browser profile so a later
 * apply.prepare command can reuse the portal session.
 */

import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { agentHome } from "../config.mjs";

function waitForEnter() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question("Log in, then press Enter here to finish... ", () => {
      rl.close();
      resolve();
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runPortalLogin({
  command,
  onEvent = () => {},
  timeoutMs = 30 * 60 * 1000,
}) {
  const portal = command.payload?.portal === "bb" ? "bb" : "teletalk";
  const url =
    portal === "bb"
      ? "https://erecruitment.bb.org.bd/"
      : "https://alljobs.teletalk.com.bd/";

  const { chromium } = await import("playwright");
  const userDataDir = path.join(agentHome(), "state", `browser-${portal}`);
  await fs.mkdir(userDataDir, { recursive: true });

  onEvent("info", `Opening a visible browser at ${url}`);
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: { width: 1366, height: 900 },
    locale: "en-BD",
    timezoneId: "Asia/Dhaka",
    args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(url, { timeout: 45_000, waitUntil: "domcontentloaded" }).catch((err) => {
      onEvent("warn", `Could not open portal: ${err.message}`);
    });

    const closed = new Promise((resolve) => context.once("close", resolve));
    if (process.stdin.isTTY) {
      onEvent("info", "Log in in the browser window, then press Enter in this console.");
      await Promise.race([waitForEnter(), closed, sleep(timeoutMs)]);
    } else {
      onEvent(
        "warn",
        "No interactive console detected. Log in, then close the browser window (waiting up to 30 minutes)."
      );
      await Promise.race([closed, sleep(timeoutMs)]);
    }

    let finalUrl = url;
    try {
      finalUrl = page.url();
    } catch (_) {}

    return {
      status: "done",
      result: {
        portal,
        finalUrl,
        note: "Browser session saved. Future autofill commands reuse this profile.",
      },
    };
  } finally {
    await context.close().catch(() => {});
  }
}
