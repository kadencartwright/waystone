import type { Decision, Experiment } from "./internal/types.ts"
import { reconcile } from "./internal/reconcile.ts"
export * from "./internal/measurement.ts"
export * from "./internal/stats.ts"
export * from "./internal/posterior.ts"

export type RenderedDecision = Decision & {
  version: number
  verifiedVersion: number
  renderedVariant: string
  provider?: "flagstone" | "flagship"
}
export const Exposure = {
  /** verifiedVersion comes from the server's release lookup, never the client. */
  rendered(d: RenderedDecision, viewId: string) {
    if (
      !viewId.trim() ||
      !d.rule ||
      !d.experiment ||
      !d.unit ||
      d.provider === "flagship" ||
      !Number.isSafeInteger(d.version) ||
      d.version < 1 ||
      d.version !== d.verifiedVersion ||
      d.variant !== d.renderedVariant
    )
      return undefined
    return {
      experiment: d.experiment,
      unit: d.unit,
      variant: d.variant,
      version: d.version,
      viewId,
      enrollmentKey: JSON.stringify([d.experiment, d.unit]),
    }
  },
}

export type Window = { activation?: number; outcome: number; grace: number }
export type Enrollment = { unit: string; first: number; activated?: number; converted?: string }
export type Observation = {
  kind: "activation" | "outcome" | "merge"
  id: string
  at: number
  received: number
}
export function maturity(w: Window, e: Enrollment, now: number) {
  const waiting = w.activation !== undefined && e.activated === undefined
  const cutoff = (e.activated ?? e.first) + (waiting ? w.activation! : w.outcome) + w.grace
  return {
    cutoff,
    state: waiting ? (now >= cutoff ? "expired" : "waiting") : now >= cutoff ? "mature" : "pending",
  }
}
export function observe(w: Window, e: Enrollment, event: Observation): Enrollment {
  if (event.kind === "merge" || !event.id || event.at > event.received) return e
  const activation = event.kind === "activation"
  if (activation ? w.activation === undefined || e.activated !== undefined : e.converted !== undefined)
    return e
  const start = activation || w.activation === undefined ? e.first : e.activated
  if (start === undefined || event.at < start) return e
  const end = start + (activation ? w.activation! : w.outcome)
  if (event.at >= end || event.received >= end + w.grace) return e
  return activation ? { ...e, activated: event.at } : { ...e, converted: event.id }
}
export const Study = {
  define: <T extends Experiment>(study: T) => study,
  /** All durations are milliseconds. Event time and receipt time are half-open. */
  window(w: Window) {
    for (const n of [w.activation ?? 1, w.outcome, w.grace + 1])
      if (!Number.isSafeInteger(n) || n < 1) throw Error("Invalid study window")
    return Object.freeze({ ...w })
  },
  fromExperiment(e: Experiment): Window {
    const outcome = e.windowHours * 3600000
    return {
      outcome,
      grace: (e.measurement?.latenessMinutes ?? 0) * 60000,
      ...(e.measurement?.activation && { activation: outcome }),
    }
  },
  observe,
  maturity,
  reconcile,
}

/** SQL for the same half-open intervals on a D1 enrollment aliased as e. */
export function observationWindow(w: Window, activation: boolean, at: number) {
  const start = w.activation !== undefined && !activation ? "e.activated_ms" : "e.first_ms"
  const duration = activation ? w.activation : w.outcome
  if (duration === undefined) throw Error("No activation window")
  return {
    eligibility: `${start}<=? AND ?<${start}+? AND unixepoch('subsec')*1000<${start}+?`,
    params: [at, at, duration, duration + w.grace],
  }
}
