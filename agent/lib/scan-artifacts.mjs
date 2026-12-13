/**
 * Pure scan-result filtering. The scraper rewrites whole data files, so we
 * send only entries touched by the current run to avoid re-uploading history.
 */

export function isBbJob(job) {
  return (
    job?.source === "bb" ||
    String(job?.id || "").startsWith("BB-") ||
    String(job?.orgId || "") === "bb"
  );
}

export function filterScanArtifacts({
  jobs = [],
  notices = [],
  history = [],
  startedAt = Date.now(),
  bbOnly = false,
  windowMs = 5 * 60 * 1000,
}) {
  const threshold = new Date(Number(startedAt) - windowMs).toISOString();

  const recentJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => {
    const last = job?.lastScrapedAt || job?.firstSeenAt || "";
    return last >= threshold;
  });

  const selectedJobs = recentJobs
    .filter((job) => (bbOnly ? isBbJob(job) : !isBbJob(job)))
    .map((job) => ({
      ...job,
      source: job.source || (isBbJob(job) ? "bb" : "teletalk"),
    }));

  const recentNotices = (Array.isArray(notices) ? notices : [])
    .filter((notice) => (notice?.scrapedAt || "") >= threshold)
    .map((notice) => ({
      ...notice,
      source: notice.source || "bscs",
    }));

  const recentHistory = (Array.isArray(history) ? history : []).filter(
    (entry) => (entry?.timestamp || "") >= threshold
  );

  return {
    jobs: selectedJobs,
    notices: recentNotices,
    history: recentHistory,
  };
}
