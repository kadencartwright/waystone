import { css, type UI, attribute } from "./view"
import { JourneyChart } from "./journey-chart"
import { FlowChart } from "./flow-chart"
import { FunnelChart } from "./funnel-chart"
import { Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { ChartData, ChartOptions, ChartMode, ChartEvents, People, RowSchema } from "./chart-schema"
import { ArrowLeft, ArrowRight } from "./icons"
import { count } from "./ui"
import "./studio-chart.css"

import type { Row, Chart as Display } from "@waystone/core/studio"
import { formatted } from "./chart-format"
const colors = ["#17465e", "#ef6026", "#128378", "#bd8026", "#3579a3", "#a84656", "#647842", "#874827"]
const display = (value: unknown) =>
  typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)

type Options<M> = typeof ChartData.Type & {
  mode: Display
  onDrill?: ((label: string, series?: string) => M) | undefined
}
const Sort = Schema.Struct({ column: Schema.String, order: Schema.Literals(["ascending", "descending"]) })
type Sort = typeof Sort.Type
function sortRows(rows: Row[], { column, order }: Sort) {
  const sign = order === "ascending" ? 1 : -1
  return rows.toSorted((a, b) => {
    const x = a[column],
      y = b[column]
    // Keep missing observations at the end in either direction.
    if (x == null || y == null) return Number(x == null) - Number(y == null)
    return (
      sign *
      (typeof x === "number" && typeof y === "number"
        ? x - y
        : display(x).localeCompare(display(y), undefined, { numeric: true }))
    )
  })
}

function barBounds(n: number, low: number, high: number) {
  const scale = high - low
  return { left: ((Math.min(0, n) - low) / scale) * 100 + "%", width: (Math.abs(n) / scale) * 100 + "%" }
}

const DataTableMessage = UiSchema.TaggedEnum({
  ClickedColumn: { column: Schema.String },
  SelectedPage: { page: Schema.Number },
  ClickedPeople: People,
})
const DataTable = Html.component({
  name: "DataTable",
  props: ChartData,
  events: ChartEvents,
  model: Schema.Struct({ page: Schema.Number, sort: Schema.UndefinedOr(Sort) }),
  message: DataTableMessage,
}).make({
  init: () => ({ page: 0, sort: undefined }),
  update: {
    ClickedColumn: ($, { column }) => {
      const order = $.model.sort?.column === column ? $.model.sort.order : undefined
      return $.evolve({
        page: 0,
        sort: order === "descending" ? undefined : { column, order: order ? "descending" : "ascending" },
      })
    },
    SelectedPage: ($, { page }) => $.evolve({ page }),
    ClickedPeople: ($, { label, segment }) => $.emit(ChartEvents.RequestedPeople({ label, segment })),
  },
  view: (h, { page, sort }) => {
    const { columns, rows, format } = h.props
    const drill = columns.includes("label") && h.props.drill
    const length = 12
    const pages = Math.ceil(rows.length / length)
    const start = Math.max(0, Math.min(pages - 1, page)) * length
    const end = Math.min(start + length, rows.length)
    const ordered = sort && columns.includes(sort.column) ? sortRows(rows, sort) : rows
    const measures = new Set(
      columns.filter((c) => rows.every((r) => r[c] == null || typeof r[c] === "number")),
    )
    // A single scale across pages. Numeric keys and IDs are never drawn as bars.
    const values = measures.has("value")
      ? rows.flatMap((r) => (typeof r.value === "number" ? [r.value] : []))
      : []
    const low = Math.min(0, ...values),
      high = Math.max(0, ...values)
    const hasBars = values.length > 1 && high > low && Number.isFinite(high - low)
    return h.div.class("studio-table").children(
      h.div.class("table-wrap").children(
        h.table(
          h.thead(
            h.tr(
              columns.map((column) => {
                const order = sort?.column === column ? sort.order : undefined
                return h.th
                  .attr("scope", "col")
                  .attr("aria-sort", order)
                  .class(measures.has(column) ? "measure" : "")
                  .key(column)
                  .children(
                    rows.length < 2
                      ? column
                      : h.button
                          .attr("type", "button")
                          .attr("title", order === "descending" ? "Restore query order" : "Sort by " + column)
                          .on("click", DataTableMessage.ClickedColumn({ column }))
                          .children(
                            column,
                            h.span
                              .attr("aria-hidden", "true")
                              .children(order === "ascending" ? "↑" : order ? "↓" : "↕"),
                          ),
                  )
              }),
              drill && h.th.attr("scope", "col").children("Inspect"),
            ),
          ),
          h.tbody(
            ordered.slice(start, end).map((row, i) =>
              h.tr.key(String(start + i)).children(
                columns.map((column) => {
                  const v = row[column]
                  return h.td
                    .class(measures.has(column) ? "measure" : "")
                    .key(column)
                    .children(
                      column === "value" &&
                        hasBars &&
                        typeof v === "number" &&
                        h.i
                          .class(v < 0 ? "table-bar negative" : "table-bar")
                          .attr("aria-hidden", "true")
                          .prop("style", css(barBounds(v, low, high))),
                      v == null
                        ? h.small("NULL")
                        : column === "value" && format && typeof v === "number"
                          ? formatted(v, format)
                          : display(v),
                    )
                }),
                drill &&
                  h.td(
                    h.button
                      .attr("type", "button")
                      .class("ghost")
                      .on(
                        "click",
                        DataTableMessage.ClickedPeople({
                          label: String(row.label),
                          segment: row.series == null ? null : String(row.series),
                        }),
                      )
                      .children("People"),
                  ),
              ),
            ),
          ),
        ),
      ),
      !rows.length && h.p("No rows match this query."),
      pages > 1 &&
        h.div.class("between").children(
          h.small(count(start + 1), "–", count(end), " of ", count(rows.length)),
          h.div.class("inline").children(
            h.button
              .attr("type", "button")
              .class("icon")
              .attr("aria-label", "Previous rows")
              .disabled(!start)
              .on("click", DataTableMessage.SelectedPage({ page: start / length - 1 }))
              .children(ArrowLeft(h)),
            h.button
              .attr("type", "button")
              .class("icon")
              .attr("aria-label", "Next rows")
              .disabled(end === rows.length)
              .on("click", DataTableMessage.SelectedPage({ page: start / length + 1 }))
              .children(ArrowRight(h)),
          ),
        ),
    )
  },
})

