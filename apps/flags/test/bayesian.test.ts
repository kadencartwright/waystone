import { describe, expect, it } from "vitest"
import { analyze, plan } from "../src/core/stats.ts"
import { validateConfig } from "../src/core/validation.ts"
import type { Config, Experiment } from "../src/core/types.ts"

const variants = [
  { key: "a", value: false, weight: 5000 },
  { key: "b", value: true, weight: 5000 },
]
const study: Experiment = {
  id: "signups",
  control: "a",
  primary: { key: "converted", threshold: 0.02, direction: "increase" },
  inference: "bayesian",
  minPerArm: 100,
  windowHours: 1,
}
const row = (variant: string, n: number, conversions: number, metric = "converted") => ({
  variant,
  n,
  conversions,
  metric,
})
const config = (experiment: Experiment): Config => ({
  segments: {},
  flags: [{ key: "landing", enabled: true, rules: [], variants, fallback: "a", experiment }],
})

describe("Bayesian decisions", () => {
  it("uses a uniform prior and matches analytic rates and probabilities at the boundaries", () => {
    const report = analyze(study, variants, [row("a", 1, 0), row("b", 1, 1)])
    const [base, challenger] = report.arms.map((a) => a.metrics[0])
    expect(report.inference).toBe("bayesian")
    expect(report.arms[1].decision).toBe("collect")
    expect(base.posteriorMean).toBeCloseTo(1 / 3)
    expect(challenger.posteriorMean).toBeCloseTo(2 / 3)
    // Beta(1,2) CDF 1-(1-p)^2. Beta(2,1) CDF p^2.
    expect(base.lower).toBeCloseTo(1 - Math.sqrt(1 - report.alpha / 4), 12)
    expect(challenger.upper).toBeCloseTo(Math.sqrt(1 - report.alpha / 4), 12)
    // Integral of 2p * (1-(1-p)^2) over [0,1].
    expect(challenger.probabilityBetter).toBeCloseTo(5 / 6, 12)
    const decreasing = { ...study, primary: { ...study.primary, direction: "decrease" as const } }
    const reverse = analyze(decreasing, variants, [row("a", 1, 0), row("b", 1, 1)])
    expect(reverse.arms[1].metrics[0].probabilityBetter).toBeCloseTo(1 / 6, 12)
  })

  it("is stable for rare conversions, unequal and billion-scale arms", () => {
    for (const n of [17, 1_000, 1_000_000_000]) {
      const equal = analyze(study, variants, [row("a", n, 1), row("b", n, 1)])
      expect(equal.arms[1].metrics[0].probabilityBetter).toBeCloseTo(0.5, 10)
      const test = analyze(study, variants, [row("a", n, 0), row("b", 2 * n, 0)])
      expect(test.arms[1].metrics[0].probabilityBetter).toBeCloseTo((n + 1) / (3 * n + 2), 10)
      const extreme = analyze(study, variants, [row("a", n, 0), row("b", n, n)])
      expect(extreme.arms[0].metrics[0].upper).toBeCloseTo(-Math.expm1(Math.log(0.0125) / (n + 1)), 12)
      expect(extreme.arms[1].metrics[0].lower).toBeCloseTo(0.0125 ** (1 / (n + 1)), 12)
      const middle = analyze(study, variants, [
        row("a", n, Math.floor(n / 2)),
        row("b", n, Math.floor(n / 2)),
      ])
      expect(middle.arms[1].metrics[0].probabilityBetter).toBeCloseTo(0.5, 10)
    }
  })

  it("keeps minimum samples, mismatch blocks, practical thresholds and guardrails", () => {
    const empty = analyze(study, variants, [])
    expect(empty.arms[1].metrics[0].probabilityBetter).toBeUndefined()
    expect(empty.arms[1].decision).toBe("collect")
    expect(analyze(study, variants, [row("a", 200, 0), row("b", 1000, 900)]).arms[1].decision).toBe("invalid")
    const guardrails = [{ key: "errors", direction: "decrease" as const, threshold: 0.02 }]
    function treatment(gain: number, errors: number) {
      return analyze({ ...study, guardrails }, variants, [
        row("a", 100_000, 10_000),
        row("b", 100_000, 10_000 + gain),
        row("a", 100_000, 10_000, "errors"),
        row("b", 100_000, errors, "errors"),
      ]).arms[1]
    }
    expect(treatment(10_000, 10_000).decision).toBe("ship")
    expect(treatment(10_000, 20_000).decision).toBe("reject")
    expect(treatment(2_000, 10_000).decision).toBe("collect")
    expect(treatment(1_000, 10_000).metrics[0].probabilityBetter).toBeGreaterThan(0.99)
    expect(treatment(1_000, 10_000).decision).toBe("reject")
  })

  it("validates inference methods, supported models, metric slots and catalog references", () => {
    const numeric: Experiment = { ...study, primary: { ...study.primary, aggregation: "sum", max: 10 } }
    expect(() => analyze(numeric, variants, [])).toThrow(/binary/)
    expect(() => validateConfig(config(numeric))).toThrow(/binary/)
    expect(() => validateConfig(config({ ...study, inference: "unknown" as never }))).toThrow(/inference/)
    expect(() => validateConfig(config({ ...study, secondary: [study.primary] }))).toThrow(/Duplicate/)
    expect(() =>
      validateConfig(
        config({
          ...study,
          guardrails: [{ ...study.primary, key: "refunds" }],
          secondary: Array.from({ length: 16 }, (_, i) => ({ ...study.primary, key: "secondary" + i })),
        }),
      ),
    ).toThrow(/17 metrics/)
    expect(() =>
      validateConfig(
        config({
          ...study,
          primary: { ...study.primary, definition: { key: "sales", revision: 0 } },
        }),
      ),
    ).toThrow(/revision/)
  })

  it.each(["bayesian", "sequential"] as const)(
    "secondary metrics do not change %s intervals, traffic or decisions",
    (inference) => {
      const design = { ...study, inference }
      const withExtra = { ...design, secondary: [{ ...study.primary, key: "likes" }] }
      const rows = [row("a", 1000, 100), row("b", 1000, 650)]
      const baseline = analyze(design, variants, rows)
      const extra = analyze(withExtra, variants, [
        ...rows,
        row("a", 1000, 1000, "likes"),
        row("b", 1000, 0, "likes"),
      ])
      expect(extra.arms[1].decision).toBe("ship")
      expect(extra.arms[1].metrics[1]).toMatchObject({ delta: -1, secondary: true })
      expect(extra.arms[1].metrics[0]).toEqual(baseline.arms[1].metrics[0])
      const scenario = { converted: { control: 0.2, treatment: 0.3 } }
      expect(plan(design, variants, scenario)).toEqual(plan(withExtra, variants, scenario))
    },
  )
})
