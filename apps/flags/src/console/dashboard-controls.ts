import { Html } from "@effect/ui/html"
import { UiSchema } from "@effect/ui"
import { Option, Schema, Struct } from "effect"
import { group, type UI } from "./view"
import { ValuesSchema } from "./studio-ui"
import { Plus, X } from "./icons"
import type { DashboardFilters, DashboardVariable, Values } from "../core/studio"
import { Identifier } from "./studio-ui"

type FilterProps<M> = {
  value: DashboardFilters
  change: (next: DashboardFilters) => M
  admin: boolean
  cohorts?: readonly string[] | undefined
}

export function FilterFields<M>(h: UI<M>, { value, change, admin, cohorts = [] }: FilterProps<M>) {
  const set = (updates: Partial<DashboardFilters>) => change({ ...value, ...updates })
  const filters = value.filters ?? []
  return group(
    h.div.class("studio-fields").children(
      h.label(
        "Days",
        h.input
          .attr("type", "number")
          .attr("min", "1")
          .attr("max", "90")
          .attr("placeholder", "Use report range")
          .value(String(value.days ?? ""))
          .on("input", (e) =>
            e.value ? set({ days: Number(e.value) }) : change(Struct.omit(value, ["days"])),
          ),
      ),
      h.label(
        "Through (UTC)",
        h.input
          .attr("type", "date")
          .attr("min", "1970-01-01")
          .attr("max", "9999-12-31")
          .value(value.asOf === undefined ? "" : new Date(value.asOf).toISOString().slice(0, 10))
          .on("input", (e) =>
            e.value
              ? set({ asOf: Date.parse(e.value) + 86400000 - 1 })
              : change(Struct.omit(value, ["asOf"])),
          ),
      ),
      h.label(
        "Interval",
        h.select
          .value(value.interval ?? "")
          .on("change", (e) =>
            e.value === "day" || e.value === "week"
              ? set({ interval: e.value })
              : change(Struct.omit(value, ["interval"])),
          )
          .children(
            h.option.attr("value", "").children("Use report interval"),
            h.option.attr("value", "day").children("Daily"),
            h.option.attr("value", "week").children("Weekly"),
          ),
      ),
      admin &&
        group(
          h.label(
            "Breakdown",
            h.input
              .attr("placeholder", "Event property")
              .attr("maxlength", "64")
              .value(value.breakdown ?? "")
              .on("input", (e) =>
                e.value ? set({ breakdown: e.value }) : change(Struct.omit(value, ["breakdown"])),
              ),
          ),
          !!(cohorts.length || value.cohort) &&
            h.label(
              "Cohort",
              h.select
                .value(value.cohort ?? "")
                .on("change", (e) =>
                  e.value ? set({ cohort: e.value }) : change(Struct.omit(value, ["cohort"])),
                )
                .children(
                  h.option.attr("value", "").children("Use report cohort"),
                  cohorts.map((item) => h.option.key(item).children(item)),
                ),
            ),
        ),
    ),
    admin &&
      group(
        filters.map((filter, i) =>
          h.div
            .class("inline bottom")
            .key(String(i))
            .children(
              h.label.class("grow").children(
                "Property",
                h.input
                  .attr("required", "")
                  .value(filter.property)
                  .attr("maxlength", "64")
                  .on("input", (e) =>
                    set({
                      filters: filters.map((item, j) => (i === j ? { ...item, property: e.value } : item)),
                    }),
                  ),
              ),
              h.label.class("grow").children(
                "Equals",
                h.input
                  .attr("required", "")
                  .value(filter.value)
                  .attr("maxlength", "160")
                  .on("input", (e) =>
                    set({
                      filters: filters.map((item, j) => (i === j ? { ...item, value: e.value } : item)),
                    }),
                  ),
              ),
              h.button
                .attr("type", "button")
                .class("icon")
                .attr("aria-label", "Remove property filter")
                .on("click", () => set({ filters: filters.filter((_, j) => i !== j) }))
                .children(X(h)),
            ),
        ),
        h.button
          .attr("type", "button")
          .class("start")
          .disabled(filters.length >= 5)
          .on("click", () => set({ filters: [...filters, { property: "", value: "" }] }))
          .children(Plus(h), "Property filter"),
      ),
  )
}

