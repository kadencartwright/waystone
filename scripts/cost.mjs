import { estimate as flags } from "../apps/flags/scripts/cost.ts";
import {
  estimate as ingest,
  standard,
} from "../apps/ingest/scripts/pricing.ts";

const minutes = 30 * 24 * 60;
const million = 1_000_000;
const defaults = {
  ...standard,
  scansGB: 1000,
  requests: 100 * million,
  releases: 100,
  numeric: 0,
  retained: 0,
  retainedNumeric: 0,
  historyRate: 0,
  flagCpuMs: 5,
  captureCpuMs: 8,
  cronCpuMs: 50,
  receiptBytes: 512,
  extraBytes: 128,
  factBytes: 800,
  exportBatch: 100,
  queueMinutes: 5,
  readsPerCapture: 12,
  readsPerEval: 2,
  // The share of flag requests whose release asks about a stored trait.
  traitReads: 1,
  audienceWrites: 0.5,
  audienceGB: 0.25,
};
const counts = [
  "events",
  "requests",
  "integrated",
  "exposures",
  "outcomes",
  "numeric",
  "releases",
  "retained",
  "retainedNumeric",
  "exportBatch",
  "receiptBytes",
  "factBytes",
  "bytesPerEvent",
  "extraBytes",
];
const keys = new Set([...Object.keys(defaults), ...counts]);
const excess = (value, included) => Math.max(0, value - included);
const sum = (x) => Object.values(x).reduce((a, b) => a + b, 0);

function d1(rowsRead, rowsWritten, storageGB) {
  return (
    (excess(rowsRead, 25_000 * million) * 0.001) / million +
    excess(rowsWritten, 50 * million) / million +
    excess(storageGB, 5) * 0.75
  );
}

// Model one environment with evenly distributed arrivals. Each nonempty lane
// gets a partial batch in its final request of each minute.
function lane(rows, bytes, limit) {
  const batch = Math.min(limit, Math.floor((768 * 1024 - 1) / (bytes + 1)));
  if (!batch) throw new Error("An export row exceeds the 768 KiB batch limit");
  const average = Math.floor(rows / minutes);
  const remainder = rows % minutes;
  const requests =
    Math.ceil(average / batch) * (minutes - remainder) +
    Math.ceil((average + 1) / batch) * remainder;
  return { rows, batch, requests, capacity: batch * 32 * minutes };
}

