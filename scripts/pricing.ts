// USD. Monthly allowances are shared at the account level. See docs/cost.md.
export interface Workload {
  events: number;
  baselineUsd: number;
  eventsPerRequest: number;
  workerCpuMs: number;
  // Total for every stream, including identity rows and replays.
  bytesPerEvent: number;
  storedFraction: number;
  monthsStored: number;
  // The share of requests that carry traits. Each calls one user's object.
  traitShare: number;
  // Calls that found a value that differs, and so wrote and were confirmed.
  profileChanges: number;
  // Wall time of one object call.
  objectMs: number;
  // Calls that only read. Here, the opt-out list once a minute per isolate.
  readCalls: number;
  profileGB: number;
  // Hourly, for every project together.
  foldRuns: number;
  // Compressed data that the queries of one fold run scan.
  foldScanGB: number;
  // The same for the hourly search for events stored twice.
  repeatScanGB: number;
  catalogOps: number;
  objects: number;
  scansGB: number;
}

export const standard: Workload = {
  events: 60_000_000,
  baselineUsd: 4_000,
  eventsPerRequest: 2,
  workerCpuMs: 5,
  bytesPerEvent: 5_000,
  storedFraction: 0.35,
  monthsStored: 12,
  traitShare: 0.83,
  profileChanges: 3_000_000,
  objectMs: 10,
  readCalls: 1_000_000,
  profileGB: 5,
  foldRuns: 720,
  foldScanGB: 5,
  repeatScanGB: 0.5,
  catalogOps: 1_500_000,
  objects: 1_200_000,
  scansGB: 0,
};

const excess = (n: number, quota: number) => Math.max(0, n - quota);
const millions = (n: number) => Math.ceil(n / 1e6);
export function estimate(w: Workload) {
  for (const value of Object.values(w)) {
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Invalid cost parameter");
  }
  if (w.eventsPerRequest < 1 || w.traitShare > 1 || !w.events || !w.baselineUsd)
    throw new Error("Expected positive events, spend and batch size");
  const requests = Math.ceil(w.events / w.eventsPerRequest);
  const gb = (w.bytesPerEvent * w.events) / 1e9;
  const storage = gb * w.storedFraction * w.monthsStored;
  const calls = Math.ceil(requests * w.traitShare);
  const objects = calls + w.profileChanges + w.readCalls;
  // A change writes the traits, the unsent report and an alarm, then clears
  // the last two.
  const rows = w.profileChanges * 5;
  // The copy in D1. A new user also adds an index row, so count two for each.
  const copies = w.profileChanges * 2;
  const parts = {
    plan: 5,
    workerRequests: excess(millions(requests), 10) * 0.3,
    workerCpu: excess(millions(requests * w.workerCpuMs), 30) * 0.02,
    durableRequests: excess(millions(objects), 1) * 0.15,
    durableTime:
      (excess((0.128 * objects * w.objectMs) / 1000, 400000) * 12.5) / 1e6,
    writes: excess(millions(rows), 50),
    reads: excess(millions(calls * 3), 25000) * 0.001,
    profiles: excess(w.profileGB, 5) * 0.2,
    copyWrites: excess(millions(copies), 50),
    copies: excess(w.profileGB, 5) * 0.75,
    transform: excess(gb, 50) * 0.04,
    iceberg: excess(gb, 50) * 0.06,
    catalog: excess(millions(w.catalogOps), 1) * 9,
    compaction: excess(gb, 10) * 0.005 + excess(millions(w.objects), 1) * 2,
    r2: excess(Math.ceil(storage), 10) * 0.0185,
    r2Writes: excess(millions(w.objects), 1) * 4.5,
    r2Reads: excess(millions(w.objects * 4), 10) * 0.36,
    sql:
      excess(w.scansGB + w.foldRuns * (w.foldScanGB + w.repeatScanGB), 10) *
      0.0025,
  };
  const total = Object.values(parts).reduce((sum, v) => sum + v, 0);
  return {
    parts,
    total,
    requests,
    uncompressedGB: gb,
    storedGB: storage,
    objectCalls: objects,
    rowsWritten: rows,
    copyRows: copies,
    ratio: w.baselineUsd / total,
    meetsTarget: total <= w.baselineUsd / 10,
  };
}
