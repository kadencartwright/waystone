import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import { Root } from "../src/console/screen"
import type { Markup } from "../src/console/view"
import { expect, it } from "vitest"
import { chartTypes } from "../src/core/insights.ts"
import { Chart } from "../src/console/studio-chart.ts"
import { displayChange, InsightBuilder, newTrend } from "../src/console/studio-insight.ts"

async function renderToHtml(view: Markup) {
  const { html, failures } = await Effect.runPromise(HtmlServer.renderToHtml(Root, view))
  expect(failures).toHaveLength(0)
  return html
}
const columns = ["label", "series", "value"]
const rows = [
  { label: "2026-01-01", series: "Web", value: 20 },
  { label: "2026-01-01", series: "Mobile", value: 10 },
  { label: "2026-01-02", series: "Web", value: 15 },
  { label: "2026-01-02", series: "Mobile", value: 0 },
]

it("renders every display mode, handles mixed-sign stacks, and avoids invalid SVG coordinates", async () => {
  for (const mode of chartTypes) {
    const html = await renderToHtml((h) =>
      mode === "journey"
        ? Chart(h, { rows: [{ label: '["Listen","Share"]', value: 3 }], columns: ["label", "value"], mode })
        : mode === "flow"
          ? Chart(h, { rows: [{ label: "Listen → Share", value: 3 }], columns: ["label", "value"], mode })
          : Chart(h, { rows: mode === "number" ? [rows[0]] : rows, columns, mode, format: "percent" }),
    )
    expect(html).toContain(mode === "flow" ? "3 transitions" : "%")
    expect(html).not.toMatch(/NaN|Infinity/)
    if (mode !== "table" && mode !== "heatmap") expect(html).not.toContain("studio-table")
  }
  const stacked = await renderToHtml((h) =>
    Chart(h, {
      rows: [...rows, { label: "2026-01-01", series: "Other", value: -8 }],
      columns,
      mode: "stacked",
    }),
  )
  expect(stacked).toContain("<span>30</span>")
  expect(stacked).toContain("<span>-8</span>")
  const cumulative = await renderToHtml((h) =>
    Chart(h, { rows, columns, mode: "cumulative", onDrill: () => {} }),
  )
  expect(cumulative).toContain("<span>35</span>")
  expect(cumulative).not.toContain("inspect people")
})

it("shows date annotations, preserves missing measurements, and offers table and grid drilldown", async () => {
  const samples = [...rows, { label: "2026-01-03", series: "Web", value: null }]
  const marks = [
    { date: "2026-01-01", text: "Release" },
    { date: "2025-12-01", text: "Earlier" },
  ]
  const line = await renderToHtml((h) =>
    Chart(h, { rows: samples, columns, mode: "line", annotations: marks }),
  )
  expect(line).toContain("2026-01-01 · Release")
  expect(line).not.toContain("Earlier")
  expect(line).toContain("2026-01-03")
  const heat = await renderToHtml((h) =>
    Chart(h, { rows: samples, columns, mode: "heatmap", format: "percent", onDrill: () => {} }),
  )
  expect(heat).toContain("Web · 2026-01-01 · 20% · Inspect people")
  expect(heat).toContain("—")
  const table = await renderToHtml((h) => Chart(h, { rows, columns, mode: "table", onDrill: () => {} }))
  expect(table).toContain(">People</button>")
})

it("exposes the visual editors with their own controls", async () => {
  const render = (kind: Parameters<typeof InsightBuilder>[1]["insight"]["kind"]) =>
    renderToHtml((h) =>
      InsightBuilder(h, {
        insight: { ...newTrend(), kind, events: ["Read", "Write"] },
        sources: ["events"],
        suggestions: [],
        change: () => {},
      }),
    )
  expect(await render("trend")).toContain("Previous period")
  expect(await render("trend")).toContain("Formula")
  expect(await render("retention")).toContain("Cohort grid")
  expect(await render("funnel")).toContain("Conversion over time")
  expect(await render("paths")).toContain("consecutive events")
  expect(await render("stickiness")).toContain("distinct periods")
  expect(await render("lifecycle")).toContain("Dormant")
})

it("changes display defaults only for a different analysis or view", async () => {
  const trend = newTrend()
  const funnel = { ...trend, kind: "funnel" as const, events: ["A", "B"] }
  const grid = { ...trend, kind: "retention" as const, retentionView: "grid" as const, events: ["A", "B"] }
  expect(displayChange(trend, grid)).toEqual({ chart: "heatmap", format: "percent" })
  expect(displayChange(grid, { ...grid, days: 10 })).toEqual({})
  expect(displayChange(grid, { ...grid, retentionView: "curve" })).toEqual({
    chart: "line",
    format: "percent",
  })
  expect(displayChange(trend, funnel)).toEqual({ chart: "funnel", format: "number" })
  expect(displayChange(funnel, { ...funnel, funnelView: "dropoff" })).toEqual({
    chart: "horizontal",
    format: "number",
  })
  expect(displayChange(trend, { ...trend, kind: "paths" })).toEqual({ chart: "flow", format: "number" })
  expect(displayChange(funnel, { ...funnel, funnelView: "trend" })).toEqual({
    chart: "line",
    format: "percent",
  })
})