type Scalar = Values[string]
function ScalarField<M>(
  h: UI<M>,
  {
    type,
    value,
    change,
  }: {
    type: DashboardVariable["type"]
    value: Scalar | null
    change: (item: Scalar) => M
  },
) {
  return type === "boolean"
    ? h.select
        .value(String(value))
        .on("change", (e) => change(e.value === "true"))
        .children(h.option("false"), h.option("true"))
    : h.input
        .attr("required", "")
        .attr("type", type)
        .attr("step", type === "number" ? "any" : undefined)
        .value(value === null || Number.isNaN(value) ? "" : String(value))
        .on("input", (e) => change(type === "number" ? (e.value === "" ? NaN : Number(e.value)) : e.value))
}

const OptionMappingsMessage = UiSchema.TaggedEnum({ UpdatedOverrides: { text: Schema.String } })
const OptionMappingsEvents = UiSchema.TaggedEnum({ Changed: { values: Schema.optional(ValuesSchema) } })
const decodeOverrides = Schema.decodeUnknownOption(Schema.fromJsonString(ValuesSchema))

// Keep incomplete JSON visible while typing. Only a valid draft reaches the
// dashboard, and the invalid pattern prevents a stale form submission.
const OptionMappings = Html.component({
  name: "OptionMappings",
  props: Schema.Struct({ values: Schema.optional(ValuesSchema) }),
  model: Schema.Struct({ text: Schema.String, invalid: Schema.Boolean }),
  message: OptionMappingsMessage,
  events: OptionMappingsEvents,
}).make({
  init: ({ props }) => ({ text: props.values ? JSON.stringify(props.values) : "", invalid: false }),
  update: {
    UpdatedOverrides: ($, { text }) => {
      const values = text.trim() ? decodeOverrides(text) : Option.some(undefined)
      return Option.isSome(values)
        ? $.evolve({ text, invalid: false }).emit(OptionMappingsEvents.Changed({ values: values.value }))
        : $.evolve({ text, invalid: true })
    },
  },
  view: (h, { text, invalid }) =>
    h.label.class("grow").children(
      "Parameter overrides (JSON)",
      h.input
        .class("mono")
        .value(text)
        .attr("placeholder", '{"pathname":"/listen"}')
        .attr("pattern", invalid ? "(?!)" : undefined)
        .attr("aria-invalid", invalid ? "true" : "false")
        .on("input", ({ value }) => OptionMappingsMessage.UpdatedOverrides({ text: value })),
      invalid &&
        h.small.attr("role", "alert").children("Use a JSON object with text, number or boolean values."),
    ),
})

