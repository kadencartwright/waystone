import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { chartTypes } from "@waystone/core/insights"

export const ChartMode = Schema.Literals(chartTypes)
export const ValueFormat = Schema.Literals(["number", "percent", "usd", "duration"])
export const RowSchema = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Null]),
)
export const ChartOptions = {
  truncated: Schema.optional(Schema.Boolean),
  format: Schema.optional(ValueFormat),
  drill: Schema.optional(Schema.Boolean),
  annotations: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Struct({ date: Schema.String, text: Schema.String }))),
  ),
}
export const ChartData = Schema.Struct({
  rows: Schema.mutable(Schema.Array(RowSchema)),
  columns: Schema.mutable(Schema.Array(Schema.String)),
  ...ChartOptions,
})
export const People = { label: Schema.String, segment: Schema.NullOr(Schema.String) }
export const ChartEvents = UiSchema.TaggedEnum({ RequestedPeople: People })
