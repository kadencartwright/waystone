import type { Experiment, Metric, NumericMetric, Variant } from "./types.ts"
import { gatesFor, metricsFor } from "./measurement.ts"
import { posterior, probabilityBetter, type Posterior } from "./posterior.ts"
import { validateMetric } from "./validation.ts"

type BinaryCounts = { conversions: number }
type NumericCounts = { sum: number; events: number; clipped: number }
export type StatRow = { variant: string; metric: string; n: number } & (BinaryCounts | NumericCounts)

type Estimate =
  | (BinaryCounts & { rate: number | null })
  | (NumericCounts & { aggregation: NumericMetric["aggregation"]; mean: number | null })

export type MetricResult = Estimate & {
  metric: string
  secondary?: boolean
  posteriorMean?: number
  probabilityBetter?: number
  probabilityPractical?: number
  lower: number
  upper: number
  delta: number | null
  deltaLower: number
  deltaUpper: number
}

export type Arm = {
  variant: string
  n: number
  expected: number
  decision: "control" | "collect" | "ship" | "reject" | "invalid"
  reasons: string[]
  metrics: MetricResult[]
}

export type Report = {
  inference: NonNullable<Experiment["inference"]>
  control: string
  total: number
  alpha: number
  srm: { pValue: number; mismatch: boolean }
  arms: Arm[]
  activations?: { variant: string; exposed: number; activated: number; waiting: number; expired: number }[]
}

const alpha = 0.05
const mismatchLevel = 0.001

// log(n!) - n log(n) + n. Keep this small remainder separate to avoid
// subtracting nearly equal log-factorials for large, balanced experiments.
function remainder(n: number): number {
  if (n === 0) return 0
  if (n < 10) {
    let factorial = 1
    for (let i = 2; i <= n; i++) factorial *= i
    return Math.log(factorial) - n * Math.log(n) + n
  }
  const t = 1 / (n * n)
  const correction = 1 / 12 + t * (-1 / 360 + t * (1 / 1260 + t * (-1 / 1680 + t / 1188)))
  return 0.5 * Math.log(2 * Math.PI * n) + correction / n
}

// Log likelihood ratio of a uniform Dirichlet mixture against the MLE.
// The mixture probability of this sequence is (k-1)! prod x_i! / (n+k-1)!.
function logMixtureAtMLE(counts: number[], n: number): number {
  let ratio = -remainder(n)
  for (const [i, count] of counts.entries()) {
    ratio += remainder(count)
    if (i > 0) ratio += Math.log(i / (n + i))
  }
  return ratio
}

// Invert the beta(1,1) mixture likelihood ratio against each candidate
// rate. Its log is convex with a minimum at the observed rate.
function interval(x: number, n: number, error: number) {
  if (n === 0) return { rate: null, lower: 0, upper: 1 }
  const rate = x / n
  const failures = n - x
  const cutoff = -Math.log(error) - logMixtureAtMLE([x, failures], n)
  function boundary(outside: number) {
    let inside = rate
    for (let i = 0; i < 64; i++) {
      const q = (outside + inside) / 2
      if (q === outside || q === inside) break
      const distance =
        (x ? -x * Math.log1p((q - rate) / rate) : 0) +
        (failures ? -failures * Math.log1p((rate - q) / (failures / n)) : 0)
      if (distance >= cutoff) outside = q
      else inside = q
    }
    return outside
  }
  return { rate, lower: boundary(0), upper: boundary(1) }
}

// The normal mixture of Hoeffding processes is valid for every bounded
// distribution. In [0,1] units take v = n/4 and mixing precision rho = 1/4.
function numericRadius(n: number, error: number) {
  return Math.sqrt((n + 1) * Math.log((n + 1) / (error * error))) / (2 * n)
}

function numeric(metric: Metric): metric is NumericMetric {
  return metric.aggregation === "sum" || metric.aggregation === "average"
}

function bounds(metric: Metric) {
  return numeric(metric) ? { min: metric.min ?? 0, max: metric.max } : { min: 0, max: 1 }
}

function estimate(metric: Metric, row: StatRow | undefined, error: number) {
  const n = row?.n ?? 0
  if (!numeric(metric)) {
    if (row && !("conversions" in row)) throw new Error("Expected binary counts")
    const conversions = row?.conversions ?? 0
    if (!Number.isSafeInteger(conversions) || conversions < 0 || conversions > n)
      throw new Error("Invalid experiment counts")
    return { conversions, ...interval(conversions, n, error) }
  }
  if (row && !("sum" in row)) throw new Error("Expected numeric counts")
  const { sum, events, clipped } = row ?? { sum: 0, events: 0, clipped: 0 }
  const { min, max } = bounds(metric)
  // D1's floating-point total may differ slightly from an exact boundary.
  const nonempty = Math.min(n, events)
  const tolerance = nonempty * (max - min) * 1e-12
  if (
    !Number.isSafeInteger(events) ||
    events < 0 ||
    (n === 0 && events > 0) ||
    !Number.isSafeInteger(clipped) ||
    clipped < 0 ||
    clipped > nonempty ||
    !Number.isFinite(sum) ||
    sum < min * nonempty - tolerance ||
    sum > max * nonempty + tolerance
  )
    throw new Error("Invalid numeric experiment counts")
  const mean = n ? Math.min(max, Math.max(min, sum / n)) : null
  const radius = n ? (max - min) * numericRadius(n, error) : max - min
  return {
    aggregation: metric.aggregation,
    sum,
    events,
    clipped,
    mean,
    lower: mean === null ? min : Math.max(min, mean - radius),
    upper: mean === null ? max : Math.min(max, mean + radius),
  }
}

