// USD. Monthly allowances are shared at the account level. See docs/cost.md.
export interface Workload {
  events: number;
  baselineUsd: number;
  eventsPerRequest: number;
  workerCpuMs: number;
  // Total for both streams, including identity snapshots and replays.
  bytesPerEvent: number;
  storedFraction: number;
  monthsStored: number;
  // Extra SQLite rows for profile changes, links and indexes per event.
  identityWrites: number;
  alarms: number;
  activeProjects: number;
  journalGB: number;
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
  identityWrites: 0.15,
  alarms: 3_500_000,
  activeProjects: 6,
  journalGB: 10,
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
  if (w.eventsPerRequest < 1 || !w.events || !w.baselineUsd)
    throw new Error("Expected positive events, spend and batch size");
  const requests = Math.ceil(w.events / w.eventsPerRequest);
  const gb = (w.bytesPerEvent * w.events) / 1e9;
  const storage = gb * w.storedFraction * w.monthsStored;
  // One receipt, one expiry. One outbox insert and delete per request.
  // Budget four more writes per flush (checkpoint and alarm operations).
  const rows = (2 + w.identityWrites) * w.events + requests * 2 + w.alarms * 4;
  const parts = {
    plan: 5,
    workerRequests: excess(millions(requests), 10) * 0.3,
    workerCpu: excess(millions(requests * w.workerCpuMs), 30) * 0.02,
    durableRequests: excess(millions(requests + w.alarms), 1) * 0.15,
    durableTime:
      (excess(0.128 * w.activeProjects * 30 * 86400, 400000) * 12.5) / 1e6,
    writes: excess(millions(rows), 50),
    reads: excess(millions(w.events * 100), 25000) * 0.001,
    journal: excess(w.journalGB, 5) * 0.2,
    transform: excess(gb, 50) * 0.04,
    iceberg: excess(gb, 50) * 0.06,
    catalog: excess(millions(w.catalogOps), 1) * 9,
    compaction: excess(gb, 10) * 0.005 + excess(millions(w.objects), 1) * 2,
    r2: excess(Math.ceil(storage), 10) * 0.0185,
    r2Writes: excess(millions(w.objects), 1) * 4.5,
    r2Reads: excess(millions(w.objects * 4), 10) * 0.36,
    sql: excess(w.scansGB, 10) * 0.0025,
  };
  const total = Object.values(parts).reduce((sum, v) => sum + v, 0);
  return {
    parts,
    total,
    requests,
    uncompressedGB: gb,
    storedGB: storage,
    rowsWritten: Math.ceil(rows),
    ratio: w.baselineUsd / total,
    meetsTarget: total <= w.baselineUsd / 10,
  };
}
