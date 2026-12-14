import { ArrowLeft, ArrowRight } from "lucide-react"
import { useState } from "react"
import { count } from "./ui"
import type { ValueFormat } from "../core/insights"
import "./studio-chart.css"

import type { Row, Chart as Display } from "../core/studio"
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 3 })
const colors = ["#17465e", "#ef6026", "#128378", "#bd8026", "#3579a3", "#a84656", "#647842", "#874827"]
const display = (value: unknown) =>
  typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)

type Options = {
  format?: ValueFormat
  onDrill?: (label: string, series?: string) => void
  annotations?: { date: string; text: string }[]
}
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" })
function formatted(n: number, format?: ValueFormat, short = false) {
  const text = short ? compact.format(n) : n.toLocaleString()
  if (format === "percent") return text + "%"
  if (format === "usd") return short ? "$" + text : currency.format(n)
  if (format === "duration") {
    const unit = Math.abs(n) >= 3600 ? 3600 : Math.abs(n) >= 60 ? 60 : 1
    return (
      (n / unit).toLocaleString(undefined, { maximumFractionDigits: 2 }) +
      (unit === 3600 ? " h" : unit === 60 ? " min" : " s")
    )
  }
  return text
}

export function DataTable({ columns, rows, onDrill, format }: { columns: string[]; rows: Row[] } & Options) {
  const [page, select] = useState(0)
  const drill = columns.includes("label") && onDrill
  const length = 12
  const pages = Math.ceil(rows.length / length)
  const start = Math.max(0, Math.min(pages - 1, page)) * length
  const end = Math.min(start + length, rows.length)
  return (
    <div className="studio-table">
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {columns.map((column) => (
                <th scope="col" key={column}>
                  {column}
                </th>
              ))}
              {drill && <th scope="col">Inspect</th>}
            </tr>
          </thead>
          <tbody>
            {rows.slice(start, end).map((row, i) => (
              <tr key={start + i}>
                {columns.map((column) => (
                  <td key={column}>
                    {row[column] == null ? (
                      <small>NULL</small>
                    ) : column === "value" && format && typeof row[column] === "number" ? (
                      formatted(row[column], format)
                    ) : (
                      display(row[column])
                    )}
                  </td>
                ))}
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
              className="icon"
              aria-label="Previous rows"
              disabled={!start}
              onClick={() => select(start / length - 1)}
            >
              <ArrowLeft />
            </button>
            <button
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
}

type Point = { index: number; value: number; base: number }
type Plot = { labels: string[]; series: [string, Point[]][]; low: number; high: number; grouped: boolean }
type Figure = Options & { data: Plot; mode: Display }
const color = (index: number) => colors[index] ?? `hsl(${(index * 137.5) % 360},46%,41%)`

// Keep query order. Null measurements (for example a zero denominator) leave
// a gap in the chart. Never replace an undefined rate with an observed zero.
function plot(rows: Row[], columns: string[], mode: Display): Plot | undefined {
  const value = columns.includes("value")
    ? "value"
    : columns.findLast((key) => typeof rows[0]?.[key] === "number")
  const label = columns.includes("label") ? "label" : columns.find((key) => key !== value && key !== "series")
  if (!value || !label || !rows.length) return
  const labels = new Map<string, number>()
  const series = new Map<string, Point[]>()
  const grouped = columns.includes("series")
  for (const row of rows) {
    const n = row[value]
    const slot = display(row[label])
    const name = grouped ? display(row.series) : value
    if (!labels.has(slot)) labels.set(slot, labels.size)
    const index = labels.get(slot)!
    if (n === null) continue
    if (typeof n !== "number" || !Number.isFinite(n)) return
    const items = series.get(name) ?? []
    if (items.some((p) => p.index === index)) return
    items.push({ index, value: n, base: 0 })
    series.set(name, items)
  }
  if (!series.size || labels.size > 366 || series.size > (mode === "heatmap" ? 120 : 24)) return
  const positive = Array(labels.size).fill(0)
  const negative = Array(labels.size).fill(0)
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
  return {
    labels: [...labels.keys()],
    series: [...series.entries()],
    low,
    high: high === low ? 1 : high,
    grouped,
  }
}

function PlotChart({ data, mode, format, onDrill, annotations = [] }: Figure) {
  const [focus, setFocus] = useState<number>()
  const [active, choose] = useState(0)
  const { labels, series, low, high, grouped } = data
  const bars = mode === "bar" || mode === "stacked"
  const stacked = mode === "stacked"
  const cursor = focus !== undefined && focus < labels.length ? focus : undefined
  const y = (v: number) => (160 * (high - v)) / (high - low)
  const groupWidth = 100 / labels.length
  const x = (i: number) => (i + 0.5) * groupWidth
  const band = (groupWidth * 0.68) / (stacked ? 1 : series.length)
  const selected = Math.min(active, series.length - 1)
  const inspect = (index: number, s: number) => {
    const [name, items] = series[s]
    if (items.some((p) => p.index === index)) onDrill?.(labels[index], grouped ? name : undefined)
  }
  function locate(event: React.MouseEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    const offset = ((event.clientX - box.left) / box.width) * 100
    const index = Math.max(0, Math.min(labels.length - 1, Math.floor(offset / groupWidth)))
    const pointer = event.clientY - box.top
    let nearest = 0,
      distance = Infinity
    series.forEach(([, items], s) => {
      const point = items.find((p) => p.index === index)
      if (!point) return
      const top = y(point.base + point.value)
      const bottom = y(point.base)
      const delta = stacked
        ? Math.max(0, Math.min(top, bottom) - pointer, pointer - Math.max(top, bottom))
        : bars
          ? Math.abs(offset - (x(index) - groupWidth * 0.34 + (s + 0.5) * band))
          : Math.abs(pointer - top)
      if (delta < distance) {
        nearest = s
        distance = delta
      }
    })
    setFocus(index)
    choose(nearest)
    return { index, nearest }
  }
  const marks = annotations.filter((a) => labels.includes(a.date))
  return (
    <div className="studio-plot">
      <div className="studio-scale" aria-hidden="true">
        {[high, low + (high - low) / 2, low].map((n, i) => (
          <span key={i}>{formatted(n, format, true)}</span>
        ))}
      </div>
      <div
        className="studio-frame"
        tabIndex={0}
        role="group"
        aria-label={
          "Chart. Use left and right arrows to inspect values, up and down to select a series." +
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
          if (e.key === "Escape") setFocus(undefined)
          if (e.key.startsWith("Arrow")) e.preventDefault()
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
          <line x2="100%" y1={y(0)} y2={y(0)} stroke="#c4d0d1" />
          {series.map(([name, items], s) => {
            const line = items
              .map(
                ({ index, value }, i) =>
                  (i > 0 && items[i - 1].index + 1 === index ? "L" : "M") + x(index) + " " + y(value),
              )
              .join(" ")
            return (
              <g key={name} fill={color(s)}>
                {!bars && mode !== "scatter" && (
                  <svg viewBox="0 0 100 160" preserveAspectRatio="none" overflow="visible">
                    {mode === "area" &&
                      items
                        .slice(1)
                        .map(
                          ({ index, value }, i) =>
                            items[i].index + 1 === index && (
                              <path
                                key={index}
                                d={`M${x(index - 1)} ${y(0)} L${x(index - 1)} ${y(items[i].value)} L${x(index)} ${y(value)} L${x(index)} ${y(0)}Z`}
                                opacity=".15"
                              />
                            ),
                        )}
                    <path
                      d={line}
                      fill="none"
                      stroke={color(s)}
                      strokeWidth="2.5"
                      strokeDasharray={name.endsWith("Previous") ? "5 4" : undefined}
                      vectorEffect="non-scaling-stroke"
                      strokeLinejoin="round"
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
                      rx={stacked ? 0 : 2}
                      opacity={cursor === undefined || (cursor === index && s === selected) ? 1 : 0.55}
                    />
                  ) : (
                    <circle
                      key={index}
                      cx={x(index) + "%"}
                      cy={y(value)}
                      r={
                        cursor === index
                          ? s === selected
                            ? 5
                            : 4
                          : mode === "scatter" ||
                              items.length <= 18 ||
                              (items[i - 1]?.index !== index - 1 && items[i + 1]?.index !== index + 1)
                            ? 3.5
                            : 0
                      }
                      stroke="white"
                      strokeWidth="1.3"
                    />
                  ),
                )}
              </g>
            )
          })}
          {marks.map(({ date, text }, i) => {
            const at = x(labels.indexOf(date)) + "%"
            return (
              <g key={i}>
                <title>{date + " · " + text}</title>
                <line x1={at} x2={at} y2={160} stroke="#bd632e" strokeDasharray="3 3" />
                <circle cx={at} cy={0} r={4} fill="#bd632e" />
              </g>
            )
          })}
        </svg>
        {cursor !== undefined && (
          <div className="studio-tip" role="status" style={x(cursor) > 50 ? { left: "2%" } : { right: "2%" }}>
            <strong>{labels[cursor]}</strong>
            {marks
              .filter((a) => a.date === labels[cursor])
              .map(({ text }, i) => (
                <div key={i}>{text}</div>
              ))}
            {series.map(([name, items], s) => {
              const p = items.find((item) => item.index === cursor)
              return (
                <div key={name} className={s === selected ? "active-series" : ""}>
                  {name} · {p ? formatted(p.value, format) : "—"}
                </div>
              )
            })}
          </div>
        )}
      </div>
      <div className={labels.length <= 5 ? "studio-domain all-labels" : "studio-domain"}>
        {(labels.length <= 5
          ? labels
          : [labels[0], labels[Math.floor(labels.length / 2)], labels.at(-1)!]
        ).map((label) => (
          <span key={label} title={label}>
            {label}
          </span>
        ))}
      </div>
      {(series.length > 1 || series[0][0] !== "value") && (
        <div className="studio-legend">
          {series.map(([name], i) => (
            <span key={name}>
              <i style={{ background: color(i) }} />
              {name}
            </span>
          ))}
        </div>
      )}
      {onDrill && <small className="studio-drill-hint">Select a point to inspect people.</small>}
    </div>
  )
}

function Heatmap({ data, format, onDrill }: Figure) {
  const { labels, series, high, low, grouped } = data
  return (
    <div className="studio-heat table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Series</th>
            {labels.map((label) => (
              <th scope="col" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {series.map(([name, items]) => {
            const values = new Map(items.map((p) => [p.index, p.value]))
            return (
              <tr key={name}>
                <th scope="row">{name}</th>
                {labels.map((label, i) => {
                  const v = values.get(i)
                  if (v === undefined) return <td key={label}>—</td>
                  const ratio = (v - low) / (high - low)
                  const text = formatted(v, format)
                  return (
                    <td
                      key={label}
                      style={{
                        background: `hsl(177,49%,${96 - 74 * ratio}%)`,
                        color: ratio > 0.64 ? "white" : "#102a40",
                      }}
                    >
                      {onDrill ? (
                        <button
                          type="button"
                          aria-label={name + " · " + label + " · " + text + " · Inspect people"}
                          onClick={() => onDrill(label, grouped ? name : undefined)}
                        >
                          {text}
                        </button>
                      ) : (
                        text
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
  )
}

function Distribution({ data, mode, onDrill, format }: Figure) {
  const { series, labels, low, high, grouped } = data
  const circle = mode === "pie" || mode === "donut"
  const points = series
    .flatMap(([name, items], s) => items.map((p) => ({ ...p, name, s })))
    .sort((a, b) => a.index - b.index)
  const total = points.reduce((n, p) => n + p.value, 0)
  let offset = 0
  const describe = (p: (typeof points)[number]) => (grouped ? p.name + " · " : "") + labels[p.index]
  const choose = (p: (typeof points)[number]) => onDrill?.(labels[p.index], grouped ? p.name : undefined)
  return (
    <div className={circle ? "studio-distribution circle" : "studio-distribution"}>
      {circle && total > 0 && (
        <svg viewBox="-21 -21 42 42" role="img" aria-label={mode === "pie" ? "Pie chart" : "Donut chart"}>
          {points.map((p, i) => {
            const length = (p.value / total) * 100
            const start = offset
            offset += length
            return (
              <circle
                key={i}
                transform="rotate(-90)"
                r={mode === "pie" ? 10 : 15}
                pathLength={100}
                fill="none"
                stroke={color(i)}
                strokeWidth={mode === "pie" ? 20 : 10}
                strokeDasharray={length + " " + (100 - length)}
                strokeDashoffset={-start}
                onClick={() => choose(p)}
              >
                <title>{describe(p) + " · " + formatted(p.value, format)}</title>
              </circle>
            )
          })}
        </svg>
      )}
      <div className="studio-ranks">
        {points.map((p, i) => {
          const width = (Math.abs(p.value) / (high - low)) * 100
          const left =
            mode === "funnel" ? (100 - width) / 2 : ((Math.min(p.value, 0) - low) / (high - low)) * 100
          const content = (
            <>
              {circle && <i style={{ background: color(i) }} />}
              <span>{describe(p)}</span>
              {!circle && (
                <span className="rank-track">
                  <i style={{ background: color(p.s), left: left + "%", width: width + "%" }} />
                </span>
              )}
              <strong>{formatted(p.value, format)}</strong>
            </>
          )
          return onDrill ? (
            <button type="button" key={i} onClick={() => choose(p)}>
              {content}
            </button>
          ) : (
            <div key={i}>{content}</div>
          )
        })}
      </div>
    </div>
  )
}

export function Chart({
  rows,
  columns,
  mode,
  ...options
}: { rows: Row[]; columns: string[]; mode: Display } & Options) {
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
      if (mode === "horizontal" || mode === "funnel" || mode === "pie" || mode === "donut") {
        if (mode === "horizontal" || data.low >= 0) return <Distribution {...props} />
      } else return <PlotChart {...props} onDrill={mode === "cumulative" ? undefined : options.onDrill} />
    }
  }
  return <DataTable columns={columns} rows={rows} {...options} />
}