const Point = Schema.Struct({
  index: Schema.Number,
  value: Schema.Number,
  base: Schema.Number,
  row: RowSchema,
})
type Point = typeof Point.Type
const Plot = Schema.Struct({
  labels: Schema.mutable(Schema.Array(Schema.String)),
  series: Schema.mutable(Schema.Array(Schema.Tuple([Schema.String, Schema.mutable(Schema.Array(Point))]))),
  low: Schema.Number,
  high: Schema.Number,
  grouped: Schema.Boolean,
  numericX: Schema.Boolean,
})
type Plot = typeof Plot.Type
const Figure = Schema.Struct({ ...ChartOptions, mode: ChartMode, data: Plot })
const color = (index: number) => colors[index] ?? "hsl(" + ((index * 137.5) % 360) + ",46%,41%)"

// Category axes follow query order. Give each numerical scatter observation
// its own slot, so two measurements at the same X remain inspectable.
function plot(rows: Row[], columns: string[], mode: Display): Plot | undefined {
  const value = columns.includes("value")
    ? "value"
    : columns.findLast((key) => typeof rows[0]?.[key] === "number")
  const label = columns.includes("label") ? "label" : columns.find((key) => key !== value && key !== "series")
  if (!value || !label || !rows.length) return
  const numericX = mode === "scatter" && rows.every((row) => Number.isFinite(row[label]))
  const entries = numericX ? rows.toSorted((a, b) => Number(a[label]) - Number(b[label])) : rows
  if (numericX && !Number.isFinite(Number(entries.at(-1)![label]) - Number(entries[0][label]))) return
  const labels: string[] = []
  const slots = new Map<string, number>()
  const series = new Map<string, Point[]>()
  const grouped = columns.includes("series")
  for (const row of entries) {
    const n = row[value]
    const slot = display(row[label])
    const name = grouped ? display(row.series) : value
    const known = numericX ? undefined : slots.get(slot)
    const index = known ?? labels.length
    if (known === undefined) {
      labels.push(slot)
      slots.set(slot, index)
    }
    if (labels.length > (numericX ? 1000 : 366)) return
    if (n === null) continue
    if (typeof n !== "number" || !Number.isFinite(n)) return
    const items = series.get(name) ?? []
    if (!numericX && items.some((p) => p.index === index)) return
    items.push({ index, value: n, base: 0, row })
    series.set(name, items)
  }
  if (!series.size || series.size > (mode === "heatmap" ? 120 : 24)) return
  const positive = Array<number>(labels.length).fill(0)
  const negative = Array<number>(labels.length).fill(0)
  let low = 0,
    high = 0
  for (const points of series.values()) {
    points.sort((a, b) => a.index - b.index)
    let total = 0
    for (const [i, point] of points.entries()) {
      if (mode === "cumulative") {
        total += point.value
        points[i] = { ...point, value: total }
      } else if (mode === "stacked") {
        const baseline = point.value < 0 ? negative : positive
        points[i] = { ...point, base: baseline[point.index] }
        baseline[point.index] += point.value
      }
      const y = points[i].value + points[i].base
      low = Math.min(low, y)
      high = Math.max(high, y)
    }
  }
  if (!Number.isFinite(high - low)) return
  return { labels, series: [...series.entries()], low, high: high === low ? 1 : high, grouped, numericX }
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
function tick(label: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(label) && Number.isFinite(Date.parse(label))
    ? shortDate.format(new Date(label))
    : label
}

// The host owns geometry. Record coordinates relative to the frame so replay
// and keyboard navigation never need a DOM node in the model or message.
const TrackPlot = Mount.makeStream("TrackPlot", {}, (node: HTMLDivElement) =>
  Stream.merge(
    Stream.fromEventListener<PointerEvent>(node, "pointermove"),
    Stream.fromEventListener<MouseEvent>(node, "click"),
  ).pipe(
    Stream.map((event) => {
      const rect = node.getBoundingClientRect()
      return {
        offset: ((event.clientX - rect.left) / Math.max(1, rect.width)) * 100,
        pointer: event.clientY - rect.top,
        width: rect.width,
        clicked: event.type === "click",
      }
    }),
  ),
)
const PlotMessage = UiSchema.TaggedEnum({
  InspectedPoint: { index: Schema.Number, series: Schema.Number, clicked: Schema.Boolean },
  LeftPlot: {},
  FocusedPlot: {},
  BlurredPlot: {},
  PressedEscape: {},
  MovedCursor: { index: Schema.Number },
  SelectedSeries: { index: Schema.Number },
  EnteredLegend: { name: Schema.String },
  LeftLegend: {},
  ClickedLegend: { name: Schema.String, index: Schema.Number },
})
const PlotChart = Html.component({
  name: "PlotChart",
  props: Figure,
  model: Schema.Struct({
    focus: Schema.UndefinedOr(Schema.Number),
    active: Schema.Number,
    pinned: Schema.UndefinedOr(Schema.String),
    preview: Schema.UndefinedOr(Schema.String),
  }),
  message: PlotMessage,
  events: ChartEvents,
}).make({
  init: () => ({ focus: undefined, active: 0, pinned: undefined, preview: undefined }),
  update: {
    InspectedPoint: ($, { index, series, clicked }) => {
      const { labels, series: all, grouped } = $.props.data
      const step = $.evolve({ focus: index, active: series })
      const item = all[series]
      return clicked && $.props.drill && item?.[1].some((p) => p.index === index)
        ? step.emit(ChartEvents.RequestedPeople({ label: labels[index], segment: grouped ? item[0] : null }))
        : step
    },
    LeftPlot: ($) => $.evolve({ focus: undefined }),
    BlurredPlot: ($) => $.evolve({ focus: undefined }),
    FocusedPlot: ($) => $.evolve({ focus: 0 }),
    PressedEscape: ($) => $.evolve({ focus: undefined, pinned: undefined }),
    MovedCursor: ($, { index }) => $.evolve({ focus: index }),
    SelectedSeries: ($, { index }) => $.evolve({ active: index }),
    EnteredLegend: ($, { name }) => $.evolve({ preview: name }),
    LeftLegend: ($) => $.evolve({ preview: undefined }),
    ClickedLegend: ($, { name, index }) =>
      $.evolve({ preview: undefined, pinned: $.model.pinned === name ? undefined : name, active: index }),
  },
  view: (h, { focus, active, pinned, preview }) => {
    const { data, mode, format, drill: onDrill, annotations = [] } = h.props
    const { labels, series, low, high, numericX } = data
    const bars = mode === "bar" || mode === "stacked"
    const stacked = mode === "stacked"
    const cursor = focus !== undefined && focus < labels.length ? focus : undefined
    const y = (v: number) => ((high - v) / (high - low)) * 160
    const groupWidth = 100 / labels.length
    const left = Number(labels[0]),
      right = Number(labels.at(-1))
    const x = (i: number) =>
      numericX
        ? left === right
          ? 50
          : 2 + ((Number(labels[i]) - left) / (right - left)) * 96
        : (i + 0.5) * groupWidth
    const band = (groupWidth * 0.68) / (stacked ? 1 : series.length)
    const highlight = series.findIndex(([name]) => name === (preview ?? pinned))
    const selected =
      numericX && cursor !== undefined
        ? series.findIndex(([, points]) => points.some((p) => p.index === cursor))
        : Math.min(active, series.length - 1)
    const previous = (name: string) => name === "Previous" || name.endsWith(" · Previous")
    function locate({
      offset,
      pointer,
      width,
      clicked,
    }: {
      offset: number
      pointer: number
      width: number
      clicked: boolean
    }) {
      let index = Math.max(0, Math.min(labels.length - 1, Math.floor(offset / groupWidth)))
      let nearest = 0,
        distance = Infinity
      series.forEach(([, items], s) => {
        for (const point of items) {
          if (!numericX && point.index !== index) continue
          const top = y(point.base + point.value)
          const bottom = y(point.base)
          const delta = numericX
            ? Math.hypot(((x(point.index) - offset) * width) / 100, pointer - top)
            : stacked
              ? Math.max(0, Math.min(top, bottom) - pointer, pointer - Math.max(top, bottom))
              : bars
                ? Math.abs(offset - (x(index) - groupWidth * 0.34 + (s + 0.5) * band))
                : Math.abs(pointer - top)
          if (delta < distance) {
            nearest = s
            distance = delta
            index = point.index
          }
        }
      })
      return PlotMessage.InspectedPoint({ index, series: nearest, clicked })
    }
    const marks = annotations.filter((a) => labels.includes(a.date))
    const domain = numericX
      ? left === right
        ? [labels[0]]
        : [labels[0], labels.at(-1)!]
      : labels.length <= 5
        ? labels
        : [labels[0], labels[Math.floor(labels.length / 2)], labels.at(-1)!]
    // A pin changes emphasis only. Scale limits, stack positions and the
    // nearest mark used for drilling stay tied to the full result.
    const emphasized = highlight >= 0 ? highlight : cursor !== undefined ? selected : -1
    const grid = [high, low + (high - low) / 2, low]
    if (low < 0 && high > 0 && y(0) > 20 && y(0) < 140) grid[1] = 0
    const details = series
      .map(([name, items], s) => ({ name, point: items.find((p) => p.index === cursor), s }))
      .filter(({ point }) => !numericX || !!point)
    if (details.length > 4 && selected >= 4) details.unshift(...details.splice(selected, 1))
    return h.div.class("studio-plot").children(
      h.div
        .class("studio-scale")
        .attr("aria-hidden", "true")
        .children(
          grid.map((n, i) =>
            h.div
              .prop("style", css({ top: y(n) + "px" }))
              .key(String(i))
              .children(h.span(formatted(n, format, true))),
          ),
        ),
      h.div
        .class("studio-frame")
        .attr("tabindex", "0")
        .attr("role", "group")
        .attr(
          "aria-label",
          "Chart. Use left and right arrows to inspect values." +
            (series.length > 1 && !numericX ? " Use up and down to select a series." : "") +
            (onDrill ? " Press Enter to inspect people." : ""),
        )
        .onMount(TrackPlot().pipe(Mount.map(locate)))
        .on("pointerleave", PlotMessage.LeftPlot())
        .on("focus", PlotMessage.FocusedPlot())
        .on("blur", PlotMessage.BlurredPlot())
        .on(
          "keydown",
          ({ key }) => {
            switch (key) {
              case "Escape":
                return PlotMessage.PressedEscape()
              case "Home":
                return PlotMessage.MovedCursor({ index: 0 })
              case "End":
                return PlotMessage.MovedCursor({ index: labels.length - 1 })
              case "ArrowRight":
                return PlotMessage.MovedCursor({ index: Math.min(labels.length - 1, (cursor ?? -1) + 1) })
              case "ArrowLeft":
                return PlotMessage.MovedCursor({ index: Math.max(0, (cursor ?? labels.length) - 1) })
              case "ArrowUp":
                return PlotMessage.SelectedSeries({ index: Math.max(0, selected - 1) })
              case "ArrowDown":
                return PlotMessage.SelectedSeries({ index: Math.min(series.length - 1, selected + 1) })
              case "Enter":
                return cursor === undefined
                  ? undefined
                  : PlotMessage.InspectedPoint({ index: cursor, series: selected, clicked: true })
            }
          },
          { preventDefault: true },
        )
        .children(
          h.svg
            .attr("width", "100%")
            .attr("height", "160")
            .attr("aria-hidden", "true")
            .children(
              grid.map(
                (n, i) =>
                  n !== 0 &&
                  h.line
                    .attr("x2", "100%")
                    .attr("y1", String(y(n)))
                    .attr("y2", String(y(n)))
                    .attr("stroke", "#d4deda")
                    .attr("stroke-dasharray", "3 4")
                    .key("grid-" + i),
              ),
              h.line
                .attr("x2", "100%")
                .attr("y1", String(y(0)))
                .attr("y2", String(y(0)))
                .attr("stroke", "#95abae"),
              cursor !== undefined &&
                h.line
                  .attr("x1", x(cursor) + "%")
                  .attr("x2", x(cursor) + "%")
                  .attr("y2", "160")
                  .attr("stroke", "#6a8288")
                  .attr("stroke-dasharray", "3 2"),
              series.map(([name, items], s) => {
                // Close each contiguous area at the zero line. A missing rate
                // leaves a real gap in both the stroke and its fill.
                const line = (fill: boolean) =>
                  items
                    .map(({ index, value }, i) => {
                      const start = items[i - 1]?.index !== index - 1
                      const end = items[i + 1]?.index !== index + 1
                      const base = x(index) + " " + y(0)
                      return (
                        (start ? (fill ? "M" + base + " L" : "M") : "L") +
                        x(index) +
                        " " +
                        y(value) +
                        (fill && end ? " L" + base + "Z" : "")
                      )
                    })
                    .join(" ")
                return h.g
                  .attr("fill", color(s))
                  .attr(
                    "opacity",
                    String(emphasized < 0 || emphasized === s ? 1 : highlight >= 0 ? 0.18 : 0.5),
                  )
                  .key("series-" + name)
                  .children(
                    !bars &&
                      mode !== "scatter" &&
                      h.svg
                        .attr("viewBox", "0 0 100 160")
                        .attr("preserveAspectRatio", "none")
                        .attr("overflow", "visible")
                        .children(
                          mode === "area" && h.path.attr("d", line(true)).attr("opacity", ".16"),
                          h.path
                            .attr("d", line(false))
                            .attr("fill", "none")
                            .attr("stroke", color(s))
                            .attr("stroke-width", String(emphasized === s ? 3 : 2.35))
                            .attr("stroke-dasharray", previous(name) ? "5 4" : undefined)
                            .attr("vector-effect", "non-scaling-stroke")
                            .attr("stroke-linejoin", "round")
                            .attr("stroke-linecap", "round"),
                        ),
                    items.map(({ index, value, base }, i) =>
                      bars
                        ? h.rect
                            .attr("x", x(index) - groupWidth * 0.34 + (stacked ? 0 : s * band) + "%")
                            .attr("width", band * 0.94 + "%")
                            .attr("y", String(y(base + Math.max(0, value))))
                            .attr("height", String(Math.abs(y(base + value) - y(base))))
                            .attr("rx", String(stacked ? 0 : 2.5))
                            .attr("opacity", String(cursor === undefined || cursor === index ? 1 : 0.65))
                            .key(String(index))
                        : h.circle
                            .attr("cx", x(index) + "%")
                            .attr("cy", String(y(value)))
                            .attr(
                              "r",
                              String(
                                cursor === index
                                  ? s === selected
                                    ? 5.5
                                    : 4
                                  : mode === "scatter"
                                    ? 4
                                    : items.length <= 12 ||
                                        items[i - 1]?.index !== index - 1 ||
                                        items[i + 1]?.index !== index + 1
                                      ? 3.3
                                      : 0,
                              ),
                            )
                            .attr("opacity", String(mode === "scatter" && cursor !== index ? 0.72 : 1))
                            .attr("stroke", "white")
                            .attr("stroke-width", "1.4")
                            .key(String(index)),
                    ),
                  )
              }),
              marks.map(({ date, text }, i) => {
                const at = x(labels.indexOf(date)) + "%"
                return h.g
                  .key("annotation-" + i)
                  .children(
                    h.el("title").children(date + " · " + text),
                    h.line
                      .attr("x1", at)
                      .attr("x2", at)
                      .attr("y2", "160")
                      .attr("stroke", "#bd632e")
                      .attr("stroke-dasharray", "3 3"),
                    h.circle
                      .attr("cx", at)
                      .attr("cy", "0")
                      .attr("r", "4")
                      .attr("fill", "#d9521e")
                      .attr("stroke", "white"),
                  )
              }),
            ),
          cursor !== undefined &&
            h.div
              .class("studio-tip")
              .attr("role", "status")
              .prop("style", css(x(cursor) > 50 ? { left: "2%" } : { right: "2%" }))
              .children(
                h.strong(labels[cursor]),
                details.slice(0, 4).map(({ name, point, s }) =>
                  h.div
                    .class(s === selected ? "active-series" : "")
                    .key(name)
                    .children(
                      h.i.prop("style", css({ background: color(s) })),
                      h.span(name),
                      h.b(point ? formatted(point.value, format) : "—"),
                    ),
                ),
                details.length > 4 && h.span("+", String(details.length - 4), " more"),
              ),
        ),
      h.div
        .class(!numericX && labels.length <= 5 ? "studio-domain all-labels" : "studio-domain")
        .children(domain.map((label, i) => h.span.attr("title", label).key(String(i)).children(tick(label)))),
      (series.length > 1 || series[0][0] !== "value") &&
        h.div.class("studio-legend").children(
          series.map(([name], i) => {
            const label = [
              h.i.prop("style", css({ background: color(i) })).class(!bars && previous(name) ? "prior" : ""),
              name,
            ]
            return series.length === 1
              ? h.span.key(name).children(label)
              : h.button
                  .attr("type", "button")
                  .attr("title", pinned === name ? "Show all series" : "Highlight " + name)
                  .attr("aria-pressed", pinned === name ? "true" : "false")
                  .on("pointerenter", PlotMessage.EnteredLegend({ name }))
                  .on("pointerleave", PlotMessage.LeftLegend())
                  .on("click", PlotMessage.ClickedLegend({ name, index: i }))
                  .key(name)
                  .children(label)
          }),
        ),
      marks.length > 0 &&
        h.ul
          .class("studio-annotations")
          .children(
            marks.map(({ date, text }, i) => h.li.key(String(i)).children(h.b(tick(date)), " ", text)),
          ),
      onDrill && h.small.class("studio-drill-hint").children("Select a point to inspect people."),
    )
  },
})

// Discrete steps let us choose a contrasting foreground per shade, including
// around the midpoint where white text can disappear on an interpolated ramp.
const sea = [
  "#f1f6f3",
  "#ddf0e9",
  "#bce6da",
  "#90d4c3",
  "#64c1ae",
  "#40af9e",
  "#14786e",
  "#106165",
  "#17465e",
]
const diverging = [
  "#903a1a",
  "#ac481f",
  "#f2ad7e",
  "#fbe1ca",
  "#f7f6f0",
  "#c6e9de",
  "#75c6b5",
  "#14786e",
  "#17465e",
]

function Heatmap<M>(h: UI<M>, { data, format, onDrill }: Options<M> & { data: Plot }) {
  const { labels, series, high, low, grouped } = data
  const cohorts = series.every(([, items]) =>
    items.every(({ row }) => typeof row.retained === "number" && typeof row.eligible === "number"),
  )
  const signed = low < 0
  const ramp = signed ? diverging : sea
  const limit = format === "percent" && !signed && high <= 100 ? 100 : Math.max(high, -low)
  const step = (v: number) => Math.round(signed ? 4 + 4 * (v / limit) : 8 * (v / limit))
  return h.div.class("studio-matrix").children(
    h.div.class("matrix-key").children(
      cohorts && h.b("Retained / eligible"),
      h.span(formatted(signed ? -limit : 0, format, true)),
      h.span
        .class("matrix-swatches")
        .attr("aria-hidden", "true")
        .children(ramp.map((background) => h.i.prop("style", css({ background })).key(background))),
      h.span(formatted(limit, format, true)),
    ),
    h.div.class("studio-heat table-wrap").children(
      h.table(
        h.thead(
          h.tr(
            h.th.attr("scope", "col").children(cohorts ? "Cohort" : "Series"),
            labels.map((label) => h.th.attr("scope", "col").key(label).children(label)),
          ),
        ),
        h.tbody(
          series.map(([name, items]) => {
            const points = new Map(items.map((p) => [p.index, p]))
            return h.tr.key(name).children(
              h.th.attr("scope", "row").children(name),
              labels.map((label, i) => {
                const p = points.get(i)
                if (!p)
                  return h.td.class("matrix-empty").attr("title", "No observation").key(label).children("—")
                const shade = step(p.value)
                const text = formatted(p.value, format)
                const basis = cohorts
                  ? count(Number(p.row.retained)) + " / " + count(Number(p.row.eligible))
                  : ""
                const content = [text, cohorts && h.small(basis)]
                const info = name + " · " + label + " · " + text + (basis ? " · " + basis + " retained" : "")
                return h.td
                  .attr("title", info)
                  .prop(
                    "style",
                    css({
                      background: ramp[shade],
                      color: shade >= (signed ? 7 : 6) || (signed && shade <= 1) ? "white" : "#102a40",
                    }),
                  )
                  .key(label)
                  .children(
                    onDrill
                      ? h.button
                          .attr("type", "button")
                          .attr("aria-label", info + " · Inspect people")
                          .on("click", () => onDrill(label, grouped ? name : undefined))
                          .children(content)
                      : h.span(content),
                  )
              }),
            )
          }),
        ),
      ),
    ),
  )
}

const share = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })

