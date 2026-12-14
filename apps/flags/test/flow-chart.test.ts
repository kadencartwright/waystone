import type { Markup } from "../src/console/view"
import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { FlowChart, type FlowState } from "../src/console/flow-chart.ts"
import { Root } from "../src/console/screen.ts"

const rows = [
  { source: "Play", target: "Save", label: "Play → Save", value: 18, people: 12, series: "Web" },
  { source: "Play", target: "Skip", label: "Play → Skip", value: 6, people: 4, series: "Web" },
  { source: "Play", target: "Save", label: "Play → Save", value: 2, people: 1, series: "Mobile" },
]

async function render(state: FlowState) {
  const chart: Markup = (h) =>
    FlowChart(h, { rows, columns: Object.keys(rows[0]), state, onDrill: () => {}, truncated: true })
  const { html, failures } = await Effect.runPromise(HtmlServer.renderToHtml(Root, chart))
  expect(failures).toHaveLength(0)
  return html
}

it("renders only the chosen segment, warns about partial totals and exposes every route by keyboard", async () => {
  const html = await render({ view: "flow", series: "Web", selected: "Play → Skip" })
  expect(html.match(/<path /g)).toHaveLength(2)
  expect(html).toContain("Selected transition")
  expect(html).toContain("Partial results")
  expect(html).toContain("24 transitions")
  expect(html).toContain("25% from Play")
  expect(html).toContain("4 people")
  expect(html).toContain("People</button>")
  expect(html).not.toContain("12 people")
  expect(html).not.toMatch(/NaN|Infinity/)
})

it("shows row-normalized cell shares and distinct people for the selected pair", async () => {
  const matrix = await render({ view: "matrix", series: "Web" })
  expect(matrix).toContain("Play → Save · 18 transitions · 75%")
  expect(matrix).toContain("Play → Skip · 6 transitions · 25%")
  expect(matrix).toContain("12 people")
  const mobile = await render({ view: "matrix", series: "Mobile" })
  expect(mobile).toContain("Play → Save · 2 transitions · 100%")
  expect(mobile).toContain("1 person")
  expect(mobile).not.toContain("Play → Skip")
})
