import { group, type UI, type DomEvent, handle } from "./view"
import { screen } from "./screen"
import { Plus, X } from "./icons"
import type { DashboardFilters, DashboardVariable, Values } from "../core/studio"
import { Identifier } from "./studio-ui"

type FilterProps = {
  value: DashboardFilters
  change: (next: DashboardFilters) => void
  admin: boolean
  cohorts?: string[]
}

export function FilterFields(h: UI, { value, change, admin, cohorts = [] }: FilterProps) {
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
          .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
            set({ days: e.target.valueAsNumber || undefined }),
          ),
      ),
      h.label(
        "Through (UTC)",
        h.input
          .attr("type", "date")
          .attr("min", "1970-01-01")
          .attr("max", "9999-12-31")
          .value(value.asOf === undefined ? "" : new Date(value.asOf).toISOString().slice(0, 10))
          .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
            set({ asOf: e.target.value ? e.target.valueAsNumber + 86400000 - 1 : undefined }),
          ),
      ),
      h.label(
        "Interval",
        h.select
          .value(value.interval ?? "")
          .on(
            "change",
            handle((e) => set({ interval: (e.value as DashboardFilters["interval"]) || undefined })),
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
              .on(
                "input",
                handle((e) => set({ breakdown: e.value || undefined })),
              ),
          ),
          !!(cohorts.length || value.cohort) &&
            h.label(
              "Cohort",
              h.select
                .value(value.cohort ?? "")
                .on(
                  "change",
                  handle((e) => set({ cohort: e.value || undefined })),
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
                  .on(
                    "input",
                    handle((e) =>
                      set({
                        filters: filters.map((item, j) => (i === j ? { ...item, property: e.value } : item)),
                      }),
                    ),
                  ),
              ),
              h.label.class("grow").children(
                "Equals",
                h.input
                  .attr("required", "")
                  .value(filter.value)
                  .attr("maxlength", "160")
                  .on(
                    "input",
                    handle((e) =>
                      set({
                        filters: filters.map((item, j) => (i === j ? { ...item, value: e.value } : item)),
                      }),
                    ),
                  ),
              ),
              h.button
                .attr("type", "button")
                .class("icon")
                .attr("aria-label", "Remove property filter")
                .on(
                  "click",
                  handle(() => set({ filters: filters.filter((_, j) => i !== j) })),
                )
                .children(X(h)),
            ),
        ),
        h.button
          .attr("type", "button")
          .class("start")
          .disabled(filters.length >= 5)
          .on(
            "click",
            handle(() => set({ filters: [...filters, { property: "", value: "" }] })),
          )
          .children(Plus(h), "Property filter"),
      ),
  )
}

type Scalar = Values[string]
function ScalarField(
  h: UI,
  {
    type,
    value,
    change,
  }: {
    type: DashboardVariable["type"]
    value: Scalar | null
    change: (item: Scalar) => void
  },
) {
  return type === "boolean"
    ? h.select
        .value(String(value))
        .on(
          "change",
          handle((e) => change(e.value === "true")),
        )
        .children(h.option("false"), h.option("true"))
    : h.input
        .attr("required", "")
        .attr("type", type)
        .attr("step", type === "number" ? "any" : undefined)
        .value(value === null || Number.isNaN(value) ? "" : String(value))
        .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
          change(type === "number" ? e.target.valueAsNumber : e.target.value),
        )
}

function OptionMappings(h: UI, { values, change }: { values?: Values; change: (item?: Values) => void }) {
  // Don't place invalid JSON in a draft. Native form validation keeps Save disabled until corrected.
  return h.label.class("grow").children(
    "Parameter overrides (JSON)",
    h.input
      .class("mono")
      .prop("defaultValue", values && JSON.stringify(values))
      .attr("placeholder", '{"pathname":"/listen"}')
      .prop("oninput", (e: DomEvent<HTMLInputElement>) => {
        const input = e.target
        input.setCustomValidity("")
        if (!input.value.trim()) return change()
        try {
          const parsed = JSON.parse(input.value)
          if (
            !parsed ||
            Array.isArray(parsed) ||
            typeof parsed !== "object" ||
            Object.values(parsed).some((v) => !["boolean", "string", "number"].includes(typeof v))
          )
            throw new Error()
          change(parsed)
        } catch {
          input.setCustomValidity("Use a JSON object with text, number or boolean values.")
        }
      }),
  )
}