const DistributionMessage = UiSchema.TaggedEnum({
  ToggledOrder: {},
  FocusedSlice: { index: Schema.Number },
  LeftSlice: {},
  ClickedPeople: People,
})
const Distribution = Html.component({
  name: "Distribution",
  props: Figure,
  events: ChartEvents,
  model: Schema.Struct({ sorted: Schema.Boolean, active: Schema.UndefinedOr(Schema.Number) }),
  message: DistributionMessage,
}).make({
  init: () => ({ sorted: false, active: undefined }),
  update: {
    ToggledOrder: ($) => $.evolve({ sorted: !$.model.sorted, active: undefined }),
    FocusedSlice: ($, { index }) => $.evolve({ active: index }),
    LeftSlice: ($) => $.evolve({ active: undefined }),
    ClickedPeople: ($, { label, segment }) => $.emit(ChartEvents.RequestedPeople({ label, segment })),
  },
  view: (h, { sorted, active }) => {
    const { data, mode, drill: onDrill, format } = h.props
    const { series, labels, low, high, grouped } = data
    const circle = mode === "pie" || mode === "donut"
    const points = series
      .flatMap(([name, items], s) => items.map((p) => ({ ...p, name, s })))
      .sort((a, b) => (circle || sorted ? b.value - a.value : a.index - b.index))
    const total = points.reduce((n, p) => n + p.value, 0)
    const hasShares = circle && total > 0 && Number.isFinite(total)
    const selected = active !== undefined ? points[active] : undefined
    const describe = (p: (typeof points)[number]) => (grouped ? p.name + " · " : "") + labels[p.index]
    const choose = (p: (typeof points)[number]) =>
      onDrill
        ? DistributionMessage.ClickedPeople({ label: labels[p.index], segment: grouped ? p.name : null })
        : undefined
    let offset = 0
    return h.div.class(circle ? "studio-distribution circle" : "studio-distribution").children(
      hasShares &&
        h.div.class("studio-ring").children(
          h.svg
            .attr("viewBox", "-21 -21 42 42")
            .attr("role", "img")
            .attr("aria-label", mode === "pie" ? "Pie chart" : "Donut chart")
            .children(
              points.map((p, i) => {
                const length = (p.value / total) * 100
                const start = offset
                offset += length
                return h.circle
                  .attr("transform", "rotate(-90)")
                  .attr("r", String(mode === "pie" ? 10 : 16))
                  .attr("pathLength", "100")
                  .attr("fill", "none")
                  .attr("stroke", color(i))
                  .attr("stroke-width", String(mode === "pie" ? 20 : 8))
                  .attr("stroke-dasharray", length + " " + (100 - length))
                  .attr("stroke-dashoffset", String(-start))
                  .attr("opacity", String(!selected || i === active ? 1 : 0.25))
                  .on("pointerenter", DistributionMessage.FocusedSlice({ index: i }))
                  .on("pointerleave", DistributionMessage.LeftSlice())
                  .on("click", () => choose(p))
                  .key(String(i))
                  .children(
                    h
                      .el("title")
                      .children(
                        describe(p) +
                          " · " +
                          formatted(p.value, format) +
                          " · " +
                          share.format(p.value / total),
                      ),
                  )
              }),
            ),
          mode === "donut" &&
            h.div
              .class("ring-label")
              .children(
                h.strong(
                  String(
                    selected
                      ? share.format(selected.value / total)
                      : format === "percent"
                        ? points.length
                        : formatted(total, format, true),
                  ),
                ),
                h.small(selected ? "of total" : format === "percent" ? "parts" : "Total"),
              ),
        ),
      h.div.class("studio-ranks").children(
        mode === "horizontal" &&
          points.length > 1 &&
          h.button
            .class("rank-order")
            .attr("type", "button")
            .on("click", DistributionMessage.ToggledOrder())
            .children(sorted ? "Restore query order" : "Sort by value"),
        points.map((p, i) => {
          const content = [
            circle && h.i.prop("style", css({ background: color(i) })),
            h.span(describe(p)),
            !circle &&
              h.span
                .class("rank-track")
                .attr("aria-hidden", "true")
                .children(
                  h.i.prop("style", css({ background: color(p.s), ...barBounds(p.value, low, high) })),
                  low < 0 && high > 0 && h.b.prop("style", css({ left: (-low / (high - low)) * 100 + "%" })),
                ),
            h.strong(formatted(p.value, format)),
            hasShares && format !== "percent" && h.small(share.format(p.value / total)),
          ]
          const focus = () => (hasShares ? DistributionMessage.FocusedSlice({ index: i }) : undefined)
          const blur = () => (hasShares ? DistributionMessage.LeftSlice() : undefined)
          const className = active === i && hasShares ? "rank-row linked" : "rank-row"
          return onDrill
            ? h.button
                .attr("type", "button")
                .class(className)
                .on("click", () => choose(p))
                .on("pointerenter", focus)
                .on("pointerleave", blur)
                .on("focus", focus)
                .on("blur", blur)
                .key(String(i))
                .children(content)
            : h.div
                .class(className)
                .attr("tabindex", attribute(hasShares ? 0 : undefined))
                .on("pointerenter", focus)
                .on("pointerleave", blur)
                .on("focus", focus)
                .on("blur", blur)
                .key(String(i))
                .children(content)
        }),
      ),
    )
  },
})

