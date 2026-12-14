import { createInterface } from "node:readline";
import { createReadStream } from "node:fs";

// One complete billing month of successful Waystone data-query events. Apply
// the minimum per query before the shared allowance. No interpolation or sampling.
export async function summarize(events, allowanceGB = 0) {
  if (!Number.isFinite(allowanceGB) || allowanceGB < 0 || allowanceGB > 10)
    throw Error("Provide the remaining shared allowance in GB (0–10)");
  let queries = 0,
    bytes = 0,
    metered = 0;
  for await (const record of events) {
    if (typeof record === "string" && !record.trim()) continue;
    const row = typeof record === "string" ? JSON.parse(record) : record;
    if (
      row?.event !== "basin_query" ||
      !Number.isSafeInteger(row.bytes_scanned) ||
      row.bytes_scanned < 0
    )
      throw Error(
        "Expected one basin_query with measured bytes_scanned per line",
      );
    queries++;
    bytes += row.bytes_scanned;
    metered += Math.max(10_000_000, row.bytes_scanned);
    if (!Number.isSafeInteger(metered))
      throw Error("Scan total exceeds integer precision");
  }
  if (!queries) throw Error("No scan measurements");
  const meteredGB = metered / 1e9;
  return {
    queries,
    scannedGB: bytes / 1e9,
    meteredGB,
    allowanceGB,
    estimatedScanUSD: Number(
      (Math.max(0, meteredGB - allowanceGB) * 0.0025).toFixed(6),
    ),
  };
}

if (import.meta.main) {
  try {
    const [, , path, allowance] = process.argv;
    if (!path)
      throw Error(
        "Usage: node scripts/basin-scans.mjs QUERY_EVENTS.jsonl [remainingFreeGB]",
      );
    const lines = createInterface({
      input: createReadStream(path),
      crlfDelay: Infinity,
    });
    console.log(
      JSON.stringify(await summarize(lines, Number(allowance ?? 0)), null, 2),
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError ? "Invalid JSON line" : error.message,
    );
    process.exitCode = 1;
  }
}
