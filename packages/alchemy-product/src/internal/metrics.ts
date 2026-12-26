import type { EventRule } from "./measurement.ts"

export type MetricRef = { key: string; revision: number }
export type MetricSpec = { key: string; title: string } & (
  | { kind: "people"; rule: Omit<EventRule, "idProperty" | "valueProperty">; windowHours: number }
  | { kind: "sql"; sql: string; report?: string; engine?: "iceberg" }
)
export type PublishedMetric = MetricSpec & MetricRef & { createdAt: number; models: Record<string, number> }

/** The server creates these queries in the same transaction as the metric. */
export function metricQueries({ key, revision }: MetricRef) {
  return {
    count: { name: "metric_" + key, version: revision },
    members: { name: "members_" + key, version: revision },
  }
}

export function metricBinding(metric: MetricSpec & MetricRef) {
  if (metric.kind !== "people") throw Error("Use a SQL metric for analysis or audience eligibility")
  const { key, revision, rule, windowHours } = metric
  return { definition: { key, revision }, ref: key + "_v" + revision, rule, windowHours }
}
