import type { ValueFormat } from "../core/insights"
import type { Row } from "../core/studio"
import { formatted } from "./chart-format"
import { funnelSeries } from "./funnel-model"
import "./funnel-chart.css"

type FunnelProps = {
  rows: Row[]
  columns: string[]
  format?: ValueFormat
  onDrill?: (label: string, series?: string) => void
}

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const rate = (ratio?: number) => (ratio === undefined ? "—" : percent.format(ratio))

export function FunnelChart({ rows, columns, format, onDrill }: FunnelProps) {
  const groups = funnelSeries(rows, columns)
  const amount = (n?: number) => (n === undefined ? "—" : formatted(n, format))
  const loss = (n: number) => (format === "percent" ? formatted(n) + " pp" : amount(n))
  return (
    <div className="funnel-chart">
      {groups.length > 1 && groups[0].steps.length > 1 && groups.every((g) => g.ordered) && (
        <details className="funnel-compare" open>
          <summary>Compare {groups.length} groups</summary>
          <small>Each column shows the share of that group’s starting value.</small>
          <div className="studio-heat table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Group · Start</th>
                  {groups[0].steps.slice(1).map((step) => (
                    <th key={step.label} scope="col">
                      {step.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groups.map(({ series, start, steps }) => (
                  <tr key={series}>
                    <th scope="row">
                      {series} · {amount(start)}
                    </th>
                    {steps.slice(1).map((step) => (
                      <td
                        key={step.label}
                        style={{ backgroundColor: `rgba(18,131,120,${(step.overall ?? 0) * 0.36})` }}
                      >
                        {rate(step.overall)}
                        {onDrill && step.value !== undefined && (
                          <button
                            type="button"
                            aria-label={[series, step.label, rate(step.overall), "Inspect people"].join(
                              " · ",
                            )}
                            onClick={() => onDrill(step.label, series)}
                          />
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      <div className="funnel-groups">
        {groups.map(({ series, steps, start, end, largest, drops, ordered }) => {
          const converted = steps.length > 1 ? steps.at(-1)?.overall : undefined
          return (
            <section key={series ?? ""} className="funnel-group" aria-label={series ?? "Funnel"}>
              {series !== undefined && <strong className="funnel-series">{series}</strong>}
              {converted !== undefined ? (
                <div className="funnel-summary">
                  <div className="funnel-total">
                    <strong>{rate(converted)}</strong>
                    <span>
                      {format !== "percent" && (
                        <b>
                          {amount(end)} of {amount(start)}
                        </b>
                      )}
                      Completed
                    </span>
                  </div>
                  {largest > 0 && (
                    <div className="funnel-peak">
                      <span>Largest drop</span>
                      <b>
                        {loss(largest)} {drops.length > 1 ? "each " : ""}before{" "}
                        {drops.length === 1 ? "step" : "steps"} {drops.join(", ")}
                      </b>
                    </div>
                  )}
                </div>
              ) : (
                <small>
                  {!ordered
                    ? "Values rise between steps. Showing amounts only."
                    : start === 0
                      ? "No entries. Conversion is undefined."
                      : "Conversion needs a value at both the first and last step."}
                </small>
              )}
              <ol className="funnel-stages">
                {steps.map((step, i) => (
                  <li key={step.label}>
                    <div className="funnel-caption">
                      <span className="mono">{String(i + 1).padStart(2, "0")}</span>
                      <span>{step.name}</span>
                      <strong>{amount(step.value)}</strong>
                    </div>
                    <div className="funnel-track" aria-hidden="true">
                      <span style={{ width: step.width * 100 + "%" }} />
                      <i style={{ width: step.lostWidth * 100 + "%" }} />
                    </div>
                    {i > 0 && ordered && (
                      <div className="funnel-detail">
                        {(format !== "percent" || start !== 100) && (
                          <span>{rate(step.overall)} of start</span>
                        )}
                        <span>{rate(step.advanced)} of previous</span>
                        {step.lost !== undefined && (
                          <span className="funnel-loss">{loss(step.lost)} lost</span>
                        )}
                      </div>
                    )}
                    {onDrill && step.value !== undefined && (
                      <button
                        type="button"
                        aria-label={[series, step.label, amount(step.value), "Inspect people"]
                          .filter(Boolean)
                          .join(" · ")}
                        onClick={() => onDrill(step.label, series)}
                      />
                    )}
                  </li>
                ))}
              </ol>
            </section>
          )
        })}
      </div>
      {onDrill && <small>Select a step to inspect people.</small>}
    </div>
  )
}
