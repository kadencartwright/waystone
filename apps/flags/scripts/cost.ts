import { parseArgs } from "node:util"

const million = 1_000_000
const defaults = {
  "cpu-ms": 5, // Mean billed CPU per dynamic request, across all routes
  "cache-hit": 0, // Fraction of remote requests served from isolate memory
  snapshots: 0, // Full local-evaluation definition downloads
  unchanged: 0, // Conditional refreshes returning HTTP 304
  admin: 10_000, // Other dynamic traffic, including release management
  reports: 120, // One result query scans an experiment's enrollments
  retained: 0, // Units already stored at start of month
  "unit-bytes": 256, // Including primary key and SQLite overhead
  "config-gb": 0.25, // Releases, experiment designs and other database overhead
  "numeric-events": 0, // Additional numeric events, separate from binary conversions
  "retained-numeric": 0, // Numeric event rows already stored at start of month
  "numeric-bytes": 320, // Event value, scoped primary key and SQLite overhead
  "browser-requests": 0, // Subset of remote evaluations that bypass the isolate cache
  "browser-sessions": 0, // Initial session tokens plus renewals
  "browser-preflights": 0, // Cross-origin OPTIONS requests reaching the Worker
  "browser-measurements": 0, // Subset of exposures and events requiring a browser scope check
  "sample-rate": 0, // Fraction of evaluations recorded in history, from 0 to 1
  "retention-days": 7, // Active history, allowing up to 90 days
  "history-bytes": 1024, // Per sampled call including its decision summary and indexes
  "history-reports": 0, // Analytics views, including refreshes
  "history-flags": 4, // Mean decisions per recorded call for json_each scans
  "cron-runs": 0, // Use 43,200 for a 30-day production month
  "webhook-attempts": 0, // Outgoing deliveries including retries
}

type Inputs = Partial<Record<keyof typeof defaults | "exposures" | "events", number>>

function count(key: string, n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${key} must be a nonnegative safe integer`)
  return n
}

// PostHog bills the marginal portion of each bracket at its own rate.
// See docs/cost.md for linked rate cards, workload assumptions and limits.
export function posthogCost(requests: number) {
  count("requests", requests)
  const band = (start: number, end = Infinity) =>
    Math.max(0, Math.min(requests, end * million) - start * million)
  return (100 * band(1, 2) + 45 * band(2, 10) + 25 * band(10, 50) + 10 * band(50)) / million
}

export function estimate(requests: number, options: Inputs = {}) {
  count("requests", requests)
  const exposures = options.exposures ?? Math.round(requests / 100)
  const events = options.events ?? Math.round(exposures / 5)
  const input = { ...defaults, ...options, exposures, events }
  for (const [key, n] of Object.entries(input)) {
    if (["cpu-ms", "config-gb", "cache-hit", "sample-rate"].includes(key)) {
      if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be finite and nonnegative`)
    } else count(key, n)
  }
  for (const key of ["cache-hit", "sample-rate"] as const)
    if (input[key] > 1) throw new Error(`${key} must be a fraction between 0 and 1`)
  for (const key of ["unit-bytes", "numeric-bytes", "history-bytes", "history-flags"] as const)
    if (!input[key]) throw new Error(`${key} must be positive`)
  if (input["retention-days"] < 1 || input["retention-days"] > 90)
    throw new Error("retention-days must be between 1 and 90")
  const { admin, reports, snapshots, unchanged } = input
  const browser = input["browser-requests"]
  const numeric = input["numeric-events"]
  const cron = input["cron-runs"]
  const deliveries = input["webhook-attempts"]
  if (browser > requests) throw new Error("browser-requests must be a subset of requests")
  if (input["browser-measurements"] > exposures + events + numeric)
    throw new Error("browser-measurements must be a subset of exposures and events")
  if (deliveries > 12 * cron)
    throw new Error("webhook-attempts exceeds the limit of 12 attempts per cron run")
  const posthogRequests = count("PostHog requests", requests + 10 * snapshots + unchanged)
  const posthog = posthogCost(posthogRequests)
  const workerRequests = count(
    "Worker requests",
    requests +
      snapshots +
      unchanged +
      exposures +
      events +
      numeric +
      admin +
      reports +
      input["browser-sessions"] +
      input["browser-preflights"] +
      input["history-reports"] +
      cron,
  )
  const cpuMs = workerRequests * input["cpu-ms"]
  if (!Number.isFinite(cpuMs)) throw new Error("CPU estimate out of range")

  // Assume all exposures are new and all events change a metric. Model
  // every report as scanning the entire end-of-month enrollment set.
  const units = count("enrollment rows", input.retained + exposures)
  const numericRows = count("numeric rows", input["retained-numeric"] + numeric)
  const sampled = count("sampled evaluations", Math.round(requests * input["sample-rate"]))
  // Steady state with uniform arrivals, including pre-month records still within
  // the retention window. Budget any expiry backlog added during this month.
  const liveHistory = count("live history", Math.ceil((sampled * input["retention-days"]) / 30))
  const purged = Math.min(sampled, 5000 * cron)
  const backlog = sampled - purged
  const historyRows = count("history rows", liveHistory + backlog)
  const storageGB =
    input["config-gb"] +
    (units * input["unit-bytes"] +
      numericRows * input["numeric-bytes"] +
      historyRows * input["history-bytes"]) /
      1e9
  const misses = requests - Math.round((requests - browser) * input["cache-hit"])
  const groupReads = numericRows ? 3 * units + numericRows : 2 * units
  // Each analytics view uses four queries. Include the json_each scans and
  // grouping work in both grouped queries, even when only recent rows are shown.
  const historyReads = input["history-reports"] * historyRows * (4 + 6 * input["history-flags"])
  const rowsRead = count(
    "D1 rows read",
    misses +
      snapshots +
      unchanged +
      2 * exposures +
      2 * (events + numeric) +
      input["browser-measurements"] +
      100 * admin +
      reports * (1 + groupReads) +
      historyReads +
      2 * cron +
      4 * purged +
      6 * deliveries,
  )
  // Each evaluation insert and expiry touches a table and three indexes.
  // Two delivery lease/status updates each touch both the table and due index.
  const rowsWritten = count(
    "D1 rows written",
    exposures + events + numeric + admin + 4 * (sampled + purged) + 6 * deliveries,
  )
  const over = (used: number, included: number) => Math.max(0, used - included)
  const charges = {
    plan: 5,
    requests: (over(workerRequests, 10 * million) / million) * 0.3,
    cpu: (over(cpuMs, 30 * million) / million) * 0.02,
    reads: (over(rowsRead, 25_000 * million) / million) * 0.001,
    writes: over(rowsWritten, 50 * million) / million,
    storage: over(storageGB, 5) * 0.75,
  }
  const cloudflare = storageGB > 10 ? null : Object.values(charges).reduce((a, b) => a + b)
  const ratio = posthog && cloudflare ? posthog / cloudflare : null
  return {
    requests,
    input,
    features: { numericRows, sampled, liveHistory, purged, backlog, historyRows },
    usage: { posthogRequests, workerRequests, cpuMs, rowsRead, rowsWritten, storageGB },
    posthog,
    charges,
    cloudflare,
    ratio,
    meetsTarget: ratio !== null && ratio >= 10,
  }
}

