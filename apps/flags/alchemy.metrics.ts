import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Config, Effect } from "effect"
import { readFile } from "node:fs/promises"
import { metric, metricProvider, type MetricDeclaration } from "./src/alchemy.ts"

export const metricsStack = (local: boolean) =>
  Alchemy.Stack(
    local ? "WaystoneMetricsLocal" : "WaystoneMetrics",
    {
      providers: metricProvider(),
      state: local ? Alchemy.localState() : Cloudflare.state(),
    },
    Effect.gen(function* () {
      const origin = yield* Config.String("FLAGSTONE_ORIGIN")
      if (local && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname))
        throw new Error("Local tests require loopback")
      const path = yield* Config.String("WAYSTONE_METRICS")
      const specs: MetricDeclaration[] = yield* Effect.promise(async () =>
        JSON.parse(await readFile(path, "utf8")),
      )
      if (!Array.isArray(specs)) throw new Error("Supply an array of metric declarations")
      return yield* Effect.forEach(specs, (spec) =>
        Effect.gen(function* () {
          const item = yield* metric(spec.environment + "-" + spec.metric.key, origin, spec)
          return { key: item.key, revision: item.revision, models: item.models, queries: item.queries }
        }),
      )
    }),
  )

export default metricsStack(false)