export function VariableFields(
  h: UI,
  {
    variables,
    change,
  }: {
    variables: DashboardVariable[]
    change: (next: DashboardVariable[], rename?: { from: string; to?: string }) => void
  },
) {
  return group(
    h.p(
      "Bind controls to query parameters on each report. Give viewers a list of choices, or leave it empty for admin input only.",
    ),
    variables.map((item, i) => {
      const options = item.options ?? []
      function update(next: Partial<DashboardVariable>) {
        change(
          variables.map((v, j) => (j === i ? { ...v, ...next } : v)),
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
              .on(
                "click",
                handle(() =>
                  change(
                    variables.filter((_, j) => i !== j),
                    { from: item.key },
                  ),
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
                .on(
                  "input",
                  handle((e) => update({ label: e.value })),
                ),
            ),
            Identifier(h, { label: "Control key", value: item.key, change: (key) => update({ key }) }),
            h.label(
              "Type",
              h.select
                .value(item.type)
                .on(
                  "change",
                  handle((e) => {
                    const type = e.value as DashboardVariable["type"]
                    update({
                      type,
                      default: type === "text" ? "" : type === "number" ? 0 : false,
                      options: undefined,
                    })
                  }),
                )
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
                    .on(
                      "change",
                      handle((e) => update({ default: options[Number(e.value)].value })),
                    )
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
            function edit(next: Partial<typeof option>) {
              update({
                options: options.map((v, k) => (k === j ? { ...v, ...next } : v)),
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
                    .on(
                      "input",
                      handle((e) => edit({ label: e.value })),
                    ),
                ),
                h.label(
                  "Choice value",
                  ScalarField(h, {
                    type: item.type,
                    value: option.value,
                    change: (value) => edit({ value }),
                  }),
                ),
                OptionMappings(h, { values: option.values, change: (values) => edit({ values }) }).key(
                  JSON.stringify(options.map((v) => v.label)) + j,
                ),
                h.button
                  .class("icon")
                  .attr("type", "button")
                  .attr("aria-label", "Remove choice")
                  .on(
                    "click",
                    handle(() => {
                      const remaining = options.filter((_, k) => j !== k)
                      update({
                        options: remaining.length ? remaining : undefined,
                        default:
                          item.default === option.value && remaining.length
                            ? remaining[0].value
                            : item.default,
                      })
                    }),
                  )
                  .children(X(h)),
              )
          }),
          h.button
            .attr("type", "button")
            .class("start")
            .on(
              "click",
              handle(() => {
                const value =
                  options.length === 0
                    ? (item.default ?? "")
                    : item.type === "number"
                      ? options.length
                      : item.type === "boolean"
                        ? !options[0].value
                        : ""
                update({ options: [...options, { label: String(value), value }] })
              }),
            )
            .disabled(options.length >= 100 || (item.type === "boolean" && options.length >= 2))
            .children("Add choice"),
        )
    }),
    h.button
      .class("start")
      .attr("type", "button")
      .disabled(variables.length >= 16)
      .on(
        "click",
        handle(() => change([...variables, { label: "", key: "", type: "text", default: "" }])),
      )
      .children(Plus(h), "Add control"),
  )
}

export type DashboardInput = { variables?: Values; filters?: DashboardFilters }

export const ViewControls = screen(
  "ViewControls",
  (_: {
    variables?: DashboardVariable[]
    admin: boolean
    cohorts?: string[]
    apply: (next: DashboardInput) => void
  }) => ({ filters: {} as DashboardFilters, values: {} as Values }),
  (ui, { variables = [], admin, cohorts, apply }) => {
    const [filters, setFilters] = ui.bind("filters")
    const [values, setValues] = ui.bind("values")
    const visible = variables.filter((item) => admin || item.options?.length)
    return (h) => {
      return h.form
        .class("stack dashboard-filters")
        .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
          e.preventDefault()
          apply({ variables: values, filters })
        })
        .children(
          visible.length > 0 &&
            h.div.class("studio-fields").children(
              visible.map((item) => {
                const selected = values[item.key] ?? item.default
                const update = (value: Scalar) => setValues({ ...values, [item.key]: value })
                return h.label.key(item.key).children(
                  item.label,
                  item.options?.length
                    ? h.select
                        .value(String(item.options.findIndex((o) => o.value === selected)))
                        .on(
                          "change",
                          handle((e) => update(item.options![Number(e.value)].value)),
                        )
                        .children(
                          item.options.map((option, index) =>
                            h.option.attr("value", String(index)).key(String(index)).children(option.label),
                          ),
                        )
                    : ScalarField(h, { type: item.type, value: selected, change: update }),
                )
              }),
            ),
          FilterFields(h, { value: filters, change: setFilters, admin, cohorts }),
          h.div.class("inline studio-wrap").children(
            h.button.class("primary").children("Apply filters"),
            h.button
              .attr("type", "button")
              .on(
                "click",
                handle(() => {
                  setFilters({})
                  setValues({})
                  apply({})
                }),
              )
              .children("Reset to saved"),
          ),
        )
    }
  },
)
