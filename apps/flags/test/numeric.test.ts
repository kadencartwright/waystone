import { describe, expect, it } from "vitest"
import { analyze, plan, type StatRow } from "../src/core/stats.ts"
import { validateConfig } from "../src/core/engine.ts"
import type { Experiment, Metric, NumericMetric, Variant } from "../src/core/types.ts"

const variants: Variant[] = [
  { key: "base", value: "base", weight: 5000 },
  { key: "alt", value: "alt", weight: 5000 },
]
const revenue: NumericMetric = {
  key: "revenue",
  direction: "increase",
  aggregation: "sum",
  threshold: 2,
  max: 100,
  currency: "USD",
}
const latency: NumericMetric = {
  key: "latency",
  direction: "decrease",
  aggregation: "average",
  threshold: 50,
  max: 1000,
}
const experiment: Experiment = {
  id: "revenue-v1",
  control: "base",
  minPerArm: 50,
  windowHours: 24,
  primary: revenue,
}
const metricRow = (variant: string, sum: number, n = 100, metric = "revenue"): StatRow => ({
  variant,
  n,
  metric,
  sum,
  events: n,
  clipped: 0,
})

describe("Numeric design validation", () => {
  function withMetric(primary: unknown) {
    return validateConfig({
      segments: {},
      flags: [
        {
          key: "offer",
          enabled: true,
          variants,
          rules: [],
          fallback: "base",
          experiment: { ...experiment, primary },
        },
      ],
    })
  }
  it("allows a prespecified range containing zero and checks the native-unit threshold", () => {
    expect(() => withMetric({ ...revenue, min: -20, threshold: 120 })).not.toThrow()
    expect(() => withMetric({ ...latency, min: -20, max: 0, threshold: 20 })).not.toThrow()
    expect(() =>
      withMetric({ key: "signup", direction: "increase", threshold: 0.02, aggregation: "binary" }),
    ).not.toThrow()
    for (const patch of [
      { aggregation: "binary" },
      { aggregation: "count" },
      { min: 1 },
      { min: null },
      { min: -2e12 },
      { max: 0 },
      { max: -1 },
      { max: 2e12 },
      { threshold: -1 },
      { threshold: 101 },
      { currency: "usd" },
      { currency: "dollar" },
    ])
      expect(() => withMetric({ ...revenue, ...patch })).toThrow()
    const { max: _, ...noMax } = revenue
    expect(() => withMetric(noMax)).toThrow()
  })

  it("rejects numeric aggregates inconsistent with their bounds, clip counts or event counts", () => {
    const good = metricRow("base", 1000)
    for (const patch of [
      { sum: 10001 },
      { sum: -1 },
      { sum: Infinity },
      { events: 9 },
      { events: -1 },
      { events: 0.5 },
      { events: 10, clipped: 11 },
      { clipped: 101 },
      { clipped: NaN },
      { n: 0, sum: 0 },
    ])
      expect(() => analyze(experiment, variants, [{ ...good, ...patch }])).toThrow()
    expect(() =>
      analyze(experiment, variants, [{ variant: "base", metric: "revenue", conversions: 1, n: 5 }]),
    ).toThrow()
    const binary: Metric = { key: "revenue", direction: "increase", threshold: 0.01 }
    expect(() => analyze({ ...experiment, primary: binary }, variants, [good])).toThrow()
  })
})

describe("Anytime-valid mean comparisons", () => {
  it("uses both bounds and the arm/metric error budget in the normal-mixture sequence", () => {
    const report = analyze({ ...experiment, primary: { ...revenue, min: -40 } }, variants, [
      metricRow("base", 3000),
    ])
    const [a, b] = report.arms.map((arm) => arm.metrics[0])
    expect(b).toMatchObject({ mean: null, lower: -40, upper: 100, delta: null })
    expect(a).toMatchObject({ aggregation: "sum", mean: 30, sum: 3000, events: 100, clipped: 0 })
    // At each interior endpoint, the mixture e-value equals the inverse cell error rate.
    for (const p of [a.lower, a.upper]) {
      const s = (100 * (30 - p)) / 140
      const e = Math.exp((2 * s * s) / 101) / Math.sqrt(101)
      expect(e).toBeCloseTo(2 / report.alpha, 10)
    }
    const guarded = analyze({ ...experiment, guardrails: [latency] }, variants, [
      metricRow("base", 3000),
      metricRow("base", 10000, 100, "latency"),
    ])
    expect(guarded.arms[0].metrics[0].upper).toBeGreaterThan(
      analyze(experiment, variants, [metricRow("base", 3000)]).arms[0].metrics[0].upper,
    )
  })

  it("bounds repeated crossing probability for a highly discrete, skewed numeric outcome", () => {
    // Exact propagation of probability of no crossing for a rare $100 purchase.
    const p = 0.08
    let alive = [1]
    for (let n = 1; n <= 100; n++) {
      alive = Array.from({ length: n + 1 }, (_, x) => {
        const cell = analyze(experiment, variants, [metricRow("base", x * 100, n)]).arms[0].metrics[0]
        if (p * 100 < cell.lower || p * 100 > cell.upper) return 0
        return (alive[x - 1] ?? 0) * p + (alive[x] ?? 0) * (1 - p)
      })
    }
    const crossed = 1 - alive.reduce((a, b) => a + b, 0)
    expect(crossed).toBeGreaterThan(0)
    expect(crossed).toBeLessThan(analyze(experiment, variants, []).alpha / variants.length)
  })

  it("uses native-unit differences and guardrails for multiple challengers", () => {
    const three = [
      { ...variants[0], weight: 4000 },
      { ...variants[1], weight: 3000 },
      { key: "third", weight: 3000, value: 3 },
    ]
    const rows = (v: string, n: number, amount: number, ms: number) => [
      metricRow(v, amount * n, n),
      metricRow(v, ms * n, n, "latency"),
      { variant: v, n, metric: "signup", conversions: n / 2 },
    ]
    const report = analyze(
      { ...experiment, guardrails: [latency, { key: "signup", direction: "increase", threshold: 0.1 }] },
      three,
      [...rows("base", 40000, 10, 120), ...rows("alt", 30000, 30, 130), ...rows("third", 30000, 36, 210)],
    )
    expect(report.arms.map((a) => a.decision)).toEqual(["control", "ship", "reject"])
    expect(report.arms[1].metrics[0].delta).toBe(20)
    expect(report.arms[2].reasons.join()).toContain("latency")
    expect(analyze(experiment, variants, [metricRow("alt", 100, 1)]).arms[1].decision).toBe("collect")
  })

  it("plans in native units and handles wider caps, binary metrics and mixed ranges", () => {
    const assumptions = { revenue: { control: 10, treatment: 40 }, latency: { control: 200, treatment: 180 } }
    const baseline = plan(experiment, variants, assumptions)!
    const wider = plan({ ...experiment, primary: { ...revenue, max: 200 } }, variants, assumptions)!
    const guarded = plan({ ...experiment, guardrails: [latency] }, variants, assumptions)!
    expect(wider.perArm).toBeGreaterThan(baseline.perArm)
    expect(guarded.perArm).toBeGreaterThan(wider.perArm)
    // Same design expressed in cents.
    expect(
      plan({ ...experiment, primary: { ...revenue, max: 10000, threshold: 200 } }, variants, {
        revenue: { control: 1000, treatment: 4000 },
      }),
    ).toEqual(baseline)
    expect(plan(experiment, variants, { revenue: { control: 10, treatment: 12 } })).toBeNull()
    expect(() => plan(experiment, variants, { revenue: { control: 10, treatment: 110 } })).toThrow()
  })
})
