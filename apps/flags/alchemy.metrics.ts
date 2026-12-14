import { deploymentState } from "@waystone/infra/state"
import * as Alchemy from "alchemy"
import { Effect } from "effect"
import {
  declarationError,
  readDeclaration,
  metric,
  metricProvider,
  type MetricDeclaration,
} from "@waystone/infra/management"

export const metricsStack = (local: boolean) =>
  Alchemy.Stack(
    local ? "WaystoneMetricsLocal" : "WaystoneMetrics",
    {
      providers: metricProvider(),
      state: local ? Alchemy.localState() : deploymentState(),
    },
    Effect.gen(function* () {
      const { origin, input } = yield* readDeclaration(local, "WAYSTONE_METRICS")
      if (!Array.isArray(input))
        return yield* Effect.fail(declarationError("Supply an array of metric declarations"))
      return yield* Effect.forEach(input, (spec: MetricDeclaration) =>
        Effect.gen(function* () {
          if (!spec?.metric) return yield* Effect.fail(declarationError("Supply a metric definition"))
          const item = yield* metric(spec.environment + "-" + spec.metric.key, origin, spec)
          return { key: item.key, revision: item.revision, models: item.models, queries: item.queries }
        }),
      )
    }),
  )

export default metricsStack(false)
