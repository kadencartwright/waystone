import { chartTypes, type ValueFormat } from "../core/insights"
import { useState } from "react"
import type { Chart, Params, Result, StudioAction, StudioCatalog, Values } from "../core/studio"
import { request, type Session } from "./api"
import { count, errorText } from "./ui"
import { Chart as Plot } from "./studio-chart"

export type StudioProps = { session: Session; catalog: StudioCatalog; reload: () => void }
export type Saved = StudioCatalog["queries"][number]
export type Board = StudioCatalog["dashboards"][number]
export const ref = (item: { name: string; version: number }) => item.name + "@" + item.version
export const namePattern = "[a-z][a-z0-9_]{0,47}"
export const identifier = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+|_+$/g, "")
    .slice(0, 48)
export const post = <T,>(session: Session, body: StudioAction, signal?: AbortSignal) =>
  request<T>(session, "studio", body, signal, "POST")

export function useAction() {
  const [busy, wait] = useState(false)
  const [error, setError] = useState("")
  async function run(action: () => Promise<void>) {
    if (busy) return
    setError("")
    wait(true)
    try {
      await action()
    } catch (err) {
      setError(errorText(err))
    } finally {
      wait(false)
    }
  }
  return { busy, error, run }
}

export function Identifier({
  label,
  value,
  change,
  locked = false,
}: {
  label: string
  value: string
  change: (value: string) => void
  locked?: boolean
}) {
  return (
    <label>
      {label}
      <input
        required
        disabled={locked}
        className="mono"
        maxLength={48}
        pattern={namePattern}
        title="Start with a lowercase letter and use lowercase letters, numbers and underscores."
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  )
}

export function ChartType({ value, change }: { value: Chart; change: (value: Chart) => void }) {
  return (
    <label>
      Display
      <select value={value} onChange={(e) => change(e.target.value as Chart)}>
        {chartTypes.map((kind) => (
          <option key={kind} value={kind}>
            {kind === "bar" ? "Bars" : kind[0].toUpperCase() + kind.slice(1)}
          </option>
        ))}
      </select>
    </label>
  )
}

export function ParameterValues({
  params,
  values,
  change,
}: {
  params: Params
  values: Values
  change: (values: Values) => void
}) {
  if (!Object.keys(params).length) return null
  return (
    <div className="studio-fields">
      {Object.entries(params).map(([name, type]) => {
        const value = values[name]
        function set(next?: string | number | boolean) {
          const updated = { ...values }
          if (next === undefined) delete updated[name]
          else updated[name] = next
          change(updated)
        }
        return (
          <label key={name}>
            :{name}
            {type === "boolean" ? (
              <select
                required
                value={String(value ?? "")}
                onChange={(e) => set(e.target.value === "" ? undefined : e.target.value === "true")}
              >
                <option value="">Choose…</option>
                <option>true</option>
                <option>false</option>
              </select>
            ) : (
              <input
                required
                type={type === "number" ? "number" : "text"}
                placeholder={type}
                step={type === "number" ? "any" : undefined}
                value={String(value ?? "")}
                onChange={(e) =>
                  set(
                    type === "text"
                      ? e.target.value
                      : e.target.value === ""
                        ? undefined
                        : e.target.valueAsNumber,
                  )
                }
              />
            )}
          </label>
        )
      })}
    </div>
  )
}

export function FormatType({
  value,
  change,
}: {
  value?: ValueFormat
  change: (format: ValueFormat) => void
}) {
  return (
    <label>
      Value format
      <select value={value ?? "number"} onChange={(e) => change(e.target.value as ValueFormat)}>
        <option value="number">Number</option>
        <option value="percent">Percentage</option>
        <option value="usd">USD</option>
        <option value="duration">Duration</option>
      </select>
    </label>
  )
}
export function Output({
  result,
  mode,
  format,
  onDrill,
  annotations,
}: {
  result: Result
  mode: Chart
  format?: ValueFormat
  onDrill?: (label: string, series?: string) => void
  annotations?: { date: string; text: string }[]
}) {
  const [table, toggle] = useState(false)
  return (
    <div className="studio-output">
      {result.stale && (
        <span role="status" className="badge invalid">
          Refresh overdue · Showing earlier data
        </span>
      )}
      <Plot
        annotations={annotations}
        format={format}
        onDrill={mode === "cumulative" ? undefined : onDrill}
        columns={result.columns}
        rows={result.rows}
        mode={table ? "table" : mode}
      />
      <div className="between studio-wrap">
        <small title={"Executed " + new Date(result.executedAt).toLocaleString()}>
          {result.truncated ? "First " : ""}
          {count(result.rows.length)} {result.rows.length === 1 ? "row" : "rows"}
          {result.cached ? " · Cached" : ""}
          {result.dataAt > 0
            ? " · Data as of " +
              new Date(result.dataAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
            : ""}
        </small>
        {mode !== "table" && result.rows.length > 0 && (
          <button className="ghost" type="button" onClick={() => toggle(!table)}>
            {table ? "View chart" : "View data"}
          </button>
        )}
      </div>
    </div>
  )
}
