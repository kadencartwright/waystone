import { JourneyChart } from "./journey-chart"
import { FlowChart, initialFlowState } from "./flow-chart"
import { FunnelChart } from "./funnel-chart"
import { screen } from "./screen"
import { ArrowLeft, ArrowRight } from "./icons"
import { count } from "./ui"
import type { ValueFormat } from "../core/insights"
import "./studio-chart.css"

import type { Row, Chart as Display } from "../core/studio"
import { formatted } from "./chart-format"
const colors = ["#17465e", "#ef6026", "#128378", "#bd8026", "#3579a3", "#a84656", "#647842", "#874827"]
const display = (value: unknown) =>
  typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)

type Options = {
  truncated?: boolean
  format?: ValueFormat
  onDrill?: (label: string, series?: string) => void
  annotations?: { date: string; text: string }[]
}
type Sort = { column: string; order: "ascending" | "descending" }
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

export const DataTable = screen(
  "DataTable",
  (_: { columns: string[]; rows: Row[] } & Options) => ({ page: 0, sort: undefined as Sort | undefined }),
  (ui, { columns, rows, onDrill, format }) => {
    const [page, select] = ui.bind("page")
    const [sort, setSort] = ui.bind("sort")
    const drill = columns.includes("label") && onDrill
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
    return (
      <div className="studio-table">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {columns.map((column) => {
                  const order = sort?.column === column ? sort.order : undefined
                  return (
                    <th
                      scope="col"
                      key={column}
                      aria-sort={order}
                      className={measures.has(column) ? "measure" : ""}
                    >
                      {rows.length < 2 ? (
                        column
                      ) : (
                        <button
                          type="button"
                          title={order === "descending" ? "Restore query order" : "Sort by " + column}
                          onClick={() => {
                            select(0)
                            setSort(
                              order === "descending"
                                ? undefined
                                : { column, order: order ? "descending" : "ascending" },
                            )
                          }}
                        >
                          {column}
                          <span aria-hidden="true">{order === "ascending" ? "↑" : order ? "↓" : "↕"}</span>
                        </button>
                      )}
                    </th>
                  )
                })}
                {drill && <th scope="col">Inspect</th>}
              </tr>
            </thead>
            <tbody>
              {ordered.slice(start, end).map((row, i) => (
                <tr key={start + i}>
                  {columns.map((column) => {
                    const v = row[column]
                    return (
                      <td key={column} className={measures.has(column) ? "measure" : ""}>
                        {column === "value" && hasBars && typeof v === "number" && (
                          <i
                            className={v < 0 ? "table-bar negative" : "table-bar"}
                            aria-hidden="true"
                            style={barBounds(v, low, high)}
                          />
                        )}
                        {v == null ? (
                          <small>NULL</small>
                        ) : column === "value" && format && typeof v === "number" ? (
                          formatted(v, format)
                        ) : (
                          display(v)
                        )}
                      </td>
                    )
                  })}
                  {drill && (
                    <td>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          drill(String(row.label), row.series == null ? undefined : String(row.series))
                        }
                      >
                        People
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!rows.length && <p>No rows match this query.</p>}
        {pages > 1 && (
          <div className="between">
            <small>
              {count(start + 1)}–{count(end)} of {count(rows.length)}
            </small>
            <div className="inline">
              <button
                type="button"
                className="icon"
                aria-label="Previous rows"
                disabled={!start}
                onClick={() => select(start / length - 1)}
              >
                <ArrowLeft />
              </button>
              <button
                type="button"
                className="icon"
                aria-label="Next rows"
                disabled={end === rows.length}
                onClick={() => select(start / length + 1)}
              >
                <ArrowRight />
              </button>
            </div>
          </div>
        )}
      </div>
    )
  },
)

type Point = { index: number; value: number; base: number; row: Row }
type Plot = {
  labels: string[]
  series: [string, Point[]][]
  low: number
  high: number
  grouped: boolean
  numericX: boolean
}
type Figure = Options & { data: Plot; mode: Display }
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
  const positive = Array(labels.length).fill(0)
  const negative = Array(labels.length).fill(0)
  let low = 0,
    high = 0
  for (const points of series.values()) {
    points.sort((a, b) => a.index - b.index)
    let total = 0
    for (const p of points) {
      if (mode === "cumulative") p.value = total += p.value
      if (mode === "stacked") {
        const baseline = p.value < 0 ? negative : positive
        p.base = baseline[p.index]
        baseline[p.index] += p.value
      }
      low = Math.min(low, p.value + p.base)
      high = Math.max(high, p.value + p.base)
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

const PlotChart = screen(
  "PlotChart",
  (_: Figure) => ({
    focus: undefined as number | undefined,
    active: 0,
    pinned: undefined as string | undefined,
    preview: undefined as string | undefined,
  }),
  (ui, { data, mode, format, onDrill, annotations = [] }) => {
    const [focus, setFocus] = ui.bind("focus")
    const [active, choose] = ui.bind("active")
    const [pinned, pin] = ui.bind("pinned")
    const [preview, previewSeries] = ui.bind("preview")
    const { labels, series, low, high, grouped, numericX } = data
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
    function inspect(index: number, s: number) {
      const item = series[s]
      if (item?.[1].some((p) => p.index === index)) onDrill?.(labels[index], grouped ? item[0] : undefined)
    }
    function locate(event: { currentTarget: HTMLDivElement; clientX: number; clientY: number }) {
      const box = event.currentTarget.getBoundingClientRect()
      const offset = ((event.clientX - box.left) / box.width) * 100
      const pointer = event.clientY - box.top
      let index = Math.max(0, Math.min(labels.length - 1, Math.floor(offset / groupWidth)))
      let nearest = 0,
        distance = Infinity
      series.forEach(([, items], s) => {
        for (const point of items) {
          if (!numericX && point.index !== index) continue
          const top = y(point.base + point.value)
          const bottom = y(point.base)
          const delta = numericX
            ? Math.hypot(((x(point.index) - offset) * box.width) / 100, pointer - top)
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
      setFocus(index)
      choose(nearest)
      return { index, nearest }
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
    return (
      <div className="studio-plot">
        <div className="studio-scale" aria-hidden="true">
          {grid.map((n, i) => (
            <div key={i} style={{ top: y(n) + "px" }}>
              <span>{formatted(n, format, true)}</span>
            </div>
          ))}
        </div>
        <div
          className="studio-frame"
          tabIndex={0}
          role="group"
          aria-label={
            "Chart. Use left and right arrows to inspect values." +
            (series.length > 1 && !numericX ? " Use up and down to select a series." : "") +
            (onDrill ? " Press Enter to inspect people." : "")
          }
          onPointerMove={locate}
          onClick={(e) => {
            const { index, nearest } = locate(e)
            inspect(index, nearest)
          }}
          onPointerLeave={() => setFocus(undefined)}
          onFocus={() => setFocus(0)}
          onBlur={() => setFocus(undefined)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setFocus(undefined)
              pin(undefined)
            }
            if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") e.preventDefault()
            if (e.key === "Home") setFocus(0)
            if (e.key === "End") setFocus(labels.length - 1)
            if (e.key === "ArrowRight") setFocus(Math.min(labels.length - 1, (cursor ?? -1) + 1))
            if (e.key === "ArrowLeft") setFocus(Math.max(0, (cursor ?? labels.length) - 1))
            if (e.key === "ArrowUp") choose(Math.max(0, selected - 1))
            if (e.key === "ArrowDown") choose(Math.min(series.length - 1, selected + 1))
            if (e.key === "Enter" && cursor !== undefined) {
              e.preventDefault()
              inspect(cursor, selected)
            }
          }}
        >
          <svg width="100%" height="160" aria-hidden="true">
            {grid.map(
              (n, i) =>
                n !== 0 && (
                  <line
                    key={"grid-" + i}
                    x2="100%"
                    y1={y(n)}
                    y2={y(n)}
                    stroke="#d4deda"
                    strokeDasharray="3 4"
                  />
                ),
            )}
            <line x2="100%" y1={y(0)} y2={y(0)} stroke="#95abae" />
            {cursor !== undefined && (
              <line
                x1={x(cursor) + "%"}
                x2={x(cursor) + "%"}
                y2="160"
                stroke="#6a8288"
                strokeDasharray="3 2"
              />
            )}
            {series.map(([name, items], s) => {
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
              return (
                <g
                  key={"series-" + name}
                  fill={color(s)}
                  opacity={emphasized < 0 || emphasized === s ? 1 : highlight >= 0 ? 0.18 : 0.5}
                >
                  {!bars && mode !== "scatter" && (
                    <svg viewBox="0 0 100 160" preserveAspectRatio="none" overflow="visible">
                      {mode === "area" && <path d={line(true)} opacity=".16" />}
                      <path
                        d={line(false)}
                        fill="none"
                        stroke={color(s)}
                        strokeWidth={emphasized === s ? 3 : 2.35}
                        strokeDasharray={previous(name) ? "5 4" : undefined}
                        vectorEffect="non-scaling-stroke"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    </svg>
                  )}
                  {items.map(({ index, value, base }, i) =>
                    bars ? (
                      <rect
                        key={index}
                        x={x(index) - groupWidth * 0.34 + (stacked ? 0 : s * band) + "%"}
                        width={band * 0.94 + "%"}
                        y={y(base + Math.max(0, value))}
                        height={Math.abs(y(base + value) - y(base))}
                        rx={stacked ? 0 : 2.5}
                        opacity={cursor === undefined || cursor === index ? 1 : 0.65}
                      />
                    ) : (
                      <circle
                        key={index}
                        cx={x(index) + "%"}
                        cy={y(value)}
                        r={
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
                                : 0
                        }
                        opacity={mode === "scatter" && cursor !== index ? 0.72 : 1}
                        stroke="white"
                        strokeWidth="1.4"
                      />
                    ),
                  )}
                </g>
              )
            })}
            {marks.map(({ date, text }, i) => {
              const at = x(labels.indexOf(date)) + "%"
              return (
                <g key={"annotation-" + i}>
                  <title>{date + " · " + text}</title>
                  <line x1={at} x2={at} y2={160} stroke="#bd632e" strokeDasharray="3 3" />
                  <circle cx={at} cy={0} r={4} fill="#d9521e" stroke="white" />
                </g>
              )
            })}
          </svg>
          {cursor !== undefined && (
            <div
              className="studio-tip"
              role="status"
              style={x(cursor) > 50 ? { left: "2%" } : { right: "2%" }}
            >
              <strong>{labels[cursor]}</strong>
              {details.slice(0, 4).map(({ name, point, s }) => (
                <div key={name} className={s === selected ? "active-series" : ""}>
                  <i style={{ background: color(s) }} />
                  <span>{name}</span>
                  <b>{point ? formatted(point.value, format) : "—"}</b>
                </div>
              ))}
              {details.length > 4 && <span>+{details.length - 4} more</span>}
            </div>
          )}
        </div>
        <div className={!numericX && labels.length <= 5 ? "studio-domain all-labels" : "studio-domain"}>
          {domain.map((label, i) => (
            <span key={i} title={label}>
              {tick(label)}
            </span>
          ))}
        </div>
        {(series.length > 1 || series[0][0] !== "value") && (
          <div className="studio-legend">
            {series.map(([name], i) => {
              const label = (
                <>
                  <i style={{ background: color(i) }} className={!bars && previous(name) ? "prior" : ""} />
                  {name}
                </>
              )
              return series.length === 1 ? (
                <span key={name}>{label}</span>
              ) : (
                <button
                  key={name}
                  type="button"
                  title={pinned === name ? "Show all series" : "Highlight " + name}
                  aria-pressed={pinned === name}
                  onPointerEnter={() => previewSeries(name)}
                  onPointerLeave={() => previewSeries(undefined)}
                  onClick={() => {
                    previewSeries(undefined)
                    pin(pinned === name ? undefined : name)
                    choose(i)
                  }}
                >
                  {label}
                </button>
              )
            })}
          </div>
        )}
        {marks.length > 0 && (
          <ul className="studio-annotations">
            {marks.map(({ date, text }, i) => (
              <li key={i}>
                <b>{tick(date)}</b> {text}
              </li>
            ))}
          </ul>
        )}
        {onDrill && <small className="studio-drill-hint">Select a point to inspect people.</small>}
      </div>
    )
  },
)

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

function Heatmap({ data, format, onDrill }: Figure) {
  const { labels, series, high, low, grouped } = data
  const cohorts = series.every(([, items]) =>
    items.every(({ row }) => typeof row.retained === "number" && typeof row.eligible === "number"),
  )
  const signed = low < 0
  const ramp = signed ? diverging : sea
  const limit = format === "percent" && !signed && high <= 100 ? 100 : Math.max(high, -low)
  const step = (v: number) => Math.round(signed ? 4 + 4 * (v / limit) : 8 * (v / limit))
  return (
    <div className="studio-matrix">
      <div className="matrix-key">
        {cohorts && <b>Retained / eligible</b>}
        <span>{formatted(signed ? -limit : 0, format, true)}</span>
        <span className="matrix-swatches" aria-hidden="true">
          {ramp.map((background) => (
            <i key={background} style={{ background }} />
          ))}
        </span>
        <span>{formatted(limit, format, true)}</span>
      </div>
      <div className="studio-heat table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{cohorts ? "Cohort" : "Series"}</th>
              {labels.map((label) => (
                <th scope="col" key={label}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {series.map(([name, items]) => {
              const points = new Map(items.map((p) => [p.index, p]))
              return (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  {labels.map((label, i) => {
                    const p = points.get(i)
                    if (!p)
                      return (
                        <td key={label} className="matrix-empty" title="No observation">
                          —
                        </td>
                      )
                    const shade = step(p.value)
                    const text = formatted(p.value, format)
                    const basis = cohorts
                      ? count(Number(p.row.retained)) + " / " + count(Number(p.row.eligible))
                      : ""
                    const content = (
                      <>
                        {text}
                        {cohorts && <small>{basis}</small>}
                      </>
                    )
                    const info =
                      name + " · " + label + " · " + text + (basis ? " · " + basis + " retained" : "")
                    return (
                      <td
                        key={label}
                        title={info}
                        style={{
                          background: ramp[shade],
                          color: shade >= (signed ? 7 : 6) || (signed && shade <= 1) ? "white" : "#102a40",
                        }}
                      >
                        {onDrill ? (
                          <button
                            type="button"
                            aria-label={info + " · Inspect people"}
                            onClick={() => onDrill(label, grouped ? name : undefined)}
                          >
                            {content}
                          </button>
                        ) : (
                          <span>{content}</span>
                        )}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const share = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })

const Distribution = screen(
  "Distribution",
  (_: Figure) => ({ sorted: false, active: undefined as number | undefined }),
  (ui, { data, mode, onDrill, format }) => {
    const { series, labels, low, high, grouped } = data
    const [sorted, sort] = ui.bind("sorted")
    const [active, setActive] = ui.bind("active")
    const circle = mode === "pie" || mode === "donut"
    const points = series
      .flatMap(([name, items], s) => items.map((p) => ({ ...p, name, s })))
      .sort((a, b) => (circle || sorted ? b.value - a.value : a.index - b.index))
    const total = points.reduce((n, p) => n + p.value, 0)
    const hasShares = circle && total > 0 && Number.isFinite(total)
    const selected = active !== undefined ? points[active] : undefined
    const describe = (p: (typeof points)[number]) => (grouped ? p.name + " · " : "") + labels[p.index]
    const choose = (p: (typeof points)[number]) => onDrill?.(labels[p.index], grouped ? p.name : undefined)
    let offset = 0
    return (
      <div className={circle ? "studio-distribution circle" : "studio-distribution"}>
        {hasShares && (
          <div className="studio-ring">
            <svg viewBox="-21 -21 42 42" role="img" aria-label={mode === "pie" ? "Pie chart" : "Donut chart"}>
              {points.map((p, i) => {
                const length = (p.value / total) * 100
                const start = offset
                offset += length
                return (
                  <circle
                    key={i}
                    transform="rotate(-90)"
                    r={mode === "pie" ? 10 : 16}
                    pathLength={100}
                    fill="none"
                    stroke={color(i)}
                    strokeWidth={mode === "pie" ? 20 : 8}
                    strokeDasharray={length + " " + (100 - length)}
                    strokeDashoffset={-start}
                    opacity={!selected || i === active ? 1 : 0.25}
                    onPointerEnter={() => setActive(i)}
                    onPointerLeave={() => setActive(undefined)}
                    onClick={() => choose(p)}
                  >
                    <title>
                      {describe(p) +
                        " · " +
                        formatted(p.value, format) +
                        " · " +
                        share.format(p.value / total)}
                    </title>
                  </circle>
                )
              })}
            </svg>
            {mode === "donut" && (
              <div className="ring-label">
                <strong>
                  {selected
                    ? share.format(selected.value / total)
                    : format === "percent"
                      ? points.length
                      : formatted(total, format, true)}
                </strong>
                <small>{selected ? "of total" : format === "percent" ? "parts" : "Total"}</small>
              </div>
            )}
          </div>
        )}
        <div className="studio-ranks">
          {mode === "horizontal" && points.length > 1 && (
            <button className="rank-order" type="button" onClick={() => sort(!sorted)}>
              {sorted ? "Restore query order" : "Sort by value"}
            </button>
          )}
          {points.map((p, i) => {
            const content = (
              <>
                {circle && <i style={{ background: color(i) }} />}
                <span>{describe(p)}</span>
                {!circle && (
                  <span className="rank-track" aria-hidden="true">
                    <i style={{ background: color(p.s), ...barBounds(p.value, low, high) }} />
                    {low < 0 && high > 0 && <b style={{ left: (-low / (high - low)) * 100 + "%" }} />}
                  </span>
                )}
                <strong>{formatted(p.value, format)}</strong>
                {hasShares && format !== "percent" && <small>{share.format(p.value / total)}</small>}
              </>
            )
            const hover = hasShares
              ? {
                  onPointerEnter: () => setActive(i),
                  onPointerLeave: () => setActive(undefined),
                  onFocus: () => setActive(i),
                  onBlur: () => setActive(undefined),
                }
              : {}
            const className = active === i && hasShares ? "rank-row linked" : "rank-row"
            return onDrill ? (
              <button type="button" className={className} key={i} onClick={() => choose(p)} {...hover}>
                {content}
              </button>
            ) : (
              <div key={i} className={className} tabIndex={hasShares ? 0 : undefined} {...hover}>
                {content}
              </div>
            )
          })}
        </div>
      </div>
    )
  },
)

const Paths = screen(
  "Paths",
  (_: Parameters<typeof FlowChart>[0]) => ({ state: initialFlowState }),
  (ui, props) => {
    const [state, change] = ui.bind("state")
    return <FlowChart {...props} state={state} change={change} />
  },
)

export function Chart({
  rows,
  columns,
  mode,
  ...options
}: { rows: Row[]; columns: string[]; mode: Display } & Options) {
  if (mode === "journey") return <JourneyChart rows={rows} columns={columns} {...options} />
  if (mode === "flow") return <Paths rows={rows} columns={columns} {...options} />
  if (mode === "number" && rows.length === 1) {
    const n = columns.includes("value")
      ? rows[0].value
      : Object.values(rows[0]).find((v) => typeof v === "number")
    if (typeof n === "number") {
      const text = <strong className="studio-number">{formatted(n, options.format)}</strong>
      const { label, series } = rows[0]
      return options.onDrill && label != null ? (
        <button
          type="button"
          className="ghost"
          onClick={() => options.onDrill?.(String(label), series == null ? undefined : String(series))}
        >
          {text}
        </button>
      ) : (
        text
      )
    }
  }
  if (mode !== "table" && mode !== "number") {
    const data = plot(rows, columns, mode)
    if (data) {
      const props = { data, mode, ...options }
      if (mode === "heatmap") return <Heatmap {...props} />
      if (mode === "funnel") {
        if (data.low >= 0) return <FunnelChart rows={rows} columns={columns} {...options} />
      } else if (mode === "horizontal" || mode === "pie" || mode === "donut") {
        if (mode === "horizontal" || data.low >= 0) return <Distribution {...props} />
      } else return <PlotChart {...props} onDrill={mode === "cumulative" ? undefined : options.onDrill} />
    }
  }
  return <DataTable columns={columns} rows={rows} {...options} />
}
