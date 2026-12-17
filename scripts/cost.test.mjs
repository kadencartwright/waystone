import assert from "node:assert/strict";
import { test } from "node:test";
import { estimate } from "./cost.mjs";

test("one Workers plan and one allowance across both applications", () => {
  const tiny = estimate({
    events: 10,
    requests: 10,
    releases: 0,
    integrated: 0,
    baselineUsd: 0,
    readCalls: 0,
    profileChanges: 0,
    profileGB: 0,
    foldRuns: 0,
    catalogOps: 0,
    objects: 0,
    scansGB: 0,
  });
  assert.equal(tiny.total, 5);
  assert.equal(tiny.ratio, null);
  assert.equal(tiny.meetsTarget, false);
  const both = estimate({
    events: 12e6,
    requests: 6e6,
    releases: 0,
    integrated: 0,
  });
  assert.equal(both.usage.workerRequests, 12e6 + 43200 + 10000 + 120);
  assert.equal(
    both.charges.workerRequests,
    ((both.usage.workerRequests - 10e6) * 0.3) / 1e6,
  );
  assert.equal(
    both.charges.workerCpu,
    ((both.usage.cpuMs - 30e6) * 0.02) / 1e6,
  );
});

test("captures replace direct events and measurement calls, while two independent exports incur real writes", () => {
  const result = estimate();
  assert.equal(result.usage.direct, 28_500_000);
  assert.equal(result.usage.data.rows, 3_000_000);
  assert.equal(result.usage.facts.rows, 1_200_100);
  assert.equal(
    result.usage.workerRequests,
    100e6 + 10_000 + 120 + 43_200 + 3e6 + 28.5e6 + 2 * 43_200,
  );
  assert.equal(result.usage.receiptRows, 300_000);
  assert.equal(result.usage.receiptWrites, 25_200_000);
  assert.equal(result.usage.queueWrites, 6 * (3_000_000 + 1_200_100));
  assert.equal(result.usage.extraExportGB, 1.34408);
  assert.equal(result.charges.sqlScans, (990 + 720 * 5.5) * 0.0025);
  assert.ok(result.meetsTarget);
  const all = estimate({ integrated: 60e6 });
  assert.equal(all.usage.direct, 0);
  assert.equal(all.meetsTarget, false);
  assert.ok(
    all.charges.captureAndAudienceD1 > 0 && all.charges.exportQueueD1 > 0,
  );
  assert.equal(
    all.charges.flagD1 +
      all.charges.captureAndAudienceD1 +
      all.charges.exportQueueD1,
    (all.usage.rowsWritten - 50e6) / 1e6,
  );
});

test("withholds savings when D1 or either export lane cannot keep up", () => {
  for (const [input, reason] of [
    [{ audienceGB: 11 }, "D1"],
    [{ events: 300e6, integrated: 250e6 }, "receipt expiry"],
    [{ integrated: 60e6, bytesPerEvent: 65536 }, "data exports"],
    [{ exposures: 10e6, exportBatch: 1 }, "facts exports"],
    [{ historyRate: 1, requests: 300e6 }, "history expiry"],
  ]) {
    const model = estimate(input);
    assert.ok(
      model.warnings.some((x) => x.includes(reason)),
      reason,
    );
    assert.equal(model.ratio, null);
    assert.equal(model.meetsTarget, false);
  }
});

test("rejects unknown parameters, invalid counts and impossible batches", () => {
  for (const input of [
    { bad: 1 },
    { requests: -1 },
    { events: 10, integrated: 11 },
    { integrated: 0.5 },
    { exportBatch: 101 },
    { receiptBytes: 0 },
    { historyRate: 1.1 },
  ])
    assert.throws(() => estimate(input));
});
