/** Run the existing scraper as a child process and return only fresh data. */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { filterScanArtifacts } from "../lib/scan-artifacts.mjs";

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function forwardLines(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) onLine(line);
  });
  stream.on("end", () => {
    if (buffer) onLine(buffer);
  });
}

export async function runScan({
  type,
  repoRoot,
  onEvent = () => {},
  timeoutMs = 20 * 60 * 1000,
}) {
  const bbOnly = type === "scan.bb";
  const startedAt = Date.now();
  const script = path.join(repoRoot, "scripts", "scrape.mjs");
  const args = [script];
  if (bbOnly) args.push("--bb-only");

  onEvent("info", `Starting ${type} (${bbOnly ? "BB only" : "Teletalk + BB"})...`);

  const tail = [];
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      JOB_ALERTS_DISABLED: "1",
      DRY_RUN: "0",
      BB_ONLY: bbOnly ? "1" : "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    onEvent("warn", `Scraper exceeded ${Math.round(timeoutMs / 60000)} minutes; stopping it.`);
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5000).unref?.();
  }, timeoutMs);
  timer.unref?.();

  const onLine = (line) => {
    const text = String(line || "").trim();
    if (!text) return;
    tail.push(text);
    if (tail.length > 60) tail.shift();
    const level = /error|failed|exception|❌|⚠/i.test(text) ? "warn" : "info";
    onEvent(level, text.slice(0, 2000));
  };

  forwardLines(child.stdout, onLine);
  forwardLines(child.stderr, onLine);

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  }).finally(() => clearTimeout(timer));

  if (timedOut) {
    throw new Error(`Scraper timed out. Last output: ${tail.slice(-8).join(" | ")}`);
  }
  if (exitCode !== 0) {
    throw new Error(
      `Scraper exited with code ${exitCode}. Last output: ${tail.slice(-8).join(" | ")}`
    );
  }

  const dataDir = path.join(repoRoot, "data");
  const jobs = await readJson(path.join(dataDir, "jobs.json"), []);
  const notices = await readJson(path.join(dataDir, "bb-notices.json"), []);
  const history = await readJson(path.join(dataDir, "scrape-history.json"), []);

  const fresh = filterScanArtifacts({
    jobs,
    notices,
    history,
    startedAt,
    bbOnly,
  });

  onEvent(
    "info",
    `Scan complete: ${fresh.jobs.length} updated jobs, ${fresh.notices.length} updated notices.`
  );
  return fresh;
}
