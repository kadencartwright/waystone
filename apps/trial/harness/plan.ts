// What a trial will take before anyone runs it. Rough on purpose: the row
// sizes are measured from the generator, the scan sizes are guesses, and the
// meter counts what is really used.
import { eventRow, factRow, identityRows } from "../src/synthetic.ts"
import { cost, type Usage } from "./meter.ts"
import type { Sizes } from "./sizes.ts"

export type Estimate = Usage & { phase: string; asks: string; minutes: number; usd: number }

const size = (value: unknown) => JSON.stringify(value).length
const LOAD_EVENT = 1_300
const COMPRESSION = 0.35

export function plan(sizes: Sizes): Estimate[] {
  const { commit, latency, fold, faults, replicas, load, scale } = sizes
  // From accepted to visible, and one settled fold.
  const visible = sizes.pollMs < 5_000 ? 0.05 : 6
  const settle = visible * 2
  const phase = (name: string, asks: string, minutes: number, used: Partial<Usage>): Estimate => {
    const usage = {
      workerRequests: 0,
      objectRequests: 0,
      streamBytes: 0,
      queries: 0,
      scannedBytes: 0,
      ...used,
    }
    const billedScanBytes = Math.max(usage.queries * 10_000_000, usage.scannedBytes)
    return { phase: name, asks, minutes, ...usage, billedScanBytes, usd: cost({ ...usage, billedScanBytes }) }
  }

  const seconds = load.stages.reduce((sum, stage) => sum + stage.seconds, 0) + load.deploySeconds
  const requests =
    load.stages.reduce((sum, stage) => sum + stage.rate * stage.seconds, 0) +
    load.stages[0].rate * load.deploySeconds
  const events =
    load.stages.reduce((sum, stage) => sum + stage.rate * stage.seconds * stage.events, 0) +
    load.stages[0].rate * load.deploySeconds * load.stages[0].events

  const now = Date.now()
  const eventSize = size(eventRow("scale", 1, 1_000, now, scale.eventBytes))
  const personSize = size(identityRows("scale", 1, now)) + size(factRow("scale", 1, now, false))
  const top = scale.steps.at(-1)!
  // Each step runs about eight statements, most of them over whole tables.
  const tables = (step: { events: number; identities: number }) =>
    (step.events * eventSize + step.identities * personSize) * COMPRESSION
  const asked = scale.steps.reduce((sum, step) => sum + 4 * tables(step), 0)
  const scaleBytes = top.events * eventSize + top.identities * personSize

  const objects = latency.perBucket * (latency.idle.length + latency.later.length + latency.regions.length)
  const commitMinutes = (commit.batches * commit.everyMs) / 60_000
  return [
    phase("smoke", "Is it wired together? Can flags reach ingestion?", visible, {
      workerRequests: 20,
      queries: 60,
    }),
    phase("commit", "How soon is an event queryable? Is it there once?", commitMinutes + visible, {
      workerRequests: commit.batches,
      streamBytes: commit.batches * commit.events * 500,
      queries: ((commitMinutes + visible) * 60_000) / sizes.pollMs,
    }),
    phase(
      "latency",
      "What does a sleeping, distant or new object cost a flag?",
      Math.max(...latency.idle) / 60 + 3,
      {
        workerRequests: objects / 20 + 400,
        objectRequests: objects * 3 + 400,
      },
    ),
    phase("queries", "Does Basin SQL accept every statement and agree with SQLite?", 3 * visible + settle, {
      workerRequests: 50,
      queries: 250,
    }),
    phase("fold", "Do many small runs give the same people as one pass?", fold.waves * (visible + settle), {
      workerRequests: fold.users * fold.waves * 2,
      objectRequests: fold.users * fold.waves * 4,
      streamBytes: fold.users * fold.waves * 2_000,
      queries: 300,
    }),
    phase("faults", "Do retries, races and cut connections lose or double anything?", 2 * visible + settle, {
      workerRequests: faults.requests * 8,
      objectRequests: faults.requests * 16,
      streamBytes: faults.requests * 8_000,
      queries: 150,
    }),
    phase("privacy", "How long does an opt-out take, and does anything leak?", 5 + 2 * visible + settle, {
      workerRequests: 800,
      queries: 200,
    }),
    phase(
      "replicas",
      "How fast are flag checks around the world, and how far behind?",
      replicas.quietSeconds / 60 + 5,
      {
        workerRequests: replicas.regions.length * (replicas.people * 3 + replicas.rounds * 300) + 5_000,
        objectRequests: replicas.burst.rate * replicas.burst.seconds * replicas.burst.events * 4,
        streamBytes: replicas.burst.rate * replicas.burst.seconds * replicas.burst.events * 600,
      },
    ),
    phase(
      "load",
      "What breaks at many times the traffic, or during a deployment?",
      seconds / 60 + visible + 3,
      {
        workerRequests: requests,
        objectRequests: events * 1.2,
        streamBytes: events * LOAD_EVENT,
        queries: 100,
        scannedBytes: 100 * events * LOAD_EVENT * COMPRESSION * 0.1,
      },
    ),
    phase(
      "scale",
      "When do scans get expensive, or refused?",
      scale.steps.length * (visible + 4) + scaleBytes / 1e9 / 0.5,
      { workerRequests: 5_000, streamBytes: scaleBytes, queries: 200, scannedBytes: asked },
    ),
    phase(
      "repeats",
      "What does listing repeated events save a report?",
      sizes.pollMs < 5_000 ? 1 : 16 + 3 * visible + settle + 45,
      {
        workerRequests: 200,
        streamBytes: (top.events / 1_000) * eventSize,
        queries: 300,
        // A few narrow columns each time. Payloads are never read.
        scannedBytes: 35 * top.events * 80,
      },
    ),
    phase("later", "An hour and a day idle. The same scale questions after compaction.", 10, {
      workerRequests: 20,
      objectRequests: latency.perBucket * latency.later.length,
      queries: 10,
      scannedBytes: 4 * tables(top),
    }),
  ]
}

export function printPlan(estimates: Estimate[]) {
  const gb = (bytes: number) => (bytes / 1e9).toFixed(1)
  for (const { phase, asks, minutes, streamBytes, billedScanBytes, usd } of estimates)
    console.log(
      `${phase.padEnd(8)} ${String(Math.max(1, Math.round(minutes))).padStart(4)} min  ${gb(streamBytes).padStart(5)} GB in  ${gb(billedScanBytes).padStart(6)} GB scanned  $${usd.toFixed(2)}  ${asks}`,
    )
  const total = estimates.reduce((sum, { usd }) => sum + usd, 0)
  const minutes = estimates.reduce((sum, phase) => sum + phase.minutes, 0)
  console.log(
    `\nAbout ${(minutes / 60).toFixed(1)} hours of running, then "later" after an hour and again after a day.`,
  )
  console.log(
    `About $${total.toFixed(2)} at list price. Monthly allowances, R2 and catalog operations are not counted.`,
  )
}