const point = (estimate: Estimate) => ("rate" in estimate ? estimate.rate : estimate.mean)

function design(experiment: Experiment, variants: Variant[]) {
  const metrics = metricsFor(experiment)
  const gates = gatesFor(experiment)
  const controlIndex = variants.findIndex((v) => v.key === experiment.control)
  for (const metric of metrics) validateMetric(metric)
  if (experiment.inference !== undefined && !["sequential", "bayesian"].includes(experiment.inference))
    throw Error("Unknown inference method")
  if (experiment.inference === "bayesian" && metrics.some(numeric))
    throw Error("Bayesian inference requires binary metrics")
  if (
    !Number.isSafeInteger(experiment.minPerArm) ||
    experiment.minPerArm < 1 ||
    variants.length < 2 ||
    controlIndex < 0 ||
    new Set(variants.map((v) => v.key)).size !== variants.length ||
    new Set(metrics.map((m) => m.key)).size !== metrics.length ||
    variants.some((v) => !Number.isInteger(v.weight) || v.weight <= 0) ||
    variants.reduce((s, v) => s + v.weight, 0) !== 10_000
  )
    throw new Error("Invalid experiment design")
  return { metrics, gates, controlIndex, cells: variants.length * gates.length }
}

function groupRows(rows: StatRow[], variants: Variant[], metrics: Metric[]) {
  const groups = new Map(variants.map((v) => [v.key, new Map<string, StatRow>()]))
  for (const row of rows) {
    const group = groups.get(row.variant)
    if (!group || !metrics.some((m) => m.key === row.metric) || group.has(row.metric))
      throw new Error("Unknown or repeated experiment cell")
    if (!Number.isSafeInteger(row.n) || row.n < 0) throw new Error("Invalid experiment counts")
    group.set(row.metric, row)
  }
  return Array.from(groups.values(), (group) => {
    const n = group.size ? group.get(metrics[0].key)?.n : 0
    if (n === undefined) throw new Error("Missing primary metric")
    const cells = metrics.map((m) => {
      const row = group.get(m.key)
      if (group.size && row?.n !== n) throw new Error("Missing metric or inconsistent denominator")
      return row
    })
    return { n, cells }
  })
}

function target(metric: Metric, index: number) {
  return index === 0 ? metric.threshold : -metric.threshold
}

function decide(arm: Arm, controlN: number, minPerArm: number, mismatch: boolean, metrics: Metric[]) {
  if (mismatch) {
    arm.decision = "invalid"
    arm.reasons.push("Sample ratio mismatch. Investigate assignment and exposure logging.")
    return
  }
  if (Math.min(arm.n, controlN) < minPerArm) {
    arm.reasons.push(`Need ${minPerArm} mature units in both this arm and control.`)
    return
  }
  arm.decision = "ship"
  for (const [i, metric] of metrics.entries()) {
    const { deltaLower, deltaUpper } = arm.metrics[i]
    const lower = metric.direction === "increase" ? deltaLower : -deltaUpper
    const upper = metric.direction === "increase" ? deltaUpper : -deltaLower
    const limit = target(metric, i)
    if (upper < limit) {
      arm.decision = "reject"
      arm.reasons.push(
        i === 0 ? `${metric.key} falls short of the target.` : `${metric.key} exceeds the harm limit.`,
      )
    } else if (lower <= limit) {
      if (arm.decision !== "reject") arm.decision = "collect"
      arm.reasons.push(`${metric.key} is inconclusive.`)
    }
  }
  if (arm.decision === "ship") arm.reasons.push("Primary target and all guardrails cleared.")
}

