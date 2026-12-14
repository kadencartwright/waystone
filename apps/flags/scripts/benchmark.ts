import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { local } from "./local.ts"
import { sampleContext, sampleConfig } from "@waystone/core/sample"
import { createClient } from "@waystone/server"

const admin = "benchmark-only".repeat(4)
const runtime = await local({ admin, secret: "benchmark-secret".repeat(3) })
try {
  const origin = (await runtime.ready).origin
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const base = origin + "/v1/bench/"
  const publish = await fetch(base + "config", {
    method: "PUT",
    headers,
    body: JSON.stringify({ version: 0, config: sampleConfig, message: "Benchmark" }),
  })
  assert.equal(publish.status, 200)
  const { key } = (await (await fetch(base + "key", { headers })).json()) as { key: string }
  const sdk = createClient({ origin, key, environment: "bench" })
  await sdk.refresh()
  const durations: number[] = []
  const iterations = 1000
  for (let i = -50; i < iterations; i++) {
    const context = { ...sampleContext, id: "user-" + i }
    const start = performance.now()
    const remote = await sdk.evaluate(context)
    if (i >= 0) durations.push(performance.now() - start)
    assert.deepEqual(remote, sdk.local(context))
  }
  durations.sort((a, b) => a - b)
  const repetitions = 50000
  const cpu = process.cpuUsage()
  let compact = 0
  for (let i = 0; i < repetitions; i++) {
    const result = sdk.local({ ...sampleContext, id: "user-" + i })
    if (result.decisions["search-layout"].variant === "compact") compact++
  }
  const usage = process.cpuUsage(cpu)
  console.log(
    JSON.stringify(
      {
        node: process.version,
        flags: sampleConfig.flags.length,
        localSdk: {
          repetitions,
          cpuMicrosecondsPerContext: (usage.user + usage.system) / repetitions,
          compactShare: compact / repetitions,
        },
        loopbackWorker: {
          sequentialRequests: iterations,
          p50WallMs: durations[499],
          p95WallMs: durations[949],
          p99WallMs: durations[989],
        },
        scope:
          "Single machine, sample release, warm isolate. These timings do not measure production Worker CPU or capacity.",
      },
      null,
      2,
    ),
  )
} finally {
  await runtime.dispose()
}
