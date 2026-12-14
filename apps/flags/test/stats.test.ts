import { describe, expect, it } from "vitest"
import { analyze, plan, type StatRow } from "../src/core/stats.ts"
import type { Experiment, Variant } from "../src/core/types.ts"

const variants: Variant[] = [
  { key: "original", weight: 5_000, value: false },
  { key: "new", weight: 5_000, value: true },
]
const test: Experiment = {
  id: "checkout",
  control: "original",
  primary: { key: "buy", direction: "increase", threshold: 0.02 },
  windowHours: 24,
  minPerArm: 100,
}
const guarded: Experiment = {
  ...test,
  guardrails: [{ key: "refund", direction: "decrease", threshold: 0.02 }],
}

const row = (variant: string, n: number, conversions: number, metric = "buy"): StatRow => ({
  variant,
  n,
  conversions,
  metric,
})

describe("beta mixture confidence sequences", () => {
  it("reports ignorance until the attribution window has matured", () => {
    const { arms, total, srm } = analyze(test, variants, [])
    expect(total).toBe(0)
    expect(srm).toEqual({ pValue: 1, mismatch: false })
    expect(arms[1].decision).toBe("collect")
    expect(arms[1].metrics[0]).toMatchObject({
      rate: null,
      lower: 0,
      upper: 1,
      delta: null,
      deltaLower: -1,
      deltaUpper: 1,
    })
  })

  it("matches closed-form endpoints for all-success and all-failure arms", () => {
    for (const n of [1, 9, 11, 1_000_000_000]) {
      const { arms, alpha } = analyze(test, variants, [row("original", n, 0), row("new", n, n)])
      const cutoff = (alpha / 2 / (n + 1)) ** (1 / n)
      expect(arms[0].metrics[0].lower).toBe(0)
      expect(arms[0].metrics[0].upper).toBeCloseTo(1 - cutoff, 13)
      expect(arms[1].metrics[0].lower).toBeCloseTo(cutoff, 13)
      expect(arms[1].metrics[0].upper).toBe(1)
    }
  })

  it("inverts the exact integrated likelihood at both endpoints", () => {
    const { arms, alpha } = analyze(test, variants, [row("original", 20, 7)])
    const { lower, upper } = arms[0].metrics[0]
    // Integral from zero to one of q^7 (1-q)^13 dq = 1 / (21 * choose(20, 7)).
    for (const q of [lower, upper]) expect(q ** 7 * (1 - q) ** 13 * 21 * 77_520).toBeCloseTo(alpha / 2, 12)
  })

  it("controls the probability of ever excluding the truth under repeated looks", () => {
    // Exact propagation of surviving probability mass, with no simulations.
    const p = 0.3
    let alive = [1]
    for (let n = 1; n <= 75; n++) {
      alive = Array.from({ length: n + 1 }, (_, x) => {
        const { lower, upper } = analyze(test, variants, [row("new", n, x)]).arms[1].metrics[0]
        if (p < lower || p > upper) return 0
        return (alive[x] ?? 0) * (1 - p) + (alive[x - 1] ?? 0) * p
      })
    }
    const crossed = 1 - alive.reduce((a, b) => a + b, 0)
    expect(crossed).toBeGreaterThan(0)
    expect(crossed).toBeLessThanOrEqual(0.05 / 2)
  })

  it("widens the same rate interval as metrics or variants are added", () => {
    const base = [row("original", 100, 30)]
    const a = analyze(test, variants, base)
    const b = analyze(guarded, variants, [...base, row("original", 100, 0, "refund")])
    const c = analyze(
      test,
      [variants[0], { ...variants[1], weight: 2_500 }, { key: "third", weight: 2_500, value: 3 }],
      base,
    )
    expect(a.arms[0].metrics[0].upper).toBeLessThan(c.arms[0].metrics[0].upper)
    expect(c.arms[0].metrics[0].upper).toBeLessThan(b.arms[0].metrics[0].upper)
  })
})