/** Rows count unique units whose entire attribution window has elapsed. */
export function analyze(
  experiment: Experiment,
  variants: Variant[],
  rows: StatRow[],
  previousMismatch = false,
): Report {
  const inference = experiment.inference ?? "sequential"
  const { metrics, gates, controlIndex, cells } = design(experiment, variants)
  const groups = groupRows(rows, variants, metrics)
  const counts = groups.map((g) => g.n)
  const total = counts.reduce((a, b) => a + b, 0)
  if (!Number.isSafeInteger(total)) throw new Error("Invalid total enrollment")

  // Inverse current e-value, capped at one. This requires no look history.
  const expected = variants.map((v) => total * (v.weight / 10_000))
  const logEvidence = counts.reduce(
    (sum, count, i) => (count ? sum - count * Math.log1p((expected[i] - count) / count) : sum),
    logMixtureAtMLE(counts, total),
  )
  const pValue = Math.exp(-Math.max(0, logEvidence))
  const mismatch = previousMismatch || pValue <= mismatchLevel

  const estimates = groups.map((group) =>
    group.cells.map((row, i): { value: Estimate & { lower: number; upper: number }; model?: Posterior } => {
      // Descriptive cells get separate intervals and never dilute decision evidence.
      const error = i < gates.length ? alpha / cells : alpha / variants.length
      const value = estimate(metrics[i], row, error)
      if (inference === "bayesian" && group.n && "conversions" in value) {
        const x = value.conversions
        const model = posterior(x, group.n, logMixtureAtMLE([x, group.n - x], group.n))
        return {
          value: { ...value, lower: model.quantile(error / 2), upper: model.quantile(1 - error / 2) },
          model,
        }
      }
      return { value }
    }),
  )
  const arms = variants.map(({ key }, index): Arm => {
    const isControl = index === controlIndex
    const { n } = groups[index]
    const arm: Arm = {
      variant: key,
      n,
      expected: expected[index],
      decision: isControl ? "control" : "collect",
      reasons: [],
      metrics: metrics.map(({ key }, i) => {
        const { value: estimate, model } = estimates[index][i]
        const { value: base, model: referenceModel } = estimates[controlIndex][i]
        const value = point(estimate)
        const reference = point(base)
        return {
          metric: key,
          ...(i >= gates.length && { secondary: true }),
          ...(model && { posteriorMean: model.mean }),
          ...(model &&
            referenceModel &&
            !isControl && {
              probabilityPractical: probabilityBetter(
                model,
                referenceModel,
                metrics[i].direction,
                metrics[i].threshold,
              ),
              probabilityBetter: probabilityBetter(model, referenceModel, metrics[i].direction),
            }),
          ...estimate,
          delta: value === null || reference === null ? null : value - reference,
          deltaLower: isControl ? 0 : estimate.lower - base.upper,
          deltaUpper: isControl ? 0 : estimate.upper - base.lower,
        }
      }),
    }
    if (!isControl) decide(arm, counts[controlIndex], experiment.minPerArm, mismatch, gates)
    return arm
  })
  return { inference, control: experiment.control, total, alpha, srm: { pValue, mismatch }, arms }
}

/** Conservative per-arm design bound for the decision gates, conditional on
 * mature counts and valid allocation. Assume the same scenario for each challenger. */
export function plan(
  experiment: Experiment,
  variants: Variant[],
  rates: Record<string, { control: number; treatment: number }>,
  power = 0.8,
): { perArm: number; total: number; power: number } | null {
  if (!(power > 0 && power < 1) || !Number.isFinite(power)) throw new Error("Invalid power")
  const { gates: metrics, cells } = design(experiment, variants)
  const margins = metrics.map((metric, i) => {
    const scenario = rates[metric.key]
    const { min, max } = bounds(metric)
    if (
      !scenario ||
      ![scenario.control, scenario.treatment].every((x) => Number.isFinite(x) && x >= min && x <= max)
    )
      throw new Error(`Expected control and treatment values in [${min}, ${max}] for ${metric.key}`)
    const delta = scenario.treatment - scenario.control
    return ((metric.direction === "increase" ? delta : -delta) - target(metric, i)) / (max - min)
  })
  if (margins.some((m) => m <= 0)) return null
  const smallest = Math.min(...variants.map((v) => v.weight))
  // Normalize each margin to its own range. The confidence radius depends on the outcome type.
  const enough = (n: number) => {
    const sampling = Math.sqrt(Math.log(cells / (1 - power)) / (2 * n))
    // Beta(x+1,n-x+1) tails equal binomial tails with n+1 trials. Apply
    // Hoeffding to each, reserving half of the cell budget per tail.
    const binary =
      experiment.inference === "bayesian"
        ? Math.sqrt(Math.log((2 * cells) / alpha) / (2 * (n + 1)))
        : Math.sqrt(Math.log(((n + 1) * cells) / alpha) / (2 * n))
    const bounded = numericRadius(n, alpha / cells)
    return margins.every((margin, i) => 2 * (sampling + (numeric(metrics[i]) ? bounded : binary)) < margin)
  }
  let lo = experiment.minPerArm - 1
  let hi = Math.floor(Number.MAX_SAFE_INTEGER / 10_000) * smallest
  if (lo >= hi || !enough(hi)) return null
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (enough(mid)) hi = mid
    else lo = mid
  }
  const total = Math.floor(hi / smallest) * 10_000 + Math.ceil(((hi % smallest) * 10_000) / smallest)
  return { perArm: hi, total, power }
}
