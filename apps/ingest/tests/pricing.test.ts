import { test } from "node:test";
import assert from "node:assert/strict";
import { estimate, standard } from "../scripts/pricing.ts";

test("10x infrastructure budget includes object calls, folds and a year of stored data", () => {
  const base = estimate(standard);
  assert.equal(base.objectCalls, 28_900_000);
  assert.equal(base.rowsWritten, 15_000_000);
  assert.equal(base.parts.writes, 0);
  assert.equal(base.copyRows, 6_000_000);
  assert.equal(base.parts.copyWrites, 0);
  assert.equal(base.parts.sql, (720 * 5.5 - 10) * 0.0025);
  assert.equal(base.uncompressedGB, 300);
  assert.equal(base.storedGB, 1260);
  assert.equal(base.parts.iceberg, 15);
  assert.ok(base.meetsTarget);
  assert.ok(estimate({ ...standard, eventsPerRequest: 1 }).meetsTarget);
  assert.equal(
    estimate({
      ...standard,
      eventsPerRequest: 1,
      bytesPerEvent: 16000,
      monthsStored: 36,
      foldScanGB: 100,
    }).meetsTarget,
    false,
  );
  assert.throws(() => estimate({ ...standard, eventsPerRequest: 0 }));
});