export function Chart<M>(h: UI<M>, { rows, columns, mode, onDrill, ...options }: Options<M>) {
  const onEmit = ({ label, segment }: typeof ChartEvents.Type) => onDrill?.(label, segment ?? undefined)
  const base = { rows, columns, ...options, drill: !!onDrill }
  if (mode === "journey") return JourneyChart(h, { props: base, onEmit })
  if (mode === "flow") return FlowChart(h, { props: base, onEmit })
  if (mode === "number" && rows.length === 1) {
    const n = columns.includes("value")
      ? rows[0].value
      : Object.values(rows[0]).find((v) => typeof v === "number")
    if (typeof n === "number") {
      const text = h.strong.class("studio-number").children(formatted(n, options.format))
      const { label, series } = rows[0]
      return onDrill && label != null
        ? h.button
            .attr("type", "button")
            .class("ghost")
            .on("click", () => onDrill?.(String(label), series == null ? undefined : String(series)))
            .children(text)
        : text
    }
  }
  if (mode !== "table" && mode !== "number") {
    const data = plot(rows, columns, mode)
    if (data) {
      const props = { data, mode, ...options, drill: !!onDrill && mode !== "cumulative" }
      if (mode === "heatmap") return Heatmap(h, { ...props, rows, columns, onDrill })
      if (mode === "funnel") {
        if (data.low >= 0) return FunnelChart(h, { rows, columns, ...options, onDrill })
      } else if (mode === "horizontal" || mode === "pie" || mode === "donut") {
        if (mode === "horizontal" || data.low >= 0) return Distribution(h, { props, onEmit })
      } else return PlotChart(h, { props, onEmit })
    }
  }
  return DataTable(h, { props: base, onEmit })
}
