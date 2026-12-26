import type { Report } from "./stats.ts"
import type { Experiment } from "./types.ts"
type Snapshot = { experiment?: Experiment; pending?: number; report: Report }
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
const sorted = (v: unknown) =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  )
export function reconcile({ experiment, pending, report }: Snapshot, reference: Snapshot | Report) {
  const native = "report" in reference ? reference : { report: reference }
  const expected = native.report
  const message = "Native report does not match this study or report shape"
  if (native.experiment !== undefined) check(sorted(native.experiment) === sorted(experiment), message)
  check(
    expected?.control === report.control &&
      Array.isArray(expected.arms) &&
      expected.arms.length === report.arms.length,
    message,
  )
  const differences: {
    field: string
    shadow: number
    native: number
    delta: number
    variant?: string
    metric?: string
  }[] = []
  function compareField(
    scope: { variant?: string; metric?: string },
    field: string,
    actual: number,
    reference: number,
  ) {
    check(
      [actual, reference].every((n) =>
        field === "sum" ? Number.isFinite(n) : Number.isSafeInteger(n) && n >= 0,
      ),
      message,
    )
    const delta = actual - reference
    if (field === "sum" && Math.abs(delta) <= 1e-12 * Math.max(1, Math.abs(actual), Math.abs(reference)))
      return
    if (delta !== 0) differences.push({ ...scope, field, shadow: actual, native: reference, delta })
  }
  compareField({}, "total", report.total, expected.total)
  if (native.pending !== undefined) compareField({}, "pending", pending!, native.pending)
  if (report.activations) {
    for (const actual of report.activations) {
      const ref = expected.activations?.find((a) => a.variant === actual.variant)
      check(ref, message)
      for (const field of ["exposed", "activated", "waiting", "expired"] as const)
        compareField({ variant: actual.variant }, field, actual[field], ref[field])
    }
  }
  for (const arm of report.arms) {
    const ref = expected.arms.find((a) => a.variant === arm.variant)
    check(ref && Array.isArray(ref.metrics) && ref.metrics.length === arm.metrics.length, message)
    compareField({ variant: arm.variant }, "n", arm.n, ref.n)
    for (const m of arm.metrics) {
      const count = ref.metrics.find((v) => v.metric === m.metric)
      check(count, message)
      for (const field of "sum" in m ? ["sum", "events", "clipped"] : ["conversions"]) {
        compareField(
          { variant: arm.variant, metric: m.metric },
          field,
          Reflect.get(m, field),
          Reflect.get(count, field),
        )
      }
    }
  }
  return { countsMatch: !differences.length, comparedPending: native.pending !== undefined, differences }
}
