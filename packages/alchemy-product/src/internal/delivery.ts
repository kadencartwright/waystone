import type { Result, Tile } from "./studio.ts"

export const frequencies = {
  quarterHour: "Every 15 minutes",
  hour: "Hourly",
  day: "Daily",
  week: "Weekly",
  month: "Monthly",
}
export const comparisons = {
  above: "Above",
  below: "Below",
  up: "Increase by at least (%)",
  down: "Decrease by at least (%)",
  anomaly: "Outside normal range (standard deviations)",
}
export const reductions = {
  last: "Last row",
  sum: "Sum",
  mean: "Average",
  min: "Minimum",
  max: "Maximum",
}

type Frequency = keyof typeof frequencies
export type AlertRule = {
  column: string
  reduction: keyof typeof reductions
  comparison: keyof typeof comparisons
  threshold: number
}
export type Subscription = {
  dashboard: string
  version: number
  destination: string
  frequency: Frequency
  start: number // UTC seconds
  tiles: number[]
  alert?: AlertRule
}
export type Subscriptions = {
  destinations: { name: string; kind: "webhook" | "slack" | "email" }[]
  subscriptions: (Subscription & {
    id: string
    paused: boolean
    next: number | null
    sent: number | null
    checked: number | null
    status: string
    lastValue?: number
  })[]
}

export const subscribable = (tile: Tile) => (!tile.kind || tile.kind === "query") && !tile.environment

const check: (ok: unknown, reason: string) => asserts ok = (ok, reason) => {
  if (!ok) throw new Error(reason)
}

function parseAlert(input: unknown): AlertRule {
  check(!!input && typeof input === "object" && !Array.isArray(input), "Invalid alert")
  const { column, reduction, comparison, threshold } = input as AlertRule
  check(
    typeof column === "string" && column.trim() && column.length <= 128 && !/[\x00-\x1f]/.test(column),
    "Choose a numeric column",
  )
  check(typeof reduction === "string" && Object.hasOwn(reductions, reduction), "Invalid aggregation")
  check(typeof comparison === "string" && Object.hasOwn(comparisons, comparison), "Invalid comparison")
  check(Number.isFinite(threshold), "Enter a finite threshold")
  if (comparison !== "above" && comparison !== "below") check(threshold > 0, "Enter a positive threshold")
  return { column, reduction, comparison, threshold }
}

export function parseSubscription(body: Record<string, unknown>, now: number): Subscription {
  const { dashboard, version, frequency, destination, start = now, tiles } = body
  check(typeof dashboard === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(dashboard), "Choose a dashboard")
  check(
    typeof version === "number" && Number.isSafeInteger(version) && version > 0,
    "Choose a dashboard revision",
  )
  check(typeof destination === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(destination), "Choose a destination")
  check(typeof frequency === "string" && Object.hasOwn(frequencies, frequency), "Choose a frequency")
  check(
    typeof start === "number" && Number.isInteger(start) && start >= now - 60 && start <= now + 366 * 86400,
    "Choose a start time within the next year",
  )
  check(
    Array.isArray(tiles) &&
      tiles.length >= 1 &&
      tiles.length <= 100 &&
      tiles.every((i) => Number.isInteger(i) && i >= 0) &&
      new Set(tiles).size === tiles.length,
    "Select up to 100 distinct query tiles",
  )
  const alert = body.alert === undefined ? undefined : parseAlert(body.alert)
  if (alert) check(tiles.length === 1, "Alerts monitor exactly one tile")
  return {
    dashboard,
    version,
    destination,
    frequency: frequency as Frequency,
    start,
    tiles: tiles.slice().sort((a, b) => a - b),
    ...(alert ? { alert } : {}),
  }
}

// Always align to the original UTC start. Skip missed occurrences and clip
// the 29th–31st to month end without losing the requested day for March.
export function nextOccurrence({ frequency, start }: Subscription, now: number) {
  if (now < start) return start
  if (frequency !== "month") {
    const interval = { quarterHour: 900, hour: 3600, day: 86400, week: 604800 }[frequency]
    return start + (Math.floor((now - start) / interval) + 1) * interval
  }
  const current = new Date(now * 1000)
  const anchor = new Date(start * 1000)
  const slot = (month: number) => {
    const end = new Date(Date.UTC(current.getUTCFullYear(), month + 1, 0))
    return (
      Date.UTC(
        current.getUTCFullYear(),
        month,
        Math.min(anchor.getUTCDate(), end.getUTCDate()),
        anchor.getUTCHours(),
        anchor.getUTCMinutes(),
        anchor.getUTCSeconds(),
      ) / 1000
    )
  }
  const candidate = slot(current.getUTCMonth())
  return candidate > now ? candidate : slot(current.getUTCMonth() + 1)
}

export type AlertState = { history: number[]; firing: boolean }
export function evaluateAlert(rule: AlertRule, result: Result, previous: AlertState) {
  check(
    !result.stale && !result.truncated && !result.ignored?.length && result.rows.length,
    "No complete sample",
  )
  check(result.columns.includes(rule.column), "Unknown column")
  const rows = rule.reduction === "last" ? result.rows.slice(-1) : result.rows
  const samples = rows.map((row) => {
    const value = row[rule.column]
    check(typeof value === "number" && Number.isFinite(value), "Expected numeric values")
    return value
  })
  const sum = () => samples.reduce((a, b) => a + b, 0)
  const value = {
    last: () => samples[0],
    min: () => Math.min(...samples),
    max: () => Math.max(...samples),
    sum,
    mean: () => sum() / samples.length,
  }[rule.reduction]()
  check(Number.isFinite(value), "Invalid aggregation")
  const { threshold, comparison } = rule
  const { history } = previous
  const last = history.at(-1)
  let firing = false
  let baseline: number | undefined
  let warmingUp = false
  if (comparison === "above") firing = value > threshold
  else if (comparison === "below") firing = value < threshold
  else if (comparison === "anomaly") {
    if (history.length < 5) warmingUp = true
    else {
      baseline = history.reduce((a, b) => a + b, 0) / history.length
      const mean = baseline
      const deviation = Math.sqrt(history.reduce((a, b) => a + (b - mean) ** 2, 0) / history.length)
      check(Number.isFinite(deviation), "Invalid deviation")
      firing = Math.abs(value - baseline) > threshold * deviation
    }
  } else if (last === undefined || last === 0) warmingUp = true
  else {
    baseline = last
    const change = (100 * (value - last)) / Math.abs(last)
    firing = comparison === "up" ? change >= threshold : change <= -threshold
  }
  return {
    value,
    baseline,
    warmingUp,
    notify: firing && !previous.firing,
    state: { firing, history: [...history.slice(-11), value] },
  }
}

export const deliveryId = (job: { id: string; occurrence: number }) => job.id + "-" + job.occurrence
