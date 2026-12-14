import assert from "node:assert/strict";
import test from "node:test";
import { summarize } from "./basin-scans.mjs";

const query = (bytes_scanned) => ({ event: "basin_query", bytes_scanned });

test("applies the data-query minimum individually, then the remaining monthly allowance once", async () => {
  assert.deepEqual(
    await summarize([query(0), JSON.stringify(query(50e12)), " "], 10),
    {
      queries: 2,
      scannedGB: 50000,
      meteredGB: 50000.01,
      allowanceGB: 10,
      estimatedScanUSD: 124.975025,
    },
  );
  assert.equal((await summarize([query(100)])).estimatedScanUSD, 0.000025);
  assert.equal((await summarize([query(100)], 1)).estimatedScanUSD, 0);
});

test("rejects empty, malformed and incomplete evidence", async () => {
  for (const rows of [[], [query(null)], [query(-1)], [query(42), {}], ["bad"]])
    await assert.rejects(summarize(rows));
  await assert.rejects(summarize([query(1)], 11));
});
