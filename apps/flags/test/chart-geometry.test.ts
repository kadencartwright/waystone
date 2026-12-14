import type { Markup } from "../src/console/view"
import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { Root } from "../src/console/screen"
import { Chart } from "../src/console/studio-chart"
import type { Chart as Display, Row } from "../src/core/studio"

async function draw(mode: Display, rows: Row[], options: { format?: "percent"; onDrill?: () => void } = {}) {
  const view: Markup = (h) => Chart(h, { mode, rows, columns: Object.keys(rows[0]), ...options })
  const { html, failures } = await Effect.runPromise(HtmlServer.renderToHtml(Root, view))
  expect(failures).toHaveLength(0)
  expect(html).not.toMatch(/NaN|Infinity/)
  return html
}

it("spaces scatter points by numeric X and keeps repeated observations at their shared coordinate", async () => {
  const html = await draw("scatter", [
    { label: 100, value: 2 },
    { label: 1, value: 3 },
    { label: 2, value: 9 },
    { label: 2, value: 4 },
  ])
  const points = [...html.matchAll(/<circle [^>]*cx="([\d.]+)%" cy="([\d.]+)"/g)]
  const x = points.map((p) => Number(p[1]))
  expect(x).toHaveLength(4)
  expect(x[1]).toBe(x[2])
  expect(points[1][2]).not.toEqual(points[2][2])
  expect((x[1] - x[0]) / (x[3] - x[0])).toBeCloseTo(1 / 99, 6)
})

it("restarts both the line and area fill after a gap while preserving measured zero", async () => {
  const html = await draw(
    "area",
    [3, 0, null, 4, 6].map((value, label) => ({ label, value })),
  )
  const paths = [...html.matchAll(/<path [^>]*d="([^"]+)"/g)].map((p) => p[1])
  expect(paths).toHaveLength(2)
  for (const d of paths) expect(d.match(/M/g)).toHaveLength(2)
  expect(paths.find((d) => d.includes("Z"))?.match(/Z/g)).toHaveLength(2)
  expect(html.match(/<circle /g)).toHaveLength(4)
})

it("uses symmetric endpoints on a mixed-sign matrix and preserves the exact cell values", async () => {
  const html = await draw("heatmap", [
    { label: "A", value: -35 },
    { label: "B", value: 0 },
    { label: "C", value: 20 },
  ])
  expect(html).toContain("<span>-35</span>")
  expect(html).toContain("<span>35</span>")
  expect(html).toContain("B · 0")
  expect(html).toContain("C · 20")
  expect(html).not.toContain("No observation")
})

it("shows retention bases on a fixed scale and disables inspection of unobserved intervals", async () => {
  const html = await draw(
    "heatmap",
    [
      { label: "Day 1", series: "A", value: 25, retained: 1, eligible: 4 },
      { label: "Day 2", series: "A", value: 0, retained: 0, eligible: 4 },
      { label: "Day 1", series: "B", value: 75, retained: 3, eligible: 4 },
    ],
    { format: "percent", onDrill: () => {} },
  )
  expect(html).toContain("Retained / eligible")
  expect(html).toContain("<span>100%</span>")
  expect(html).toContain("A · Day 2 · 0% · 0 / 4 retained · Inspect people")
  expect(html).toContain("B · Day 1 · 75% · 3 / 4 retained · Inspect people")
  expect(html.match(/No observation/g)).toHaveLength(1)
  expect(html.match(/<button /g)).toHaveLength(3)
})

it("draws donut arcs in descending share order and omits the ring for a zero total", async () => {
  const rows = [
    { label: "A", value: 2 },
    { label: "B", value: 6 },
  ]
  const html = await draw("donut", rows)
  expect(html).toContain("<strong>8</strong>")
  expect(html).toContain("B · 6 · 75%")
  expect(html).toContain("A · 2 · 25%")
  expect(html.indexOf("B · 6")).toBeLessThan(html.indexOf("A · 2"))
  expect(html).toContain('stroke-dasharray="75 25"')
  expect(html).toContain('stroke-dashoffset="-75"')
  const empty = await draw(
    "donut",
    rows.map(({ label }) => ({ label, value: 0 })),
  )
  expect(empty).not.toContain("<circle")
  expect(empty).toContain("<span>A</span>")
})

it("keeps query order until sorting and restricts in-cell bars to the value column", async () => {
  const rows = [
    { label: "Second", id: 704, value: -1 },
    { label: "First", id: 802, value: 7 },
  ]
  const table = await draw("table", rows)
  expect(table).toContain('title="Sort by label"')
  expect(table).toContain('title="Sort by value"')
  expect(table).not.toContain("aria-sort=")
  expect(table.match(/class="table-bar/g)).toHaveLength(2)
  expect(table).toContain('class="table-bar negative"')
  const ranks = await draw("horizontal", rows)
  expect(ranks).toContain("Sort by value")
  for (const html of [table, ranks]) {
    expect(html).toContain("Second")
    expect(html.indexOf("Second")).toBeLessThan(html.indexOf("First"))
  }
})
