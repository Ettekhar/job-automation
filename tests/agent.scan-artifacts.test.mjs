import test from "node:test";
import assert from "node:assert/strict";
import { filterScanArtifacts, isBbJob } from "../agent/lib/scan-artifacts.mjs";

const startedAt = new Date("2026-11-10T12:00:00.000Z").getTime();

function job(id, source, lastScrapedAt, extra = {}) {
  return { id, source, title: id, lastScrapedAt, ...extra };
}

test("isBbJob detects BB jobs by source, id, and orgId", () => {
  assert.equal(isBbJob({ source: "bb" }), true);
  assert.equal(isBbJob({ id: "BB-123" }), true);
  assert.equal(isBbJob({ orgId: "bb" }), true);
  assert.equal(isBbJob({ id: "GJOB1", source: "teletalk" }), false);
  assert.equal(isBbJob(null), false);
});

test("filterScanArtifacts keeps recent BB jobs for scan.bb", () => {
  const fresh = filterScanArtifacts({
    startedAt,
    bbOnly: true,
    jobs: [
      job("BB-1", "bb", "2026-11-10T12:01:00.000Z"),
      job("GJOB1", undefined, "2026-11-10T12:02:00.000Z"),
      job("BB-2", "bb", "2026-11-10T10:00:00.000Z"),
    ],
    notices: [
      { id: "N-1", title: "Notice", scrapedAt: "2026-11-10T12:01:00.000Z" },
      { id: "N-2", title: "Old", scrapedAt: "2026-11-10T09:00:00.000Z" },
    ],
    history: [
      { id: "h1", timestamp: "2026-11-10T12:01:00.000Z" },
      { id: "h2", timestamp: "2026-11-10T09:00:00.000Z" },
    ],
  });

  assert.deepEqual(fresh.jobs.map((j) => j.id), ["BB-1"]);
  assert.equal(fresh.jobs[0].source, "bb");
  assert.deepEqual(fresh.notices.map((n) => n.id), ["N-1"]);
  assert.equal(fresh.notices[0].source, "bscs");
  assert.deepEqual(fresh.history.map((h) => h.id), ["h1"]);
});

test("filterScanArtifacts keeps non-BB jobs for scan.teletalk", () => {
  const fresh = filterScanArtifacts({
    startedAt,
    bbOnly: false,
    jobs: [
      job("BB-1", "bb", "2026-11-10T12:01:00.000Z"),
      job("GJOB1", undefined, "2026-11-10T12:02:00.000Z"),
      job("GJOB2", "teletalk", "2026-11-10T12:03:00.000Z"),
    ],
  });
  assert.deepEqual(fresh.jobs.map((j) => j.id), ["GJOB1", "GJOB2"]);
  assert.equal(fresh.jobs[0].source, "teletalk");
  assert.equal(fresh.jobs[1].source, "teletalk");
});

test("filterScanArtifacts tolerates missing arrays", () => {
  const fresh = filterScanArtifacts({ startedAt, bbOnly: true });
  assert.deepEqual(fresh, { jobs: [], notices: [], history: [] });
});
