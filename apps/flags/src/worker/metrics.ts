import type { Config } from "../core/types.js"
import type { MetricRef, MetricSpec, PublishedMetric } from "../core/metrics.js"
import { metricsFor, type EventRule } from "../core/measurement.js"
import { validateConfig } from "../core/validation.js"
import { check, identifier, object, revision, title } from "./studioSql.js"

const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'"
export const metricKey = (key: string, v: number) => "metric/" + key + "/" + v

export function membership(metric: MetricSpec) {
  check(object(metric), "Supply a metric definition")
  identifier(metric.key)
  title(metric.title)
  check(metric.key.length <= 40 && metric.title.length <= 88, "Use up to 40 key and 88 title characters")
  if (metric.kind === "sql") {
    check(
      metric.engine === undefined || (metric.engine === "iceberg" && metric.report === undefined),
      "Choose one SQL membership source",
    )
    if (metric.report !== undefined) identifier(metric.report)
    check(typeof metric.sql === "string", "Supply a membership query returning user_id")
    return `SELECT DISTINCT user_id FROM (${metric.sql}) AS members WHERE user_id IS NOT NULL AND user_id <> ''`
  }
  check(metric.kind === "people", "Choose people or SQL membership")
  const { rule, windowHours } = metric
  check(Number.isInteger(windowHours) && windowHours >= 1 && windowHours <= 2160, "Use 1–2160 hours")
  check(object(rule) && !("idProperty" in rule || "valueProperty" in rule), "Choose a binary event rule")
  validateConfig({ flags: [], segments: {}, events: { outcome: rule } })
  const clauses = ["user_id <> ''", "event=" + literal(rule.event)]
  if (rule.source !== "either") clauses.push("source=" + literal(rule.source))
  for (const [name, value] of Object.entries(rule.where ?? {})) {
    check(
      /^[A-Za-z0-9_.$-]{1,64}$/.test(name) && !["$set", "$set_once", "$unset"].includes(name),
      "Use a captured top-level property for each filter",
    )
    const path = literal('$."' + name + '"')
    const type = "json_type(properties," + path + ")"
    const expr = "json_extract(properties," + path + ")"
    if (typeof value === "string") clauses.push(type + "='text' AND " + expr + "=" + literal(value))
    else if (typeof value === "number")
      clauses.push(type + " IN ('integer','real') AND " + expr + "=" + value)
    else clauses.push(type + "=" + literal(String(value)))
  }
  const now = "CAST(unixepoch('now','subsec')*1000 AS INTEGER)"
  clauses.push(`timestamp BETWEEN ${now} - ${windowHours * 3600000} AND ${now}`)
  return "SELECT DISTINCT user_id FROM events WHERE " + clauses.join(" AND ")
}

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
