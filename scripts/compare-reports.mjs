// These files contain aggregate responses only. Never print input parameters,
// unexpected result columns, filesystem paths or parser errors.
import { readFileSync } from "node:fs"

const series = [
  "series_analytics_unique_monthly_listeners",
  "series_analytics_unique_daily_listeners",
  "series_analytics_weekly_active_listeners",
  "series_analytics_related_resource_clicks",
]
const [monthly, , weekly, clicks] = series
const chicago = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "America/Chicago",
})
const object = (v) => v && typeof v === "object" && !Array.isArray(v)
const time = (v) => Number.isSafeInteger(v) && v > 0 && v <= 253402300799999
class CaptureError extends Error {}
function check(ok, message) {
  if (!ok) throw new CaptureError(message)
}

// Generate the expected calendar independently of either response. Missing
// zero counts and even a missing date on both sides must fail reconciliation.
function buckets(name, asOf) {
  if (name === monthly) return ["total"]
  const end = Date.parse(chicago.format(asOf))
  const dates = new Set()
  for (let offset = name === weekly ? 30 : 7; offset >= 0; offset--) {
    const date = new Date(end - offset * 86400000)
    if (name === weekly) date.setUTCDate(date.getUTCDate() - date.getUTCDay())
    dates.add(date.toISOString().slice(0, 10))
  }
  return [...dates]
}

function posthogRows({ results, columns }, kpi) {
  check(Array.isArray(results), "Expected PostHog results")
  const first = results[0]
  if (!kpi && results.length === 1 && object(first) && ("days" in first || "data" in first)) {
    const { days, data } = first
    check(
      Array.isArray(days) && Array.isArray(data) && days.length === data.length,
      "Incomplete trend arrays",
    )
    return days.map((date, i) => ({ date, value: data[i] }))
  }
  return results.map((row) => {
    if (Array.isArray(row)) {
      const keys = columns ?? (kpi ? ["value"] : undefined)
      check(
        Array.isArray(keys) && keys.length === row.length && new Set(keys).size === keys.length,
        "Invalid PostHog columns",
      )
      row = Object.fromEntries(keys.map((key, i) => [key, row[i]]))
    }
    check(object(row), "Invalid PostHog result row")
    const dates = ["date", "day", "week", "bucket", "label"]
    const metrics = ["value", "count", "result", "listeners", "unique_listeners", "unique_users"]
    if (kpi) metrics.unshift("aggregated_value")
    const other = Object.keys(row).filter((k) => !dates.includes(k))
    const metric = metrics.find((k) => Object.hasOwn(row, k)) ?? (other.length === 1 ? other[0] : null)
    const key = dates.find((k) => Object.hasOwn(row, k))
    return { date: key && row[key], value: metric && row[metric] }
  })
}

function normalize(capture, name, asOf, legacy) {
  const result = capture.response
  check(object(result) && !result.error && !result.detail, "Missing or errored response")
  check(
    !result.stale &&
      !result.is_stale &&
      !result.truncated &&
      !result.hasMore &&
      !result.has_more &&
      !result.next,
    "Stale or truncated response",
  )
  const { executedAt, dataAt } = legacy ? capture : result
  const limit = name === clicks ? 30 : 20
  check(
    time(executedAt) &&
      time(dataAt) &&
      dataAt <= executedAt &&
      executedAt <= asOf &&
      asOf - dataAt <= limit * 60000 &&
      chicago.format(executedAt) === chicago.format(asOf),
    "Stale or missing refresh metadata",
  )
  const kpi = name === monthly
  if (!legacy)
    check(
      result.truncated === false &&
        Number.isSafeInteger(result.version) &&
        result.version > 0 &&
        Array.isArray(result.columns) &&
        result.columns.includes("value") &&
        (kpi || result.columns.includes("date")),
      "Expected a complete, versioned Waystone result",
    )
  const rows = legacy ? posthogRows(result, kpi) : result.rows
  check(Array.isArray(rows) && (!kpi || rows.length === 1), "Expected complete rows and one monthly total")
  const counts = new Map()
  for (const row of rows) {
    const raw = row?.value
    const value = legacy && typeof raw === "string" && /^\d+(?:\.0+)?$/.test(raw.trim()) ? Number(raw) : raw
    check(Number.isSafeInteger(value) && value >= 0, "Invalid count")
    const key = kpi ? "total" : row.date
    if (!kpi)
      check(
        typeof key === "string" &&
          /^\d{4}-\d\d-\d\d$/.test(key) &&
          Number.isFinite(Date.parse(key)) &&
          new Date(key).toISOString().startsWith(key),
        "Invalid calendar date",
      )
    check(!counts.has(key), "Duplicate bucket")
    counts.set(key, value)
  }
  return counts
}

export function compareReports(posthog, waystone) {
  const asOf = posthog?.asOf
  check(time(asOf) && asOf === waystone?.asOf, "Use the same asOf in Unix milliseconds")
  const differences = []
  let seriesId
  for (const name of series) {
    const a = posthog.reports?.[name],
      b = waystone.reports?.[name]
    const param = name === clicks ? "pathname" : "series_id"
    for (const entry of [a, b]) {
      const v = entry?.values?.[param]
      check(
        typeof v === "string" &&
          v.trim() &&
          v === v.trim() &&
          Object.keys(entry.values).length === 1 &&
          v === a.values[param],
        "Missing report or mismatched parameters for " + name,
      )
      if (param === "series_id") {
        seriesId ??= v
        check(v === seriesId, "Listener reports must use the same series")
      }
    }
    function read(entry, source) {
      try {
        return normalize(entry, name, asOf, source === "PostHog")
      } catch (e) {
        if (e instanceof CaptureError) throw new CaptureError(source + " " + name + " — " + e.message)
        throw e
      }
    }
    const left = read(a, "PostHog")
    const right = read(b, "Waystone")
    const expected = buckets(name, asOf)
    for (const bucket of new Set([...expected, ...left.keys(), ...right.keys()])) {
      const p = left.get(bucket) ?? null,
        w = right.get(bucket) ?? null
      if (p === null || w === null || p !== w || !expected.includes(bucket))
        differences.push({ name, bucket, posthog: p, waystone: w, unexpected: !expected.includes(bucket) })
    }
  }
  return { match: differences.length === 0, asOf, differences }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    check(args.length === 2, "Use npm run compare:reports -- posthog.json waystone.json")
    const [left, right] = args.map((file) => JSON.parse(readFileSync(file, "utf8")))
    const result = compareReports(left, right)
    console.log(JSON.stringify(result, null, 2))
    if (!result.match) process.exitCode = 1
  } catch (e) {
    console.error(
      e instanceof CaptureError ? e.message : "Could not read report captures. Check both local JSON files.",
    )
    process.exitCode = 2
  }
}