describe("allocation diagnostics and decisions", () => {
  it("matches exact Dirichlet evidence and blocks recommendations on mismatch", () => {
    const { srm, arms } = analyze(test, variants, [row("new", 20, 20)])
    expect(srm.pValue).toBeCloseTo(21 / 2 ** 20, 13)
    expect(srm.mismatch).toBe(true)
    expect(arms[1].decision).toBe("invalid")
  })

  it("respects unequal traffic, a non-first control and missing challenger", () => {
    const split = [
      { key: "new", weight: 2_000, value: 1 },
      { key: "other", weight: 3_000, value: 2 },
      { key: "original", weight: 5_000, value: 3 },
    ]
    const rows = [row("original", 5_000, 1_000), row("new", 2_000, 1_000), row("other", 3_000, 0)]
    const { srm, arms } = analyze(test, split, rows)
    expect(srm.mismatch).toBe(false)
    expect(arms.map((a) => a.expected)).toEqual([2_000, 3_000, 5_000])
    expect(arms.map((a) => a.decision)).toEqual(["ship", "reject", "control"])
    expect(analyze(test, split, rows.slice(0, 2)).arms[0].decision).toBe("invalid")
  })

  it("checks the practical target and non-inferiority of every guardrail", () => {
    function decide(buys: number, refunds: number) {
      return analyze(guarded, variants, [
        row("original", 10_000, 3_000),
        row("original", 10_000, 100, "refund"),
        row("new", 10_000, buys),
        row("new", 10_000, refunds, "refund"),
      ]).arms[1]
    }
    expect(decide(4_000, 150).decision).toBe("ship")
    expect(decide(4_000, 300).decision).toBe("collect")
    expect(decide(4_000, 650).decision).toBe("reject")
    expect(decide(3_200, 150).decision).toBe("collect")
    expect(decide(2_000, 300).decision).toBe("reject")
    expect(decide(4_000, 150).metrics[1].delta).toBeCloseTo(0.005)
  })

  it("honors minimum counts and decrease targets, keeping signed raw deltas", () => {
    const decreasing: Experiment = { ...test, primary: { ...test.primary, direction: "decrease" } }
    const arm = (n: number) =>
      analyze(decreasing, variants, [row("original", n, n), row("new", n, 0)]).arms[1]
    expect(arm(99).decision).toBe("collect")
    expect(arm(100).decision).toBe("ship")
    expect(arm(100).metrics[0].delta).toBe(-1)
  })

  it("refuses corrupt aggregates and incomplete cells", () => {
    const valid = row("original", 10, 1)
    for (const rows of [
      [valid, valid],
      [row("other", 1, 1)],
      [row("new", 2, 3)],
      [row("new", 2, -1)],
      [row("new", 3.5, 1)],
      [row("new", 5, NaN)],
      [row("new", 2, 0, "unknown")],
    ])
      expect(() => analyze(test, variants, rows)).toThrow()
    expect(() => analyze(guarded, variants, [valid])).toThrow()
    expect(() => analyze(guarded, variants, [valid, row("original", 11, 1, "refund")])).toThrow()
    expect(() => analyze(test, variants.slice(1), [])).toThrow()
  })
})

describe("conservative sequential traffic planning", () => {
  const rates = {
    buy: { control: 0.2, treatment: 0.3 },
    refund: { control: 0.05, treatment: 0.05 },
  }

  it("accounts for the tightest guardrail, requested power and allocation", () => {
    const baseline = plan(test, variants, rates)!
    const withGuard = plan(guarded, variants, rates)!
    expect(withGuard.perArm).toBeGreaterThan(baseline.perArm)
    expect(withGuard.total).toBe(2 * withGuard.perArm)
    expect(plan(test, variants, rates, 0.95)!.perArm).toBeGreaterThan(baseline.perArm)
    const split = [
      { ...variants[0], weight: 1_000 },
      { ...variants[1], weight: 9_000 },
    ]
    expect(plan(test, split, rates)!.total).toBe(10 * baseline.perArm)
    expect(plan({ ...test, minPerArm: 1_000_000 }, variants, rates)!.perArm).toBe(1_000_000)
  })

  it("declines unattainable scenarios and rejects malformed inputs", () => {
    expect(plan(guarded, variants, { ...rates, refund: { control: 0.01, treatment: 0.1 } })).toBeNull()
    expect(() => plan(test, variants, rates, 1)).toThrow()
    expect(() => plan(guarded, variants, { buy: rates.buy })).toThrow()
  })
})
