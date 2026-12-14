import type { Row } from "@waystone/core/studio"

// Preserve the query's step order. A missing cell is unknown, never a zero or
// an invitation to compare across a missing step.
export function funnelSeries(rows: Row[], columns: string[]) {
  const amount = columns.includes("value")
    ? "value"
    : columns.findLast((key) => typeof rows[0]?.[key] === "number")
  const stage = columns.includes("label")
    ? "label"
    : columns.find((key) => key !== amount && key !== "series")
  if (!amount || !stage) return []

  const labels = new Set<string>()
  const groups = new Map<string | undefined, Map<string, number>>()
  for (const row of rows) {
    const key = columns.includes("series") ? String(row.series) : undefined
    const label = String(row[stage])
    const value = row[amount]
    labels.add(label)
    const values = groups.get(key) ?? new Map<string, number>()
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) values.set(label, value)
    groups.set(key, values)
  }

  const order = [...labels]
  // The insight compiler numbers repeated event names to give each step a
  // distinct drill key. Display the number once, while retaining the full key.
  const numbered = order.every((label, i) => label.startsWith(i + 1 + ". "))
  return [...groups].map(([series, values]) => {
    const start = values.get(order[0])
    const end = values.get(order[order.length - 1])
    const max = Math.max(0, ...values.values())
    let prior = Infinity
    const ordered = order.every((label) => {
      const value = values.get(label)
      if (value === undefined) return true
      if (value > prior) return false
      prior = value
      return true
    })
    const steps = order.map((label, i) => {
      const value = values.get(label)
      const previous = values.get(order[i - 1])
      const lost = ordered && value !== undefined && previous !== undefined ? previous - value : undefined
      return {
        label,
        name: numbered ? label.slice((i + 1 + ". ").length) : label,
        value,
        width: value !== undefined && max ? value / max : 0,
        lostWidth: lost && max ? lost / max : 0,
        lost,
        overall: ordered && start && value !== undefined ? value / start : undefined,
        advanced: ordered && previous && value !== undefined ? value / previous : undefined,
      }
    })
    // Choose by absolute loss. A large rate on a tiny late-stage cohort can
    // obscure the step where most people actually left.
    const complete = ordered && values.size === order.length
    const largest = complete ? Math.max(0, ...steps.map((s) => s.lost ?? 0)) : 0
    const drops = largest ? steps.flatMap((s, i) => (s.lost === largest ? [i + 1] : [])) : []
    return { series, steps, start, end, ordered, largest, drops }
  })
}
