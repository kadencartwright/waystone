import { execFileSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import { estimate, posthogCost } from "../scripts/cost.ts"

const M = 1_000_000

describe("PostHog monthly flag pricing", () => {
  it.each([
    [0, 0],
    [M, 0],
    [M + 1, 0.0001],
    [2 * M, 100],
    [2 * M + 1, 100.000045],
    [10 * M, 460],
    [10 * M + 1, 460.000025],
    [50 * M, 1460],
    [50 * M + 1, 1460.00001],
    [100 * M, 1960],
    [1000 * M, 10960],
  ])("applies marginal brackets at %i requests", (requests, dollars) => {
    expect(posthogCost(requests)).toBeCloseTo(dollars, 9)
  })

  it("distinguishes changed downloads, 304s and remote evaluations", () => {
    const result = estimate(10, { snapshots: 3, unchanged: 5, reports: 0, admin: 0 })
    expect(result.usage.posthogRequests).toBe(45)
    expect(result.usage.workerRequests).toBe(18)
    expect(result.usage.rowsRead).toBe(18)
    expect(result.ratio).toBeNull()
    expect(result.meetsTarget).toBe(false)
  })
})

describe("Cloudflare paid plan", () => {
  it("reproduces the published 15M requests at 7ms example with no other traffic", () => {
    const result = estimate(15 * M, { "cpu-ms": 7, exposures: 0, admin: 0, reports: 0 })
    expect(result.charges).toMatchObject({ plan: 5, cpu: 1.5, requests: 1.5 })
    expect(result.cloudflare).toBe(8)
  })

  it("counts each API call, point lookup and scan, only charging for overage", () => {
    const result = estimate(100 * M, { exposures: 25 * M, events: 30 * M, reports: 1200 })
    expect(result.usage).toEqual({
      posthogRequests: 100 * M,
      workerRequests: 155_011_200,
      cpuMs: 775_056_000,
      rowsRead: 60_211_001_200,
      rowsWritten: 55_010_000,
      storageGB: 6.65,
    })
    expect(result.charges.reads).toBeCloseTo(35.2110012, 8)
    expect(result.charges.writes).toBeCloseTo(5.01)
    expect(result.charges.storage).toBeCloseTo(1.2375, 6)
    expect(result.cloudflare).toBeCloseTo(104.8629812, 8)
  })

  it("applies cache hits only to remote config lookups", () => {
    const result = estimate(M, {
      "cache-hit": 0.75,
      exposures: 10,
      events: 2,
      admin: 0,
      retained: 100,
      reports: 1,
    })
    expect(result.usage.workerRequests).toBe(M + 13)
    expect(result.usage.rowsRead).toBe(250_000 + 20 + 4 + 221)
    expect(result.usage.rowsWritten).toBe(12)
  })

  it("withholds a savings claim beyond the single D1 database capacity", () => {
    const result = estimate(100 * M, { retained: 39 * M })
    expect(result.usage.storageGB).toBeCloseTo(10.49)
    expect(result.cloudflare).toBeNull()
    expect(result.ratio).toBeNull()
    expect(result.meetsTarget).toBe(false)
  })

  it("reports the threshold accurately before rounding", () => {
    expect(estimate(1_499_999).meetsTarget).toBe(false)
    expect(estimate(1_500_000).meetsTarget).toBe(true)
    expect(estimate(100 * M).cloudflare).toBeCloseTo(41.884048, 7)
    expect(estimate(100 * M).ratio).toBeCloseTo(46.8)
    expect(estimate(100 * M, { "cpu-ms": 100 }).meetsTarget).toBe(false)
  })

  it("rejects invalid counts and rates", () => {
    for (const n of [-1, NaN, 5.5, Infinity]) expect(() => estimate(n)).toThrow()
    expect(() => estimate(1, { "cache-hit": 1.1 })).toThrow()
    expect(() => estimate(1, { "cpu-ms": -1 })).toThrow()
    expect(() => estimate(1, { "unit-bytes": 0 })).toThrow()
    expect(() => estimate(1, { reports: 0.5 })).toThrow()
  })

  it("offers a machine-readable CLI using the same calculation", () => {
    const json = execFileSync(
      process.execPath,
      ["scripts/cost.ts", "--requests", "2000000", "--exposures", "12", "--cpu-ms", "9", "--json"],
      { encoding: "utf8" },
    )
    expect(JSON.parse(json)).toEqual([estimate(2 * M, { exposures: 12, "cpu-ms": 9 })])
  })
})

describe("Optional Flagstone workloads", () => {
  const lean = { admin: 0, reports: 0, exposures: 0, events: 0 }

  it("budgets numeric event retention and the mixed report join independently of binary events", () => {
    const result = estimate(100, {
      admin: 0,
      reports: 1,
      exposures: 2,
      retained: 10,
      events: 1,
      "numeric-events": 3,
      "retained-numeric": 8,
    })
    expect(result.features.numericRows).toBe(11)
    expect(result.usage).toMatchObject({
      posthogRequests: 100,
      workerRequests: 107,
      rowsRead: 100 + 4 + 8 + 1 + 3 * 12 + 11,
      rowsWritten: 6,
    })
    expect(result.usage.storageGB).toBeCloseTo(0.25 + (12 * 256 + 11 * 320) / 1e9, 10)
    expect(estimate(100, { ...lean, "retained-numeric": 31 * M }).cloudflare).toBeNull()
  })

  it("includes browser evaluations only once and charges scope checks, preflight and session calls", () => {
    const result = estimate(100, {
      ...lean,
      "browser-requests": 20,
      "cache-hit": 0.5,
      "browser-sessions": 5,
      "browser-preflights": 8,
      exposures: 4,
      "numeric-events": 2,
      "browser-measurements": 6,
    })
    expect(result.usage).toMatchObject({
      workerRequests: 119,
      posthogRequests: 100,
      rowsRead: 60 + 8 + 4 + 6,
      rowsWritten: 6,
    })
  })

  it("estimates sampled rows, index updates, dashboard scans and a cron backlog", () => {
    const result = estimate(30_000, {
      ...lean,
      "sample-rate": 0.2,
      "retention-days": 15,
      "history-reports": 2,
      "history-flags": 3,
      "cron-runs": 1,
    })
    expect(result.features).toMatchObject({
      sampled: 6000,
      liveHistory: 3000,
      purged: 5000,
      backlog: 1000,
      historyRows: 4000,
    })
    expect(result.usage).toMatchObject({
      workerRequests: 30_003,
      rowsWritten: 4 * (6000 + 5000),
      rowsRead: 30_000 + 4 * 5000 + 2 + 2 * 4000 * (4 + 6 * 3),
      storageGB: 0.254096,
    })
    const unpruned = estimate(30_000, { ...lean, "sample-rate": 0.2, "retention-days": 15 })
    expect(unpruned.features).toMatchObject({ purged: 0, backlog: 6000, historyRows: 9000 })
  })

  it("accounts for scheduled webhook delivery without billing outgoing subrequests", () => {
    const result = estimate(0, { ...lean, "cron-runs": 43_200, "webhook-attempts": 2 })
    expect(result.usage).toMatchObject({
      workerRequests: 43_200,
      cpuMs: 216_000,
      rowsRead: 86_412,
      rowsWritten: 12,
    })
  })

  it("reproduces the combined production estimate and withholds savings when history overflows D1", () => {
    const prod = { "cron-runs": 43_200 }
    expect(estimate(100 * M, prod).cloudflare).toBeCloseTo(41.901328, 7)
    const result = estimate(100 * M, {
      ...prod,
      "numeric-events": M,
      "browser-requests": 20 * M,
      "browser-sessions": M,
      "browser-preflights": M,
      "sample-rate": 0.01,
      "history-reports": 120,
    })
    expect(result.features).toMatchObject({ liveHistory: 233_334, purged: M, backlog: 0 })
    expect(result.usage).toMatchObject({ storageGB: 1.064934016, rowsWritten: 10_210_000 })
    expect(result.cloudflare).toBeCloseTo(43.101376, 7)
    expect(result.meetsTarget).toBe(true)
    const over = estimate(100 * M, { ...prod, "sample-rate": 1 })
    expect(over.usage.storageGB).toBeGreaterThan(10)
    expect(over).toMatchObject({ cloudflare: null, ratio: null, meetsTarget: false })
  })

  it("rejects inconsistent optional volumes, invalid sample rates and unsupported retention", () => {
    for (const extra of [
      { "browser-requests": 101 },
      { "browser-measurements": 1 },
      { "browser-preflights": -1 },
      { "sample-rate": 1.1 },
      { "sample-rate": -1 },
      { "history-flags": 0 },
      { "history-bytes": 0 },
      { "numeric-events": 1.1 },
      { "numeric-bytes": 0 },
      { "retention-days": 0 },
      { "retention-days": 91 },
      { "cron-runs": 1, "webhook-attempts": 13 },
    ])
      expect(() => estimate(100, { ...lean, ...extra })).toThrow()
  })
})
