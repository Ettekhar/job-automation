#!/usr/bin/env node
/**
 * Push every local JSON store into the Cloudflare Worker's D1 database.
 *
 * Covers jobs, notices, scrape history, applied/paid records, seen lists,
 * keywords and settings. Safe to run repeatedly (all upserts are idempotent).
 *
 * Usage:
 *   WORKER_URL=https://job-radar.example.workers.dev INGEST_TOKEN=... npm run sync:d1
 *   npm run sync:d1 -- --server https://... --token ... --dry-run
 *
 * By default no alerts are sent, so the first sync does not flood your
 * phone/Telegram. Pass --notify to send alerts for newly matched jobs.
 */

import "dotenv/config";
import {
  formatSnapshotCounts,
  pushSnapshot,
  readSnapshot,
  resolveSyncConfig,
} from "./lib/cloudSync.mjs";

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(`Push data/jobs.json, data/bb-notices.json, data/scrape-history.json,
data/applied-jobs.json, data/seen-jobs.json, data/seen-notices.json,
config/keywords.json and data/settings.json into D1.

Options:
  --server <url>       Worker origin (or WORKER_URL / CONTROL_PLANE_URL)
  --token <token>      INGEST_TOKEN (or INGEST_TOKEN env var)
  --email <email>      Owner email for applied/seen/keywords (or OWNER_EMAIL)
  --dry-run            Print counts only
  --notify             Send alerts for new matches (default: no alerts)
  --chunk-size <n>     Jobs per request (default 100)
`);
    return;
  }

  const dryRun = args.includes("--dry-run");
  const notify = args.includes("--notify");
  const resolved = resolveSyncConfig();
  const server = (argValue(args, "--server") || resolved.server || "").replace(/\/+$/, "");
  const token = argValue(args, "--token") || resolved.token || "";
  const email = (argValue(args, "--email") || resolved.email || "").toLowerCase();
  const chunkSize = Math.max(1, Math.min(500, Number(argValue(args, "--chunk-size")) || 100));

  const data = await readSnapshot();
  const counts = {
    jobs: data.jobs.length,
    notices: data.notices.length,
    history: data.history.length,
    appliedJobs: data.appliedJobs.length,
    seenJobs: data.seenJobs.length,
    seenNotices: data.seenNotices.length,
    keywords: data.keywords.include.length + data.keywords.exclude.length,
    settings: Boolean(data.settings),
  };

  console.log(formatSnapshotCounts(counts));
  console.log(`Owner:  ${email || "(Worker default)"}`);
  console.log(`Server: ${server || "(not set)"}`);
  console.log(`Mode:   ${dryRun ? "dry run" : notify ? "sync + alerts" : "sync (no alerts)"}`);

  if (dryRun) return;

  const result = await pushSnapshot({
    server,
    token,
    email,
    chunkSize,
    notify,
    log: (line) => console.log(line),
  });

  console.log(
    `\nDone. Jobs ${result.jobs}; notices ${result.notices}; history ${result.history}; ` +
      `applied ${result.appliedJobs}; seen ${result.seenJobs}; seen notices ${result.seenNotices}.`
  );
}

main().catch((err) => {
  console.error(`Sync failed: ${err.message}`);
  process.exitCode = 1;
});