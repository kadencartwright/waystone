import { afterEach, expect, it, vi } from "vitest"
import { logBasinUsage } from "../src/worker/basinUsage.ts"

afterEach(() => {
  vi.restoreAllMocks()
})

it("logs only numeric Basin metrics, including raw scans below the billing minimum", () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {})
  const metrics = { bytes_scanned: 1024, files_scanned: 0, r2_requests_count: 2 }
  logBasinUsage({
    success: true,
    query: "SELECT secret FROM orders",
    result: {
      rows: [{ secret: "private" }],
      request_id: "private-id",
      metrics: { ...metrics, token: "token" },
      truncated: true,
    },
  })
  expect(info.mock.calls).toEqual([[{ event: "basin_query", ...metrics }]])
})

it("distinguishes missing or invalid counters from zero and ignores unsuccessful queries", () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {})
  logBasinUsage(null)
  logBasinUsage({ success: false, errors: ["private"] })
  expect(info).not.toHaveBeenCalled()
  logBasinUsage({ success: true, result: { rows: [] } })
  for (const bad of ["invalid", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    logBasinUsage({ success: true, result: { metrics: { bytes_scanned: bad } } })
  }
  expect(info).toHaveBeenCalledTimes(5)
  for (const args of info.mock.calls)
    expect(args).toEqual([
      { event: "basin_query", bytes_scanned: null, files_scanned: null, r2_requests_count: null },
    ])
})
