import { type UI, type DomEvent, handle } from "./view"
import { screen } from "./screen"
import { chartTypes, type ValueFormat } from "../core/insights"
import type { Chart, Params, Result, StudioAction, StudioCatalog, Values } from "../core/studio"
import { request, type Session } from "./api"
import { count } from "./ui"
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
export const post = <T>(session: Session, body: StudioAction) => request<T>(session, "studio", body, "POST")

export function Identifier(
  h: UI,
  {
    label,
    value,
    change,
    locked = false,
  }: {
    label: string
    value: string
    change: (value: string) => void
    locked?: boolean
  },
) {
  return h.label(
    label,
    h.input
      .attr("required", "")
      .disabled(locked)
      .class("mono")
      .attr("maxlength", "48")
      .attr("pattern", namePattern)
      .attr("title", "Start with a lowercase letter and use lowercase letters, numbers and underscores.")
      .value(value)
      .on(
        "input",
        handle((e) => change(e.value)),
      ),
  )
}

export function ChartType(h: UI, { value, change }: { value: Chart; change: (value: Chart) => void }) {
  return h.label(
    "Display",
    h.select
      .value(value)
      .on(
        "change",
        handle((e) => change(e.value as Chart)),
      )
      .children(
        chartTypes.map((kind) =>
          h.option
            .attr("value", kind)
            .key(kind)
            .children(kind === "bar" ? "Bars" : kind[0].toUpperCase() + kind.slice(1)),
        ),
      ),
  )
}

export function ParameterValues(
  h: UI,
  {
    params,
    values,
    change,
  }: {
    params: Params
    values: Values
    change: (values: Values) => void
  },
) {
  if (!Object.keys(params).length) return null
  return h.div.class("studio-fields").children(
    Object.entries(params).map(([name, type]) => {
      const value = values[name]
      function set(next?: string | number | boolean) {
        const updated = { ...values }
        if (next === undefined) delete updated[name]
        else updated[name] = next
        change(updated)
      }
      return h.label.key(name).children(
        ":",
        name,
        type === "boolean"
          ? h.select
              .attr("required", "")
              .value(String(value ?? ""))
              .on(
                "change",
                handle((e) => set(e.value === "" ? undefined : e.value === "true")),
              )
              .children(h.option.attr("value", "").children("Choose…"), h.option("true"), h.option("false"))
          : h.input
              .attr("required", "")
              .attr("type", type === "number" ? "number" : "text")
              .attr("placeholder", type)
              .attr("step", type === "number" ? "any" : undefined)
              .value(String(value ?? ""))
              .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
                set(
                  type === "text"
                    ? e.target.value
                    : e.target.value === ""
                      ? undefined
                      : e.target.valueAsNumber,
                ),
              ),
      )
    }),
  )
}

export function FormatType(
  h: UI,
  {
    value,
    change,
  }: {
    value?: ValueFormat
    change: (format: ValueFormat) => void
  },
) {
  return h.label(
    "Value format",
    h.select
      .value(value ?? "number")
      .on(
        "change",
        handle((e) => change(e.value as ValueFormat)),
      )
      .children(
        h.option.attr("value", "number").children("Number"),
        h.option.attr("value", "percent").children("Percentage"),
        h.option.attr("value", "usd").children("USD"),
        h.option.attr("value", "duration").children("Duration"),
      ),
  )
}
export const Output = screen(
  "Output",
  (_: {
    result: Result
    mode: Chart
    format?: ValueFormat
    onDrill?: (label: string, series?: string) => void
    annotations?: { date: string; text: string }[]
  }) => ({ table: false }),
  (ui, { result, mode, format, onDrill, annotations }) => {
    const [table, toggle] = ui.bind("table")
    return (h) => {
      return h.div.class("studio-output").children(
        result.stale &&
          h.span
            .attr("role", "status")
            .class("badge invalid")
            .children("Refresh overdue · Showing earlier data"),
        Plot(h, {
          annotations,
          format,
          onDrill: mode === "cumulative" ? undefined : onDrill,
          truncated: result.truncated,
          columns: result.columns,
          rows: result.rows,
          mode: table ? "table" : mode,
        }),
        h.div.class("between studio-wrap").children(
          h.small.attr("title", "Executed " + new Date(result.executedAt).toLocaleString()).children(
            result.truncated ? "First " : "",
            count(result.rows.length),
            " ",
            result.rows.length === 1 ? "row" : "rows",
            result.engine && " · Iceberg",
            result.cached ? " · Cached" : "",
            result.dataAt > 0
              ? " · Data as of " +
                  new Date(result.dataAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })
              : "",
          ),
          mode !== "table" &&
            result.rows.length > 0 &&
            h.button
              .class("ghost")
              .attr("type", "button")
              .on(
                "click",
                handle(() => toggle(!table)),
              )
              .children(table ? "View chart" : "View data"),
        ),
      )
    }
  },
)
