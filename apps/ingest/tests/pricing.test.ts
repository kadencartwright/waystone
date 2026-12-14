import { test } from "node:test";
import assert from "node:assert/strict";
import { estimate, standard } from "../scripts/pricing.ts";

test("10x infrastructure budget includes expiry and a year of stored data", () => {
  const base = estimate(standard);
  assert.equal(base.rowsWritten, 203_000_000);
  assert.equal(base.parts.writes, 153);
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
      identityWrites: 1,
    }).meetsTarget,
    false,
  );
  assert.throws(() => estimate({ ...standard, eventsPerRequest: 0 }));
});
