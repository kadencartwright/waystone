import type { Row } from "../core/studio"
import { formatted } from "./chart-format"
import { flowLayout, flowSegments, type Link, type Side } from "./flow-layout"
import "./flow-chart.css"

export type FlowState = {
  view: "flow" | "matrix"
  series?: string | undefined
  selected?: string
  hover?: { side: Side | "label"; name: string }
}

export const initialFlowState: FlowState = { view: "flow" }
const colors = ["#174d68", "#ca5925", "#128378", "#9365a0", "#b18129", "#457eb5"]
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const share = (n: number) => (n < 0.0005 ? "<0.1%" : n >= 0.9995 && n < 1 ? ">99.9%" : percent.format(n))
const transitions = (n: number) => n.toLocaleString() + (n === 1 ? " transition" : " transitions")
const headcount = (n: number) => n.toLocaleString() + (n === 1 ? " person" : " people")
const strength = ["#f0f6f3", "#d5ece6", "#a7d9cd", "#71bfad", "#20766a", "#0b514d"]

type FlowProps = {
  rows: Row[]
  columns: string[]
  truncated?: boolean
  onDrill?: (label: string, series?: string) => void
  state?: FlowState
  change?: (state: FlowState) => void
}

export function FlowChart({
  rows,
  columns,
  truncated,
  onDrill,
  state = initialFlowState,
  change,
}: FlowProps) {
  if (!rows.length) return <p>No transitions match this query.</p>
  const groups = flowSegments(rows, columns)
  if (!groups)
    return <p>For a flow, return source, target and value with one positive count per pair and series.</p>
  const group = groups.find((g) => g.series === state.series) ?? groups[0]
  const layout = flowLayout(group)
  const { links, total, series } = group
  // Keep the same event color across segments even if a source changes rank.
  const names = [...new Set(groups.flatMap((g) => g.links.map((link) => link.source)))].sort()
  const color = (source: string) => colors[names.indexOf(source) % colors.length]
  const { hover, view } = state
  const current =
    links.find((p) => hover && p[hover.side] === hover.name) ??
    links.find((p) => p.label === state.selected) ??
    links[0]
  const trace = (side: Side | "label", name: string) => change?.({ ...state, hover: { side, name } })
  const reset = () =>
    change?.({ view, series, ...(state.selected != null ? { selected: state.selected } : {}) })
  const choose = (label: string) => change?.({ view, series, selected: label })
  const outgoing = (link: Link) => link.value / layout!.sources.find((s) => s.name === link.source)!.count

  function endpoints(side: Side, nodes: NonNullable<typeof layout>["sources"]) {
    return (
      <div className={"flow-nodes " + side}>
        {nodes.map(({ name, y, size, count }) => {
          const best = links.find((link) => link[side] === name)!
          return (
            <button
              type="button"
              key={name}
              style={{ top: y + size / 2 + "px", height: Math.max(size, 54) + "px" }}
              className={current[side] === name ? "flow-active" : ""}
              title={name + " · " + transitions(count)}
              aria-label={
                "Select top transition " +
                (side === "source" ? "from " : "to ") +
                name +
                " · " +
                transitions(count)
              }
              onPointerEnter={() => trace(side, name)}
              onPointerLeave={reset}
              onFocus={() => trace(side, name)}
              onBlur={reset}
              onClick={() => choose(best.label)}
            >
              <span>{name}</span>
              <strong>{formatted(count, "number", count >= 10000)}</strong>
              <i
                style={{
                  height: size + "px",
                  background: side === "source" ? color(name) : "#17465e",
                }}
              />
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <div className="studio-flow">
      <div className="flow-toolbar">
        <strong>{transitions(total)}</strong>
        <div className="studio-segment" role="group" aria-label="Path view">
          <button
            type="button"
            aria-pressed={view === "flow"}
            onClick={() => change?.({ ...state, view: "flow" })}
          >
            Flow
          </button>
          <button
            type="button"
            aria-pressed={view === "matrix"}
            onClick={() => change?.({ ...state, view: "matrix" })}
          >
            Matrix
          </button>
        </div>
      </div>
      {series !== undefined && (
        <select
          aria-label="Path breakdown"
          value={series}
          onChange={(e) => change?.({ view, series: e.currentTarget.value })}
        >
          {groups.map((g) => (
            <option key={g.series} value={g.series}>
              {g.series || "(empty)"} · {transitions(g.total)}
            </option>
          ))}
        </select>
      )}
      {truncated && (
        <small role="status">Partial results. Counts and shares include only returned pairs.</small>
      )}
      {!layout ? (
        <p>Narrow this series to at most 12 events per side to draw the flow.</p>
      ) : (
        <>
          {view === "flow" ? (
            <div role="group" aria-label="Transitions between consecutive events">
              <div className="flow-heading">
                <span>From</span>
                <span>Next event</span>
              </div>
              <div className="flow-canvas" style={{ height: layout.height + "px" }}>
                {endpoints("source", layout.sources)}
                <svg
                  width="100%"
                  height={layout.height}
                  viewBox={"0 0 100 " + layout.height}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {layout.ribbons.map(({ link, d }) => (
                    <path
                      key={link.label}
                      d={d}
                      fill={color(link.source)}
                      opacity={
                        hover
                          ? link[hover.side] === hover.name
                            ? 0.8
                            : 0.12
                          : link === current
                            ? 0.75
                            : 0.35
                      }
                      onPointerEnter={() => trace("label", link.label)}
                      onPointerLeave={reset}
                      onClick={() => choose(link.label)}
                    >
                      <title>
                        {link.label +
                          " · " +
                          transitions(link.value) +
                          " · " +
                          share(outgoing(link)) +
                          " from " +
                          link.source}
                      </title>
                    </path>
                  ))}
                </svg>
                {endpoints("target", layout.targets)}
              </div>
            </div>
          ) : (
            <div className="flow-matrix">
              <table>
                <caption>Transitions and share of each row</caption>
                <thead>
                  <tr>
                    <th scope="col">
                      From ↓<br />
                      To →
                    </th>
                    {layout.targets.map((node) => (
                      <th scope="col" key={node.name}>
                        {node.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {layout.sources.map((source) => (
                    <tr key={source.name}>
                      <th scope="row">{source.name}</th>
                      {layout.targets.map((target) => {
                        const link = links.find((p) => p.source === source.name && p.target === target.name)
                        if (!link) return <td key={target.name}>—</td>
                        const ratio = link.value / source.count
                        const shade = Math.min(5, Math.floor(ratio * 6))
                        return (
                          <td key={target.name}>
                            <button
                              type="button"
                              aria-pressed={link === current}
                              aria-label={link.label + " · " + transitions(link.value) + " · " + share(ratio)}
                              style={{
                                background: strength[shade],
                                color: shade > 3 ? "white" : "var(--ink)",
                              }}
                              onClick={() => choose(link.label)}
                            >
                              <strong>{link.value.toLocaleString()}</strong>
                              <span>{share(ratio)}</span>
                            </button>
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flow-detail">
            <div className="inline">
              <select
                aria-label="Selected transition"
                value={current.label}
                onChange={(e) => choose(e.currentTarget.value)}
              >
                {links.map((link) => (
                  <option key={link.label} value={link.label}>
                    {link.label}
                  </option>
                ))}
              </select>
              {onDrill && (
                <button type="button" onClick={() => onDrill(current.label, series)}>
                  People
                </button>
              )}
            </div>
            <small aria-live="polite">
              <strong>{transitions(current.value)}</strong>
              {" · " + share(outgoing(current)) + " from " + current.source}
              {current.people != null && " · " + headcount(current.people)}
            </small>
          </div>
        </>
      )}
    </div>
  )
}
