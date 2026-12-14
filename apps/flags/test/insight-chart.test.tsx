import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { chartTypes } from "../src/core/insights.ts"
import { Chart } from "../src/console/studio-chart.tsx"
import { displayChange, InsightBuilder, newTrend } from "../src/console/studio-insight.tsx"

const columns = ["label", "series", "value"]
const rows = [
  { label: "2026-01-01", series: "Web", value: 20 },
  { label: "2026-01-01", series: "Mobile", value: 10 },
  { label: "2026-01-02", series: "Web", value: 15 },
  { label: "2026-01-02", series: "Mobile", value: 0 },
]

it("renders every display mode, handles mixed-sign stacks, and avoids invalid SVG coordinates", () => {
  for (const mode of chartTypes) {
    const html = renderToStaticMarkup(
      <Chart rows={mode === "number" ? [rows[0]] : rows} columns={columns} mode={mode} format="percent" />,
    )
    expect(html).toContain("%")
    expect(html).not.toMatch(/NaN|Infinity/)
    if (mode !== "table" && mode !== "heatmap") expect(html).not.toContain("studio-table")
  }
  const stacked = renderToStaticMarkup(
    <Chart
      rows={[...rows, { label: "2026-01-01", series: "Other", value: -8 }]}
      columns={columns}
      mode="stacked"
    />,
  )
  expect(stacked).toContain("<span>30</span>")
  expect(stacked).toContain("<span>-8</span>")
  const cumulative = renderToStaticMarkup(
    <Chart rows={rows} columns={columns} mode="cumulative" onDrill={() => {}} />,
  )
  expect(cumulative).toContain("<span>35</span>")
  expect(cumulative).not.toContain("inspect people")
})

it("shows date annotations, preserves missing measurements, and offers table and grid drilldown", () => {
  const samples = [...rows, { label: "2026-01-03", series: "Web", value: null }]
  const marks = [
    { date: "2026-01-01", text: "Release" },
    { date: "2025-12-01", text: "Earlier" },
  ]
  const line = renderToStaticMarkup(
    <Chart rows={samples} columns={columns} mode="line" annotations={marks} />,
  )
  expect(line).toContain("2026-01-01 · Release")
  expect(line).not.toContain("Earlier")
  expect(line).toContain("2026-01-03")
  const heat = renderToStaticMarkup(
    <Chart rows={samples} columns={columns} mode="heatmap" format="percent" onDrill={() => {}} />,
  )
  expect(heat).toContain("Web · 2026-01-01 · 20% · Inspect people")
  expect(heat).toContain("—")
  const table = renderToStaticMarkup(<Chart rows={rows} columns={columns} mode="table" onDrill={() => {}} />)
  expect(table).toContain(">People</button>")
})

it("exposes the visual editors with their own controls", () => {
  const render = (kind: Parameters<typeof InsightBuilder>[0]["insight"]["kind"]) =>
    renderToStaticMarkup(
      <InsightBuilder
        insight={{ ...newTrend(), kind, events: ["Read", "Write"] }}
        sources={["events"]}
        suggestions={[]}
        change={() => {}}
      />,
    )
  expect(render("trend")).toContain("Previous period")
  expect(render("trend")).toContain("Formula")
  expect(render("retention")).toContain("Cohort grid")
  expect(render("funnel")).toContain("Conversion over time")
  expect(render("paths")).toContain("consecutive events")
  expect(render("stickiness")).toContain("distinct periods")
  expect(render("lifecycle")).toContain("Dormant")
})

it("changes display defaults only for a different analysis or view", () => {
  const trend = newTrend()
  const funnel = { ...trend, kind: "funnel" as const, events: ["A", "B"] }
  const grid = { ...trend, kind: "retention" as const, retentionView: "grid" as const, events: ["A", "B"] }
  expect(displayChange(trend, grid)).toEqual({ chart: "heatmap", format: "percent" })
  expect(displayChange(grid, { ...grid, days: 10 })).toEqual({})
  expect(displayChange(grid, { ...grid, retentionView: "curve" })).toEqual({
    chart: "line",
    format: "percent",
  })
  expect(displayChange(trend, funnel)).toEqual({ chart: "bar", format: "number" })
  expect(displayChange(funnel, { ...funnel, funnelView: "trend" })).toEqual({
    chart: "line",
    format: "percent",
  })
})