export function VariableFields<M>(
  h: UI<M>,
  {
    variables,
    change,
  }: {
    variables: DashboardVariable[]
    change: (next: DashboardVariable[], rename?: { from: string; to?: string }) => M
  },
) {
  return group(
    h.p(
      "Bind controls to query parameters on each report. Give viewers a list of choices, or leave it empty for admin input only.",
    ),
    variables.map((item, i) => {
      const options = item.options ?? []
      function update(next: Partial<DashboardVariable>, base = item) {
        return change(
          variables.map((v, j) => (j === i ? { ...base, ...next } : v)),
          next.key !== undefined ? { from: item.key, to: next.key } : undefined,
        )
      }
      return h.div
        .class("studio-edit-tile stack")
        .key(String(i))
        .children(
          h.div.class("between").children(
            h.strong("Control ", String(i + 1)),
            h.button
              .attr("type", "button")
              .class("icon")
              .attr("aria-label", "Remove control")
              .on("click", () =>
                change(
                  variables.filter((_, j) => i !== j),
                  { from: item.key },
                ),
              )
              .children(X(h)),
          ),
          h.div.class("studio-fields").children(
            h.label(
              "Control label",
              h.input
                .attr("required", "")
                .attr("maxlength", "80")
                .value(item.label)
                .on("input", (e) => update({ label: e.value })),
            ),
            Identifier(h, { label: "Control key", value: item.key, change: (key) => update({ key }) }),
            h.label(
              "Type",
              h.select
                .value(item.type)
                .on("change", (e) => {
                  const type = e.value as DashboardVariable["type"]
                  return update(
                    {
                      type,
                      default: type === "text" ? "" : type === "number" ? 0 : false,
                    },
                    Struct.omit(item, ["options"]),
                  )
                })
                .children(
                  h.option.attr("value", "text").children("Text"),
                  h.option.attr("value", "number").children("Number"),
                  h.option.attr("value", "boolean").children("Boolean"),
                ),
            ),
            h.label(
              "Default",
              options.length
                ? h.select
                    .attr("required", "")
                    .value(String(options.findIndex((o) => o.value === item.default)))
                    .on("change", (e) => update({ default: options[Number(e.value)].value }))
                    .children(
                      options.map((option, j) =>
                        h.option
                          .attr("value", String(j))
                          .key(String(j))
                          .children(option.label || String(option.value)),
                      ),
                    )
                : ScalarField(h, {
                    type: item.type,
                    value: item.default,
                    change: (v) => update({ default: v }),
                  }),
            ),
          ),
          options.map((option, j) => {
            function edit(next: Partial<typeof option>, base = option) {
              return update({
                options: options.map((v, k) => (k === j ? { ...base, ...next } : v)),
                ...(next.value !== undefined && option.value === item.default ? { default: next.value } : {}),
              })
            }
            return h.div
              .class("dashboard-option studio-fields")
              .key(String(j))
              .children(
                h.label(
                  "Choice label",
                  h.input
                    .attr("required", "")
                    .value(option.label)
                    .on("input", (e) => edit({ label: e.value })),
                ),
                h.label(
                  "Choice value",
                  ScalarField(h, {
                    type: item.type,
                    value: option.value,
                    change: (value) => edit({ value }),
                  }),
                ),
                OptionMappings(h, {
                  key: JSON.stringify([i, j, option.label]),
                  props: { values: option.values },
                  onEmit: {
                    Changed: ({ values }) =>
                      values ? edit({ values }) : edit({}, Struct.omit(option, ["values"])),
                  },
                }),
                h.button
                  .class("icon")
                  .attr("type", "button")
                  .attr("aria-label", "Remove choice")
                  .on("click", () => {
                    const remaining = options.filter((_, k) => j !== k)
                    return update(
                      {
                        ...(remaining.length ? { options: remaining } : {}),
                        default:
                          item.default === option.value && remaining.length
                            ? remaining[0].value
                            : item.default,
                      },
                      Struct.omit(item, ["options"]),
                    )
                  })
                  .children(X(h)),
              )
          }),
          h.button
            .attr("type", "button")
            .class("start")
            .on("click", () => {
              const value =
                options.length === 0
                  ? (item.default ?? "")
                  : item.type === "number"
                    ? options.length
                    : item.type === "boolean"
                      ? !options[0].value
                      : ""
              return update({ options: [...options, { label: String(value), value }] })
            })
            .disabled(options.length >= 100 || (item.type === "boolean" && options.length >= 2))
            .children("Add choice"),
        )
    }),
    h.button
      .class("start")
      .attr("type", "button")
      .disabled(variables.length >= 16)
      .on("click", () => change([...variables, { label: "", key: "", type: "text", default: "" }]))
      .children(Plus(h), "Add control"),
  )
}