function main() {
  const keys = [...Object.keys(defaults), "exposures", "events", "requests"]
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(keys.map((key) => [key, { type: "string" as const }])),
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  })
  if (values.help) {
    console.log("npm run cost -- [--requests N] [--json] [options]")
    console.log(
      "All counts are monthly. Default exposures are 1% of remote requests and events are 20% of exposures.",
    )
    console.log("Override with --exposures N and --events N. Add numeric events with --numeric-events N.")
    console.log("Browser requests are part of --requests. Use --sample-rate 0.01 for 1% evaluation history.")
    console.log("Include --cron-runs 43200 for production over 30 days. Other defaults follow.")
    for (const [key, n] of Object.entries(defaults)) console.log(`  --${key} ${n}`)
    console.log("See docs/cost.md for units, charges and limits.")
    return
  }
  const numeric: Record<string, number> = {}
  for (const [key, value] of Object.entries<unknown>(values)) {
    if (typeof value !== "string") continue
    if (!value.trim() || !Number.isFinite(Number(value))) throw new Error(`Invalid --${key}`)
    numeric[key] = Number(value)
  }
  const { requests, ...options } = numeric
  const volumes = requests === undefined ? [0, 1, 2, 10, 50, 100, 1000].map((m) => m * million) : [requests]
  const results = volumes.map((n) => estimate(n, options))
  if (values.json) {
    console.log(JSON.stringify(results, null, 2))
    return
  }
  console.log("Monthly USD estimates | Workers Paid + D1 | no application logs")
  console.log({ ...defaults, exposures: "1% of remote", events: "20% of exposures", ...options })
  console.table(
    results.map((r) => ({
      remote: r.requests.toLocaleString("en-US"),
      PostHog: r.posthog.toFixed(2),
      Cloudflare: r.cloudflare?.toFixed(2) ?? "D1 > 10 GB",
      "D1 GB": r.usage.storageGB.toFixed(3),
      ...(r.features.backlog && { "expiry backlog": r.features.backlog.toLocaleString("en-US") }),
      ratio: r.ratio ? `${r.ratio.toFixed(2)}x` : "n/a",
      "10x target": r.meetsTarget ? "yes" : "no",
    })),
  )
  console.log(
    "Remote calls count once regardless of flag count. Use --json for all charges and docs/cost.md for assumptions.",
  )
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