export function estimate(overrides = {}) {
  const input = { ...defaults, ...overrides };
  input.integrated ??= Math.round(input.events * 0.05);
  input.exposures ??= Math.min(
    Math.round(input.requests / 100),
    Math.floor(input.integrated / 2),
  );
  input.outcomes ??= Math.round(input.exposures / 5);
  for (const [key, value] of Object.entries(input)) {
    if (
      !keys.has(key) ||
      !Number.isFinite(value) ||
      value < 0 ||
      (counts.includes(key) && !Number.isSafeInteger(value))
    )
      throw new Error("Invalid cost parameter " + key);
  }
  const {
    events,
    requests,
    integrated,
    exposures,
    outcomes,
    numeric,
    releases,
  } = input;
  if (!events || integrated > events)
    throw new Error("Set positive events and integrated <= events");
  if (
    !input.exportBatch ||
    input.exportBatch > 100 ||
    input.eventsPerRequest < 1 ||
    !input.bytesPerEvent ||
    !input.receiptBytes ||
    !input.factBytes ||
    input.storedFraction > 1 ||
    input.traitReads > 1
  )
    throw new Error(
      "Expected positive sizes, exportBatch <= 100 and storedFraction <= 1",
    );
  const measured = exposures + outcomes + numeric;
  if (measured && !integrated)
    throw new Error("Measured events require integrated captures");
  const data = lane(
    integrated,
    input.bytesPerEvent + input.extraBytes,
    input.exportBatch,
  );
  const facts = lane(measured + releases, input.factBytes, input.exportBatch);
  const direct = Math.ceil((events - integrated) / input.eventsPerRequest);
  const flag = flags(requests, {
    exposures,
    events: outcomes,
    "numeric-events": numeric,
    retained: input.retained,
    "retained-numeric": input.retainedNumeric,
    "cpu-ms": input.flagCpuMs,
    "cron-runs": minutes,
    "sample-rate": input.historyRate,
  });

  // Product exports replace direct collector requests. Facts go straight to a
  // Basin stream of their own.
  const extra = integrated * input.extraBytes + facts.rows * input.factBytes;
  const workload = Object.fromEntries(
    Object.keys(standard).map((key) => [key, input[key]]),
  );
  // Only the combined model uses the comparator. A zero analytics bill is valid.
  workload.baselineUsd = Math.max(1, input.baselineUsd);
  workload.eventsPerRequest =
    (events / (direct + data.requests)) * (1 + Number.EPSILON);
  const base = ingest(workload);
  const full = ingest({
    ...workload,
    bytesPerEvent: input.bytesPerEvent + extra / events,
  });
  const {
    plan,
    workerRequests: _requests,
    workerCpu: _cpu,
    sql,
    copyWrites: _copyWrites,
    copies: _copies,
    ...lake
  } = base.parts;

  // Flagstone budgets individual expose/track calls. The integrated route
  // performs those writes as part of its capture transaction, with no extra HTTP.
  const flagCalls = flag.usage.workerRequests - measured - minutes;
  const collectorCalls = direct + data.requests + facts.requests;
  const workerRequests = flagCalls + minutes + integrated + collectorCalls;
  const cpuMs =
    flagCalls * input.flagCpuMs +
    minutes * input.cronCpuMs +
    integrated * input.captureCpuMs +
    collectorCalls * input.workerCpuMs;

  // A receipt touches the table and three indexes on insertion and expiry.
  // An export touches the table and one index on insertion, lease and deletion.
  const expired = Math.min(integrated, 5000 * minutes);
  const receiptRows = Math.ceil((integrated * 3) / 30) + integrated - expired;
  // Each accepted exposure or outcome also appends to that receipt.
  const receiptWrites = 4 * (integrated + expired) + measured;
  const audienceWrites = Math.ceil(integrated * input.audienceWrites);
  const queueRows = integrated + facts.rows;
  const queueWrites = 6 * queueRows;
  const queueGB =
    ((integrated * input.bytesPerEvent + extra + 128 * queueRows) *
      input.queueMinutes) /
    minutes /
    1e9;
  const beforeQueueGB =
    flag.usage.storageGB +
    (receiptRows * input.receiptBytes) / 1e9 +
    input.audienceGB;
  const beforeQueueReads =
    flag.usage.rowsRead +
    Math.ceil(
      requests * input.readsPerEval + integrated * input.readsPerCapture,
    );
  const beforeQueueWrites =
    flag.usage.rowsWritten + receiptWrites + audienceWrites;
  const storageGB = beforeQueueGB + queueGB;
  const rowsRead = beforeQueueReads + 4 * queueRows;
  const rowsWritten = beforeQueueWrites + queueWrites;
  const initial = d1(
    flag.usage.rowsRead,
    flag.usage.rowsWritten,
    flag.usage.storageGB,
  );
  const captured = d1(beforeQueueReads, beforeQueueWrites, beforeQueueGB);
  // Traits live in a second database, which shares the account's allowance.
  const traitD1 =
    d1(
      rowsRead + requests * input.traitReads,
      rowsWritten + base.copyRows,
      storageGB + input.profileGB,
    ) - d1(rowsRead, rowsWritten, storageGB);
  const charges = {
    plan,
    workerRequests: (excess(workerRequests, 10 * million) * 0.3) / million,
    workerCpu: (excess(cpuMs, 30 * million) * 0.02) / million,
    flagD1: initial,
    captureAndAudienceD1: captured - initial,
    exportQueueD1: d1(rowsRead, rowsWritten, storageGB) - captured,
    traitD1,
    collectorAndLake: sum(lake),
    extraExportBytes: full.total - base.total,
    sqlScans: sql,
  };
  const warnings = [];
  if (storageGB > 10) warnings.push("D1 exceeds 10 GB for a single database");
  if (expired < integrated)
    warnings.push("Capture receipt expiry cannot keep up");
  if (flag.features.backlog)
    warnings.push("Evaluation history expiry cannot keep up");
  for (const [key, item] of Object.entries({ data, facts }))
    if (item.rows > item.capacity)
      warnings.push(key + " exports exceed the scheduled drain capacity");
  const total = sum(charges);
  if (!Number.isFinite(total)) throw new Error("Cost estimate out of range");
  const baselineUsd = flag.posthog + input.baselineUsd;
  const ratio = warnings.length || !baselineUsd ? null : baselineUsd / total;
  return {
    input,
    usage: {
      workerRequests,
      cpuMs,
      integrated,
      direct,
      data,
      facts,
      receiptRows,
      receiptWrites,
      audienceWrites,
      queueWrites,
      rowsRead,
      rowsWritten,
      storageGB,
      queueGB,
      extraExportGB: extra / 1e9,
      storedGB: full.storedGB,
    },
    charges,
    baselineUsd,
    total,
    warnings,
    ratio,
    meetsTarget: ratio !== null && ratio >= 10,
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.includes("--help")) {
      console.log(
        "pnpm run cost events=60000000 integrated=3000000 requests=100000000 scansGB=1000",
      );
      console.log("Monthly counts and USD. See docs/cost.md. Defaults include");
      console.log(defaults, {
        integrated: "5% of events",
        exposures: "1% of requests, capped at half of integrated",
        outcomes: "20% of exposures",
      });
    } else {
      const options = Object.fromEntries(
        args.map((arg) => {
          const match = /^([A-Za-z]+)=([0-9]+(?:\.[0-9]+)?)$/.exec(arg);
          if (!match)
            throw new Error("Expected name=value, see pnpm run cost --help");
          return [match[1], Number(match[2])];
        }),
      );
      console.log(
        JSON.stringify(
          estimate(options),
          (_, n) => (typeof n === "number" ? Number(n.toFixed(5)) : n),
          2,
        ),
      );
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