export const FilterSchema = Schema.Struct({
  days: Schema.optionalKey(Schema.Number),
  asOf: Schema.optionalKey(Schema.Number),
  interval: Schema.optionalKey(Schema.Literals(["day", "week"])),
  filters: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ property: Schema.String, value: Schema.String }))),
  ),
  breakdown: Schema.optionalKey(Schema.String),
  cohort: Schema.optionalKey(Schema.String),
})
const ScalarSchema = Schema.Union([Schema.Boolean, Schema.String, Schema.Number])
export const VariableSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["boolean", "number", "text"]),
  default: Schema.NullOr(ScalarSchema),
  options: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          label: Schema.String,
          value: ScalarSchema,
          values: Schema.optionalKey(ValuesSchema),
        }),
      ),
    ),
  ),
})
export const DashboardInput = Schema.Struct({
  variables: Schema.optionalKey(ValuesSchema),
  filters: Schema.optionalKey(FilterSchema),
})
export type DashboardInput = typeof DashboardInput.Type

const ViewControlsMessage = UiSchema.TaggedEnum({
  UpdatedVariable: { key: Schema.String, value: ScalarSchema },
  UpdatedFilters: { filters: FilterSchema },
  SubmittedFilters: {},
  ClickedReset: {},
})
const ViewControlsEvents = UiSchema.TaggedEnum({ Applied: { input: DashboardInput } })
export const ViewControls = Html.component({
  name: "ViewControls",
  props: Schema.Struct({
    variables: Schema.optional(Schema.Array(VariableSchema)),
    admin: Schema.Boolean,
    cohorts: Schema.optional(Schema.Array(Schema.String)),
  }),
  model: Schema.Struct({ filters: FilterSchema, values: ValuesSchema }),
  message: ViewControlsMessage,
  events: ViewControlsEvents,
}).make({
  init: () => ({ filters: {}, values: {} }),
  update: {
    UpdatedVariable: ($, { key, value }) => $.evolve({ values: (values) => ({ ...values, [key]: value }) }),
    UpdatedFilters: ($, { filters }) => $.evolve({ filters }),
    SubmittedFilters: ($) =>
      $.emit(ViewControlsEvents.Applied({ input: { variables: $.model.values, filters: $.model.filters } })),
    ClickedReset: ($) =>
      $.evolve({ filters: {}, values: {} }).emit(ViewControlsEvents.Applied({ input: {} })),
  },
  view: (h, { filters, values }) => {
    const { variables = [], admin, cohorts } = h.props
    const visible = variables.filter((item) => admin || item.options?.length)

    return h.form
      .class("stack dashboard-filters")
      .on("submit", ViewControlsMessage.SubmittedFilters())
      .children(
        visible.length > 0 &&
          h.div.class("studio-fields").children(
            visible.map((item) => {
              const selected = values[item.key] ?? item.default
              const update = (value: Scalar) => ViewControlsMessage.UpdatedVariable({ key: item.key, value })
              return h.label.key(item.key).children(
                item.label,
                item.options?.length
                  ? h.select
                      .value(String(item.options.findIndex((o) => o.value === selected)))
                      .on("change", (e) => update(item.options![Number(e.value)].value))
                      .children(
                        item.options.map((option, index) =>
                          h.option.attr("value", String(index)).key(String(index)).children(option.label),
                        ),
                      )
                  : ScalarField(h, { type: item.type, value: selected, change: update }),
              )
            }),
          ),
        FilterFields(h, {
          value: filters,
          change: (filters) => ViewControlsMessage.UpdatedFilters({ filters }),
          admin,
          cohorts,
        }),
        h.div
          .class("inline studio-wrap")
          .children(
            h.button.class("primary").children("Apply filters"),
            h.button
              .attr("type", "button")
              .on("click", ViewControlsMessage.ClickedReset())
              .children("Reset to saved"),
          ),
      )
  },
})
