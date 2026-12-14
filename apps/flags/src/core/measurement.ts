import type { Experiment, Json } from "./types.js"

export type EventRule = {
  event: string
  source: "server" | "browser" | "either"
  where?: Record<string, string | number | boolean | null>
  valueProperty?: string
  idProperty?: string
}

export type Measurement = {
  exposure: string
  outcomes: Record<string, string>
  // Trusted outcomes can arrive after the event-time window. The report waits too.
  latenessMinutes?: number
}

export const matches = (rule: EventRule, name: string, properties: Record<string, Json>, source: string) =>
  rule.event === name &&
  (rule.source === source || rule.source === "either") &&
  Object.entries(rule.where ?? {}).every(
    ([key, value]) => Object.hasOwn(properties, key) && properties[key] === value,
  )

export const metricsFor = (e: Experiment) => [e.primary, ...(e.guardrails ?? [])]
export const isNumeric = (m: Experiment["primary"]) => m.aggregation === "sum" || m.aggregation === "average"

export function bindings(e: Experiment, catalog: Record<string, EventRule>) {
  if (!e.measurement) return undefined
  const { exposure, outcomes } = e.measurement
  return { exposure: catalog[exposure], outcomes: metricsFor(e).map((m) => catalog[outcomes[m.key]]) }
}
