import { ArrowLeft, ArrowRight } from "lucide-react"
import { useState } from "react"
import { count } from "./ui"

import type { Row, Chart as Display } from "../core/studio"
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 3 })
const colors = ["#17465e", "#ef6026", "#128378", "#bd8026", "#3579a3", "#a84656", "#647842", "#874827"]
const display = (value: unknown) =>
  typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)

export function DataTable({ columns, rows }: { columns: string[]; rows: Row[] }) {
  const [page, select] = useState(0)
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
            </tr>
          </thead>
          <tbody>
            {rows.slice(start, end).map((row, i) => (
              <tr key={start + i}>
                {columns.map((column) => (
                  <td key={column}>{row[column] == null ? <small>NULL</small> : display(row[column])}</td>
                ))}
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

type Point = { index: number; value: number }
type Plot = { labels: string[]; series: [string, Point[]][]; low: number; high: number }

// Keep query order. Ambiguous or oversized plots fall back to the complete table.
function plot(rows: Row[], columns: string[]): Plot | undefined {
  const value = columns.includes("value")
    ? "value"
    : columns.findLast((key) => typeof rows[0]?.[key] === "number")
  const label = columns.includes("label") ? "label" : columns.find((key) => key !== value && key !== "series")
  if (!value || !label || rows.length === 0) return
  const labels = new Map<string, number>()
  const series = new Map<string, Point[]>()
  let low = 0,
    high = 0
  for (const row of rows) {
    const n = row[value]
    if (typeof n !== "number" || !Number.isFinite(n)) return
    const slot = display(row[label])
    const name = columns.includes("series") ? display(row.series) : value
    if (!labels.has(slot)) labels.set(slot, labels.size)
    const index = labels.get(slot)!
    const items = series.get(name) ?? []
    if (items.some((p) => p.index === index)) return
    items.push({ index, value: n })
    series.set(name, items)
    if (labels.size > 180 || series.size > colors.length) return
    low = Math.min(low, n)
    high = Math.max(high, n)
  }
  if (!Number.isFinite(high - low)) return
  for (const points of series.values()) points.sort((a, b) => a.index - b.index)
  return { labels: [...labels.keys()], series: [...series.entries()], low, high: high === low ? 1 : high }
}

function PlotChart({ data, bars }: { data: Plot; bars: boolean }) {
  const [focus, setFocus] = useState<number>()
  const { labels, series, low, high } = data
  const cursor = focus !== undefined && focus < labels.length ? focus : undefined
  const fraction = (v: number) => (high - v) / (high - low)
  const groupWidth = 100 / labels.length
  const x = (i: number) => (i + 0.5) * groupWidth
  const band = (groupWidth * 0.68) / series.length
  return (
    <div className="studio-plot">
      <div className="studio-scale" aria-hidden="true">
        {[high, low + (high - low) / 2, low].map((n, i) => (
          <span key={i}>{compact.format(n)}</span>
        ))}
      </div>
      <div
        className="studio-frame"
        tabIndex={0}
        role="group"
        aria-label="Chart. Use left and right arrows to inspect values."
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect()
          setFocus(
            Math.max(
              0,
              Math.min(
                labels.length - 1,
                Math.floor(((event.clientX - box.left) / box.width) * labels.length),
              ),
            ),
          )
        }}
        onPointerLeave={() => setFocus(undefined)}
        onFocus={() => setFocus(0)}
        onBlur={() => setFocus(undefined)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setFocus(undefined)
          if (e.key === "ArrowRight") setFocus(Math.min(labels.length - 1, (cursor ?? -1) + 1))
          if (e.key === "ArrowLeft") setFocus(Math.max(0, (cursor ?? labels.length) - 1))
        }}
      >
        <svg width="100%" height="160" aria-hidden="true">
          <line x2="100%" y1={160 * fraction(0)} y2={160 * fraction(0)} stroke="#c4d0d1" />
          {series.map(([name, items], s) => (
            <g key={name} fill={colors[s]}>
              {!bars && (
                <svg viewBox="0 0 100 160" preserveAspectRatio="none" overflow="visible">
                  <path
                    d={items
                      .map(
                        ({ index, value }, i) =>
                          (i > 0 && items[i - 1].index + 1 === index ? "L" : "M") +
                          x(index) +
                          " " +
                          160 * fraction(value),
                      )
                      .join(" ")}
                    fill="none"
                    stroke={colors[s]}
                    strokeWidth="2.5"
                    vectorEffect="non-scaling-stroke"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
              {items.map(({ index, value }, i) =>
                bars ? (
                  <rect
                    key={index}
                    x={x(index) - groupWidth * 0.34 + s * band + "%"}
                    width={band * 0.94 + "%"}
                    y={160 * fraction(Math.max(0, value))}
                    height={160 * Math.abs(fraction(value) - fraction(0))}
                    rx="2"
                    opacity={cursor === undefined || cursor === index ? 1 : 0.55}
                  />
                ) : (
                  <circle
                    key={index}
                    cx={x(index) + "%"}
                    cy={160 * fraction(value)}
                    r={
                      cursor === index
                        ? 5
                        : items.length <= 18 ||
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
          ))}
        </svg>
        {cursor !== undefined && (
          <div className="studio-tip" role="status" style={x(cursor) > 50 ? { left: "2%" } : { right: "2%" }}>
            <strong>{labels[cursor]}</strong>
            {series.map(([name, items]) => (
              <div key={name}>
                {name} · {items.find((p) => p.index === cursor)?.value.toLocaleString() ?? "—"}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className={labels.length <= 5 ? "studio-domain all-labels" : "studio-domain"}>
        {labels.length <= 5
          ? labels.map((label) => (
              <span key={label} title={label}>
                {label}
              </span>
            ))
          : [0, Math.floor(labels.length / 2), labels.length - 1].map((i) => (
              <span key={i} title={labels[i]}>
                {labels[i]}
              </span>
            ))}
      </div>
      {(series.length > 1 || series[0][0] !== "value") && (
        <div className="studio-legend">
          {series.map(([name], i) => (
            <span key={name}>
              <i style={{ background: colors[i] }} />
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

export function Chart({ rows, columns, mode }: { rows: Row[]; columns: string[]; mode: Display }) {
  if (mode === "number" && rows.length === 1) {
    const n = rows[0].value ?? Object.values(rows[0]).find((v) => typeof v === "number")
    if (typeof n === "number") return <strong className="studio-number">{n.toLocaleString()}</strong>
  }
  if (mode === "bar" || mode === "line") {
    const data = plot(rows, columns)
    if (data) return <PlotChart data={data} bars={mode === "bar"} />
  }
  return <DataTable columns={columns} rows={rows} />
}
