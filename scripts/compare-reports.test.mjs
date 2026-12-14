import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { compareReports } from "./compare-reports.mjs"

const monthly = "series_analytics_unique_monthly_listeners"
const daily = "series_analytics_unique_daily_listeners"
const weekly = "series_analytics_weekly_active_listeners"
const clicks = "series_analytics_related_resource_clicks"
const asOf = Date.parse("2026-11-02T12:00:00Z")
const days = [
  "2026-10-26",
  "2026-10-27",
  "2026-10-28",
  "2026-10-29",
  "2026-10-30",
  "2026-10-31",
  "2026-11-01",
  "2026-11-02",
]
const weeks = ["2026-09-27", "2026-10-04", "2026-10-11", "2026-10-18", "2026-10-25", "2026-11-01"]
const data = [0, 0, 0, 0, 0, 1, 2, 2]

function inputs() {
  const posthog = { asOf, reports: {} }
  const waystone = { asOf, reports: {} }
  function capture(name, response, counts, dates) {
    const values = name === clicks ? { pathname: "/sunrise" } : { series_id: "sunrise" }
    const meta = { executedAt: asOf - 1000, dataAt: asOf - 5000 }
    posthog.reports[name] = { values, ...meta, response }
    const rows = counts.map((value, i) => (dates ? { date: dates[i], value } : { value }))
    waystone.reports[name] = {
      values: { ...values },
      response: {
        ...meta,
        rows,
        columns: Object.keys(rows[0]),
        stale: false,
        truncated: false,
        cached: false,
        version: 1,
      },
    }
  }
  capture(monthly, { results: [{ aggregated_value: "5" }] }, [5])
  capture(daily, { results: [{ days: [...days], data: data.map(String) }] }, data, days)
  capture(
    weekly,
    { columns: ["week", "unique_users"], results: weeks.map((d, i) => [d, [1, 0, 0, 0, 1, 4][i]]).reverse() },
    [1, 0, 0, 0, 1, 4],
    weeks,
  )
  capture(
    clicks,
    { results: days.map((d, i) => ({ day: d, count: String(i) })) },
    days.map((_, i) => i),
    days,
  )
  return [posthog, waystone]
}

test("accepts arrays, named objects and trend output over a Chicago DST transition", () => {
  const [a, b] = inputs()
  assert.deepEqual(compareReports(a, b), { asOf, match: true, differences: [] })
  a.reports[monthly].response = { results: [[5]] }
  assert.equal(compareReports(a, b).match, true)
})

test("reports different totals, missing zero buckets on both sides and missing individual dates", () => {
  const [a, b] = inputs()
  b.reports[monthly].response.rows[0].value = 4
  a.reports[clicks].response.results.shift()
  b.reports[clicks].response.rows.shift()
  b.reports[daily].response.rows.pop()
  assert.deepEqual(compareReports(a, b).differences, [
    { name: monthly, bucket: "total", posthog: 5, waystone: 4, unexpected: false },
    { name: daily, bucket: "2026-11-02", posthog: 2, waystone: null, unexpected: false },
    { name: clicks, bucket: "2026-10-26", posthog: null, waystone: null, unexpected: false },
  ])
})

test("rejects mismatched cutoffs, parameters, incomplete or stale captures and malformed counts", () => {
  for (const mutate of [
    (a) => a.asOf++,
    (a) => (a.reports[clicks].values.pathname = "/evening"),
    (a, b) => (a.reports[weekly].values.series_id = b.reports[weekly].values.series_id = "other"),
    (a) => a.reports[daily].response.results[0].days.pop(),
    (a) => (a.reports[daily].response.hasMore = true),
    (a, b) => (b.reports[weekly].response.truncated = true),
    (a, b) => (b.reports[monthly].response.stale = true),
    (a) => (a.reports[daily].dataAt = asOf - 21 * 60000),
    (a, b) => (b.reports[clicks].response.dataAt = asOf - 31 * 60000),
    (a) => (a.reports[monthly].response.results[0].aggregated_value = null),
    (a) => a.reports[clicks].response.results.push(a.reports[clicks].response.results[0]),
  ]) {
    const files = inputs()
    mutate(...files)
    assert.throws(() => compareReports(...files))
  }
})

test("exits 0 for parity, 1 for differences and 2 for invalid files without echoing inputs", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "waystone-reports-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const args = [
    fileURLToPath(new URL("./compare-reports.mjs", import.meta.url)),
    join(directory, "posthog.json"),
    join(directory, "waystone.json"),
  ]
  const run = () => spawnSync(process.execPath, args, { encoding: "utf8" })
  const [a, b] = inputs()
  writeFileSync(args[1], JSON.stringify(a))
  writeFileSync(args[2], JSON.stringify(b))
  assert.equal(run().status, 0)
  b.reports[daily].response.rows[0].value = 9
  writeFileSync(args[2], JSON.stringify(b))
  const result = run()
  assert.equal(result.status, 1)
  assert.equal(JSON.parse(result.stdout).differences[0].waystone, 9)
  writeFileSync(args[2], "private-parameter")
  const invalid = run()
  assert.equal(invalid.status, 2)
  assert.doesNotMatch(invalid.stderr, /private-parameter/)
})
