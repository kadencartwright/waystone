import type { Config } from "@waystone/core/types"
import type { MetricRef, PublishedMetric } from "@waystone/core/metrics"
import { metricsFor, type EventRule } from "@waystone/core/measurement"
import { check, identifier, revision } from "@waystone/core/studioSql"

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
export function verifyPins(kv: SyncKvStorage, pins: Pin[]) {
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
