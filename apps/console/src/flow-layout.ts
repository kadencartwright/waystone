import type { Row } from "@waystone/core/studio"

export type Link = {
  source: string
  target: string
  value: number
  label: string
  people?: number
}
type Segment = { series: string | undefined; links: Link[]; total: number }
export type Side = "source" | "target"

// An edge is one observed pair, never a reconstructed multi-step journey.
// Keep each breakdown separate. In particular, distinct people are not additive.
export function flowSegments(rows: Row[], columns: string[]) {
  const groups = new Map<string | undefined, Segment>()
  const grouped = columns.includes("series")
  const explicit = columns.includes("source") || columns.includes("target")
  for (const row of rows) {
    // Old cached results have only a display label. Reject ambiguous labels.
    const parts = !explicit && typeof row.label === "string" ? row.label.split(" → ") : []
    const source = explicit ? row.source : parts.length === 2 ? parts[0] : undefined
    const target = explicit ? row.target : parts.length === 2 ? parts[1] : undefined
    const { value, people } = row
    if (
      typeof source !== "string" ||
      !source.trim() ||
      typeof target !== "string" ||
      !target.trim() ||
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      (people != null &&
        (typeof people !== "number" || !Number.isSafeInteger(people) || people < 1 || people > value))
    )
      return
    const label = String(row.label ?? source + " → " + target)
    const series = grouped ? String(row.series) : undefined
    const group: Segment = groups.get(series) ?? { series, links: [], total: 0 }
    if (
      group.links.some((link) => link.label === label || (link.source === source && link.target === target))
    )
      return
    group.links.push({ source, target, value, label, ...(people != null ? { people } : {}) })
    group.total += value
    if (!Number.isSafeInteger(group.total)) return
    groups.set(series, group)
  }
  for (const { links } of groups.values()) {
    links.sort((a, b) => b.value - a.value)
  }
  return [...groups.values()].sort((a, b) => b.total - a.total)
}

function nodes(links: Link[], side: Side, scale: number) {
  const sums = new Map<string, number>()
  for (const link of links) sums.set(link[side], (sums.get(link[side]) ?? 0) + link.value)
  return [...sums]
    .map(([name, count]) => {
      const size = count * scale
      return { name, count, size, slot: Math.max(58, size + 18), y: 0, cursor: 0 }
    })
    .sort((a, b) => b.count - a.count)
}

// Use the same scale for every ribbon at both ends. Reserve space for *labels*
// independently so a tiny transition doesn't appear larger than its true share.
export function flowLayout({ links, total }: Segment) {
  if (!total || !links.length) return
  const scale = 128 / total
  const sources = nodes(links, "source", scale)
  const targets = nodes(links, "target", scale)
  if (sources.length > 12 || targets.length > 12) return
  const span = (list: typeof sources) => list.reduce((n, item) => n + item.slot, 0)
  const height = Math.max(164, span(sources), span(targets))
  function place(list: typeof sources) {
    const gap = (height - span(list)) / list.length
    let offset = 0
    for (const node of list) {
      const space = node.slot + gap
      node.y = node.cursor = offset + (space - node.size) / 2
      offset += space
    }
  }
  // Order destinations by their weighted source positions to reduce crossings.
  place(sources)
  const sourceY = new Map(sources.map((s) => [s.name, s.y + s.size / 2]))
  const center = (target: (typeof targets)[number]) =>
    links.reduce(
      (sum, link) => (link.target === target.name ? sum + sourceY.get(link.source)! * link.value : sum),
      0,
    ) / target.count
  targets.sort((a, b) => center(a) - center(b))
  place(targets)
  const ribbons = sources.flatMap((source) =>
    targets.flatMap((target) => {
      const link = links.find((p) => p.source === source.name && p.target === target.name)
      if (!link) return []
      const a = source.cursor,
        b = target.cursor,
        thickness = link.value * scale
      source.cursor += thickness
      target.cursor += thickness
      const d = `M0,${a} C46,${a} 54,${b} 100,${b} L100,${target.cursor} C54,${target.cursor} 46,${source.cursor} 0,${source.cursor}Z`
      return [{ link, d, thickness }]
    }),
  )
  return { sources, targets, height, ribbons }
}
