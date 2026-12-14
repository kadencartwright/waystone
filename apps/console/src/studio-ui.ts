import type { UI } from "./view"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { ChartMode, ChartEvents, People, ChartOptions } from "./chart-schema"
import { chartTypes, type ValueFormat } from "@waystone/core/insights"
import type { Chart, Params, Values } from "@waystone/core/studio"
import { ResultSchema } from "./studio-schema"
import { count } from "./ui"
import { Chart as Plot } from "./studio-chart"

export {
  BoardSchema,
  TileSchema,
  QuerySchema,
  SavedSchema,
  ValuesSchema,
  ResultSchema,
  StudioCatalogSchema,
  StudioProps,
  type Saved,
  type Board,
} from "./studio-schema"
export const ref = (item: { name: string; version: number }) => item.name + "@" + item.version
export const namePattern = "[a-z][a-z0-9_]{0,47}"
export const identifier = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+|_+$/g, "")
    .slice(0, 48)

export function Identifier<M>(
  h: UI<M>,
  {
    label,
    value,
    change,
    locked = false,
  }: {
    label: string
    value: string
    change: (value: string) => M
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
      .on("input", (e) => change(e.value)),
  )
}

export function ChartType<M>(h: UI<M>, { value, change }: { value: Chart; change: (value: Chart) => M }) {
  return h.label(
    "Display",
    h.select
      .value(value)
      .on("change", (e) => change(e.value as Chart))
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

export function ParameterValues<M>(
  h: UI<M>,
  {
    params,
    values,
    change,
  }: {
    params: Params
    values: Values
    change: (values: Values) => M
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
        return change(updated)
      }
      return h.label.key(name).children(
        ":",
        name,
        type === "boolean"
          ? h.select
              .attr("required", "")
              .value(String(value ?? ""))
              .on("change", (e) => set(e.value === "" ? undefined : e.value === "true"))
              .children(h.option.attr("value", "").children("Choose…"), h.option("true"), h.option("false"))
          : h.input
              .attr("required", "")
              .attr("type", type === "number" ? "number" : "text")
              .attr("placeholder", type)
              .attr("step", type === "number" ? "any" : undefined)
              .value(String(value ?? ""))
              .on("input", (e) =>
                set(type === "text" ? e.value : e.value === "" ? undefined : Number(e.value)),
              ),
      )
    }),
  )
}

export function FormatType<M>(
  h: UI<M>,
  {
    value,
    change,
  }: {
    value?: ValueFormat | undefined
    change: (format: ValueFormat) => M
  },
) {
  return h.label(
    "Value format",
    h.select
      .value(value ?? "number")
      .on("change", (e) => change(e.value as ValueFormat))
      .children(
        h.option.attr("value", "number").children("Number"),
        h.option.attr("value", "percent").children("Percentage"),
        h.option.attr("value", "usd").children("USD"),
        h.option.attr("value", "duration").children("Duration"),
      ),
  )
}
const OutputMessage = UiSchema.TaggedEnum({ ClickedToggleTable: {}, RequestedChartPeople: People })
export const Output = Html.component({
  name: "Output",
  props: Schema.Struct({
    result: ResultSchema,
    mode: ChartMode,
    format: ChartOptions.format,
    drill: ChartOptions.drill,
    annotations: ChartOptions.annotations,
  }),
  model: Schema.Struct({ table: Schema.Boolean }),
  message: OutputMessage,
  events: ChartEvents,
}).make({
  init: () => ({ table: false }),
  update: {
    ClickedToggleTable: ($) => $.evolve({ table: !$.model.table }),
    RequestedChartPeople: ($, { label, segment }) => $.emit(ChartEvents.RequestedPeople({ label, segment })),
  },
  view: (h, { table }) => {
    const { result, mode, format, annotations, drill } = h.props
    return h.div.class("studio-output").children(
      result.stale &&
        h.span
          .attr("role", "status")
          .class("badge invalid")
          .children("Refresh overdue · Showing earlier data"),
      Plot(h, {
        annotations,
        format,
        onDrill:
          drill && mode !== "cumulative"
            ? (label, segment) => OutputMessage.RequestedChartPeople({ label, segment: segment ?? null })
            : undefined,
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
            .on("click", OutputMessage.ClickedToggleTable())
            .children(table ? "View chart" : "View data"),
      ),
    )
  },
})
