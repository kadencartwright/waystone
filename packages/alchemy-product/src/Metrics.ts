import { membership } from "./internal/membership.ts"
import { metricQueries, metricBinding } from "./internal/metrics.ts"
import type { Config } from "./internal/types.ts"
import type { MetricRef, MetricSpec, PublishedMetric } from "./internal/metrics.ts"
import { metricsFor, type EventRule } from "./internal/measurement.ts"
import { check, identifier, revision } from "./internal/studioSql.ts"

export const metricKey = (key: string, v: number) => "metric/" + key + "/" + v

export type Pin = MetricRef & { rule?: EventRule; windowHours: number }
export function measurementPins(config: Config) {
  const pins: Pin[] = []
  for (const flag of config.flags) {
    const e = flag.experiment
    if (!e) continue
    for (const metric of metricsFor(e)) {
      if (!metric.definition) continue
      const event = e.measurement?.outcomes[metric.key]
      pins.push({
        ...metric.definition,
        rule: event ? config.events?.[event] : undefined,
        windowHours: e.windowHours,
      })
    }
  }
  return pins
}
const canonical = (x: EventRule) =>
  JSON.stringify([
    x.event,
    x.source,
    Object.entries(x.where ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ])
export function verifyPins(kv: { get<T>(key: string): T | undefined }, pins: Pin[]) {
  for (const pin of pins) {
    identifier(pin.key)
    revision(pin.revision)
    const saved = kv.get<PublishedMetric>(metricKey(pin.key, pin.revision))
    check(
      saved?.kind === "people" &&
        pin.windowHours === saved.windowHours &&
        pin.rule &&
        !pin.rule.valueProperty &&
        !pin.rule.idProperty &&
        canonical(saved.rule) === canonical(pin.rule),
      "The event and window must match the pinned metric revision",
      409,
    )
  }
  return { ok: true }
}

export * from "./internal/metrics.ts"
export * from "./MetricContract.ts"
export { membership }
export function metricSql(spec: MetricSpec) {
  const members = membership(spec)
  return { members, count: "SELECT count(*) AS value FROM (" + members + ") AS people" }
}

export const Metric = {
  people(
    input:
      | string
      | { name: string; source: "browser" | "server" }
      | Omit<EventRule, "idProperty" | "valueProperty">,
    options: { revision: number; within: number; key?: string; title?: string },
  ) {
    const rule =
      typeof input === "string"
        ? { event: input, source: "server" as const }
        : "name" in input
          ? { event: input.name, source: input.source }
          : structuredClone(input)
    revision(options.revision)
    const key = options.key ?? rule.event
    const spec = {
      kind: "people" as const,
      key,
      title: options.title ?? key,
      rule,
      windowHours: options.within,
    }
    const queries = metricSql(spec)
    const definition = { key, revision: options.revision }
    return {
      spec,
      definition,
      queries: metricQueries(definition),
      ...queries,
      binding: metricBinding({ ...spec, ...definition }),
    }
  },
}
