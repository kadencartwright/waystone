import { Command, Component, Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Result, Schema } from "effect"
import { group, type UI } from "./view"
import { Braces, Columns3, Copy, Plus, Scale, Trash2 } from "./icons"
import type { Variable } from "@waystone/core/types"
import {
  available,
  buildVariant,
  convertPayloads,
  initialValue,
  share,
  splitWeights,
  DraftVariant,
  VariableConstraint,
  VariableType,
  VariableSchema,
} from "./variant-form"
import { Alert, Modal, errorText, percent, pretty } from "./ui"
import { compileSchema, schemaExample } from "@waystone/core/schema"
import "./variant-grid.css"

function Weight<M>(
  h: UI<M>,
  {
    label,
    value,
    change,
  }: {
    label: string
    value: number
    change: (weight: number) => M
  },
) {
  return h.input
    .attr("aria-label", label)
    .attr("type", "number")
    .attr("min", "0")
    .attr("max", "100")
    .attr("step", "0.01")
    .value(String(Number.isFinite(value) ? value / 100 : ""))
    .on("input", ({ value }) => change(value === "" ? NaN : Math.round(Number(value) * 100)))
}

function SplitTotal<M>(h: UI<M>, { values }: { values: number[] }) {
  const sum = values.reduce((a, b) => a + b, 0)
  const valid = sum === 10000 && values.every((n) => n >= 0 && n <= 10000)
  return h.span
    .class(`badge ${valid ? "Added" : "Removed"}`)
    .children(Number.isFinite(sum) ? `${percent(sum / 10000)} allocated` : "Enter all weights")
}

export function CustomSplit<M>(
  h: UI<M>,
  {
    index,
    variants,
    weights,
    change,
  }: {
    index: number
    variants: DraftVariant[]
    weights: Record<string, number>
    change: (weights: Record<string, number>) => M
  },
) {
  return h.div.class("split-panel").children(
    h.div.class("matrix-actions").children(
      h.strong("Split for this audience"),
      SplitTotal(h, { values: Object.values(weights) }),
      h.button
        .class("ghost")
        .on("click", change(splitWeights(variants)))
        .children(Scale(h), "Split evenly"),
    ),
    h.div.class("split-weights").children(
      variants.map((v) =>
        h.label.key(v.id).children(
          v.key,
          " (%)",
          Weight(h, {
            label: `Rule ${index + 1} weight for ${v.key} (%)`,
            value: weights[v.id],
            change: (weight) => change({ ...weights, [v.id]: weight }),
          }),
        ),
      ),
    ),
  )
}

function Cell<M>(
  h: UI<M>,
  {
    type,
    label,
    value,
    change,
  }: {
    type?: Variable["type"]
    label: string
    value: string
    change: (text: string) => M
  },
) {
  if (type === "boolean")
    return h.select
      .attr("aria-label", label)
      .value(value)
      .on("change", ({ value }) => change(value))
      .children(
        h.option.attr("value", "true").children("True"),
        h.option.attr("value", "false").children("False"),
      )
  if (type === "number")
    return h.input
      .attr("type", "number")
      .attr("step", "any")
      .attr("aria-label", label)
      .value(value)
      .on("input", ({ value }) => change(value))
  return h.textarea
    .attr("aria-label", label)
    .value(value)
    .attr("rows", String(type === "string" ? 2 : 3))
    .attr("spellcheck", type === "string" ? "true" : "false")
    .class(type === "string" ? "text-cell" : "")
    .on("input", ({ value }) => change(value))
}

const SchemaEditorMessage = UiSchema.TaggedEnum({
  UpdatedSchema: { value: Schema.String },
  ClickedExample: {},
  ClickedRemove: {},
  ClickedApply: {},
  RequestedCloseDialog: {},
})
const SchemaEditorEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  RequestedSchema: { schema: Schema.NullOr(VariableConstraint) },
})
const SchemaEditor = Html.component({
  name: "SchemaEditor",
  props: Schema.Struct({ variable: VariableSchema }),
  model: Schema.Struct({ raw: Schema.String, error: Schema.String }),
  message: SchemaEditorMessage,
  events: SchemaEditorEvents,
}).make({
  init: ({ props }) => ({ raw: pretty(props.variable.schema ?? {}), error: "" }),
  update: {
    UpdatedSchema: ($, { value }) => $.evolve({ raw: value, error: "" }),
    ClickedExample: ($) => $.evolve({ raw: pretty(schemaExample($.props.variable.type)), error: "" }),
    ClickedRemove: ($) => $.emit(SchemaEditorEvents.RequestedSchema({ schema: null })),
    RequestedCloseDialog: ($) => $.emit(SchemaEditorEvents.RequestedClose()),
    ClickedApply: ($) =>
      Result.match(
        Result.try(() => {
          const schema: unknown = JSON.parse($.model.raw)
          compileSchema(schema, $.props.variable.key)
          return Schema.decodeUnknownSync(VariableConstraint)(schema)
        }),
        {
          onSuccess: (schema) => $.emit(SchemaEditorEvents.RequestedSchema({ schema })),
          onFailure: (err) => $.evolve({ error: errorText(err) }),
        },
      ),
  },
  view: (h, { raw, error }) => {
    const { variable } = h.props
    const close = SchemaEditorMessage.RequestedCloseDialog()
    return Modal(h, {
      title: "Variable schema",
      label: variable.key,
      close,
      children: group(
        h.div.class("modal-body stack").children(
          h.p(
            "Validate every variant before publication. Use enum for allowed values, pattern for RE2 expressions, or a nested JSON Schema. Unsupported keywords are rejected.",
          ),
          h.button
            .class("start")
            .on("click", SchemaEditorMessage.ClickedExample())
            .children("Load ", variable.type, " example"),
          h.textarea
            .attr("rows", "12")
            .attr("aria-label", "Schema JSON")
            .value(raw)
            .on("input", ({ value }) => SchemaEditorMessage.UpdatedSchema({ value }))
            .attr("spellcheck", "false"),
          error && Alert(h, { children: error }),
        ),
        h.footer(
          variable.schema !== undefined &&
            h.button
              .class("danger")
              .on("click", SchemaEditorMessage.ClickedRemove())
              .children("Remove schema"),
          h.button.on("click", close).children("Cancel"),
          h.button.class("primary").on("click", SchemaEditorMessage.ClickedApply()).children("Apply schema"),
        ),
      ),
    })
  },
})

// Both editors ask the browser for destructive confirmations. Each caller
// maps the answer to its own message, so a scene can answer without a DOM.
export class ConfirmFlagChange extends Command.Service<ConfirmFlagChange>()("flags/ConfirmFlagChange", {
  args: { prompt: Schema.String },
  success: Schema.Boolean,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(({ prompt }) => Effect.sync(() => window.confirm(prompt)))
}

const Columns = Schema.mutable(Schema.Array(DraftVariant))
const Variables = Schema.mutable(Schema.Array(VariableSchema))
const GridData = { variants: Columns, variables: Schema.NullOr(Variables) }
const GridFocus = UiSchema.TaggedEnum({
  Variant: { index: Schema.Number },
  Variable: { index: Schema.Number },
})
const VariantGridMessage = UiSchema.TaggedEnum({
  ClickedChangeMode: {},
  CompletedConfirmMode: { confirmed: Schema.Boolean, ...GridData },
  ClickedAddVariant: {},
  ClickedDuplicate: { id: Schema.String },
  ClickedRemoveVariant: { id: Schema.String },
  ClickedAddVariable: {},
  ClickedRemoveVariable: { index: Schema.Number },
  CompletedConfirmRemoval: { index: Schema.Number, confirmed: Schema.Boolean },
  UpdatedVariableKey: { index: Schema.Number, key: Schema.String },
  ChangedVariableType: { index: Schema.Number, type: VariableType },
  CompletedConfirmType: { index: Schema.Number, type: VariableType, confirmed: Schema.Boolean },
  UpdatedVariantKey: { index: Schema.Number, key: Schema.String },
  UpdatedVariantName: { index: Schema.Number, name: Schema.String },
  ClickedSplitEvenly: {},
  UpdatedWeight: { index: Schema.Number, weight: Schema.Number },
  UpdatedCell: { column: Schema.Number, row: Schema.Number, text: Schema.String },
  ClickedSchema: { index: Schema.Number },
  RequestedCloseSchemaEditor: {},
  RequestedSchemaEditorConstraint: { schema: Schema.NullOr(VariableConstraint) },
  CompletedFocusKey: {},
})
const VariantGridEvents = UiSchema.TaggedEnum({
  RequestedGrid: GridData,
  RequestedAdd: { copy: Schema.NullOr(Schema.String) },
  RequestedRemove: { id: Schema.String },
  FailedConversion: { reason: Schema.String },
})
const FocusKey = Mount.make("FocusKey", {}, (node: HTMLInputElement) =>
  Effect.sync(() => {
    node.scrollIntoView({ block: "center", inline: "center" })
    node.focus({ preventScroll: true })
    node.select()
    return VariantGridMessage.CompletedFocusKey()
  }),
)

const VariantGridProps = Schema.Struct({
  ...GridData,
  existing: Schema.Boolean,
  flagKey: Schema.String,
  reserved: Schema.mutable(Schema.Array(Schema.String)),
  experiment: Schema.Boolean,
})
function convertGrid({ variables, variants, existing, flagKey, reserved }: typeof VariantGridProps.Type) {
  if (variables) {
    return {
      prompt: "Remove the variable definitions? All values will remain in the JSON payload for each variant.",
      variables: null,
      variants: variants.map((v) => ({ ...v, cells: [JSON.stringify(buildVariant(v, variables).value)] })),
    }
  }
  const next = convertPayloads(variants, flagKey, reserved)
  const key = next.variables[0].key
  const path = next.wrapped ? `["${key}"].value` : `["${key}"]`
  return {
    prompt:
      next.wrapped || (existing && next.reshaped)
        ? `This changes the raw payload. Existing readers of decision.value will need to read decision.value${path} instead. Convert this draft?`
        : null,
    variables: next.variables,
    variants: next.variants,
  }
}

export const VariantGrid = Html.component({
  name: "VariantGrid",
  props: VariantGridProps,
  model: Schema.Struct({ schema: Schema.NullOr(Schema.Number), focus: Schema.NullOr(GridFocus) }),
  message: VariantGridMessage,
  events: VariantGridEvents,
})
  .make({
    init: () => ({ schema: null, focus: null }),
    update: ($, message) => {
      const { variables, variants, reserved } = $.props
      const grid = (columns: DraftVariant[], rows = variables) =>
        $.emit(VariantGridEvents.RequestedGrid({ variants: columns, variables: rows }))
      const column = (index: number, variant: DraftVariant) => grid(variants.with(index, variant))
      const add = (copy: string | null) =>
        $.evolve({ focus: GridFocus.Variant({ index: variants.length }) }).emit(
          VariantGridEvents.RequestedAdd({ copy }),
        )
      const changeType = (index: number, type: Variable["type"]) => {
        if (!variables) return $.model
        const rows = variables.with(index, { ...variables[index], type })
        return grid(
          type === "string"
            ? variants
            : variants.map((v) => ({
                ...v,
                cells: v.cells.with(index, initialValue(type)),
              })),
          rows,
        )
      }
      return VariantGridMessage.match(message, {
        ClickedChangeMode: () => {
          const result = Result.try(() => convertGrid($.props))
          if (Result.isFailure(result))
            return $.emit(VariantGridEvents.FailedConversion({ reason: errorText(result.failure) }))
          const { prompt, ...next } = result.success
          return prompt === null
            ? grid(next.variants, next.variables)
            : $.run(
                ConfirmFlagChange.make({ prompt }).pipe(
                  Command.map((confirmed) => VariantGridMessage.CompletedConfirmMode({ confirmed, ...next })),
                ),
              )
        },
        CompletedConfirmMode: ({ confirmed, variants, variables }) =>
          confirmed ? grid(variants, variables) : $.model,
        ClickedAddVariant: () => add(null),
        ClickedDuplicate: ({ id }) => add(id),
        ClickedRemoveVariant: ({ id }) => $.emit(VariantGridEvents.RequestedRemove({ id })),
        CompletedFocusKey: () => $.evolve({ focus: null }),
        UpdatedVariantKey: ({ index, key }) => column(index, { ...variants[index], key }),
        UpdatedVariantName: ({ index, name }) => {
          const { name: previous, ...variant } = variants[index]
          return column(index, name ? { ...variant, name } : variant)
        },
        UpdatedWeight: ({ index, weight }) => column(index, { ...variants[index], weight }),
        ClickedSplitEvenly: () => grid(variants.map((v, i) => ({ ...v, weight: share(i, variants.length) }))),
        UpdatedCell: ({ column: i, row, text }) =>
          column(i, { ...variants[i], cells: variants[i].cells.with(row, text) }),
        ClickedAddVariable: () => {
          if (!variables) return $.model
          const key = available("variable", [...reserved, ...variables.map((v) => v.key)])
          return $.evolve({ focus: GridFocus.Variable({ index: variables.length }) }).emit(
            VariantGridEvents.RequestedGrid({
              variables: [...variables, { key, type: "string" }],
              variants: variants.map((v) => ({ ...v, cells: [...v.cells, ""] })),
            }),
          )
        },
        UpdatedVariableKey: ({ index, key }) =>
          variables ? grid(variants, variables.with(index, { ...variables[index], key })) : $.model,
        ClickedRemoveVariable: ({ index }) =>
          variables
            ? $.run(
                ConfirmFlagChange.make({
                  prompt: `Remove ${variables[index].key} and its values from every variant?`,
                }).pipe(
                  Command.map((confirmed) =>
                    VariantGridMessage.CompletedConfirmRemoval({ index, confirmed }),
                  ),
                ),
              )
            : $.model,
        CompletedConfirmRemoval: ({ index, confirmed }) =>
          confirmed && variables
            ? grid(
                variants.map((v) => ({ ...v, cells: v.cells.filter((_, i) => i !== index) })),
                variables.filter((_, i) => i !== index),
              )
            : $.model,
        ChangedVariableType: ({ index, type }) => {
          if (!variables) return $.model
          const prev = variables[index]
          if (type === "string" || variants.every((v) => v.cells[index] === initialValue(prev.type)))
            return changeType(index, type)
          return $.run(
            ConfirmFlagChange.make({
              prompt: `Changing the type of ${prev.key} will reset this variable in every variant. Continue?`,
            }).pipe(
              Command.map((confirmed) => VariantGridMessage.CompletedConfirmType({ index, type, confirmed })),
            ),
          )
        },
        CompletedConfirmType: ({ index, type, confirmed }) => (confirmed ? changeType(index, type) : $.model),
        ClickedSchema: ({ index }) => $.evolve({ schema: index }),
        RequestedCloseSchemaEditor: () => $.evolve({ schema: null }),
        RequestedSchemaEditorConstraint: ({ schema }) => {
          const index = $.model.schema
          if (!variables || index === null) return $.model
          const { schema: previous, ...variable } = variables[index]
          return $.evolve({ schema: null }).emit(
            VariantGridEvents.RequestedGrid({
              variants,
              variables: variables.with(index, schema === null ? variable : { ...variable, schema }),
            }),
          )
        },
      })
    },
    view: (h, { schema, focus }) => {
      const { variables, variants, experiment } = h.props
      const full = variants.length >= 32
      const field = (kind: (typeof GridFocus.Type)["_tag"], index: number) =>
        focus?._tag === kind && focus.index === index ? h.input.onMount(FocusKey()) : h.input
      return h.div.class("variant-grid").children(
        variables &&
          schema !== null &&
          SchemaEditor(h, {
            key: String(schema),
            props: { variable: variables[schema] },
            onEmit: {
              RequestedClose: () => VariantGridMessage.RequestedCloseSchemaEditor(),
              RequestedSchema: ({ schema }) => VariantGridMessage.RequestedSchemaEditorConstraint({ schema }),
            },
          }),
        h.div.class("matrix-actions").children(
          h.h3("Variants"),
          SplitTotal(h, { values: variants.map((v) => v.weight) }),
          h.button
            .class("matrix-mode")
            .on("click", VariantGridMessage.ClickedChangeMode())
            .children(variables ? [Braces(h), "Use JSON payloads"] : [Columns3(h), "Use typed variables"]),
        ),
        h.small(
          variables
            ? "One assignment serves all the values in a column. Each variable key belongs to one flag in this environment."
            : "Use typed variables to read settings individually in the SDK. Conversion wraps a single value in a named object.",
        ),
        h.div.class("matrix-actions").children(
          h.button
            .disabled(full)
            .on("click", VariantGridMessage.ClickedAddVariant())
            .children(Plus(h), "Add variant"),
          variables &&
            h.button
              .disabled(variables.length >= 64)
              .on("click", VariantGridMessage.ClickedAddVariable())
              .children(Plus(h), "Add variable"),
        ),
        h.div
          .class("table-wrap")
          .attr("role", "region")
          .attr("aria-label", "Variant matrix")
          .attr("tabindex", "0")
          .children(
            h.table.attr("aria-label", "Variant values").children(
              h.thead(
                h.tr(
                  h.th.attr("scope", "col").children("Variant", h.br, h.small("Key and optional name")),
                  variants.map((v, i) =>
                    h.th
                      .attr("scope", "col")
                      .key(v.id)
                      .children(
                        h.div.class("matrix-actions").children(
                          h.span("Variant ", String(i + 1)),
                          h.button
                            .class("icon ghost")
                            .attr("title", "Duplicate variant")
                            .attr("aria-label", `Duplicate ${v.key}`)
                            .disabled(full)
                            .on("click", VariantGridMessage.ClickedDuplicate({ id: v.id }))
                            .children(Copy(h)),
                          h.button
                            .class("icon ghost")
                            .attr("title", "Remove variant")
                            .attr("aria-label", `Remove variant ${v.key}`)
                            .disabled(variants.length <= (experiment ? 2 : 1))
                            .on("click", VariantGridMessage.ClickedRemoveVariant({ id: v.id }))
                            .children(Trash2(h)),
                        ),
                        field("Variant", i)
                          .attr("aria-label", `Variant key ${i + 1}`)
                          .value(v.key)
                          .on("input", ({ value }) =>
                            VariantGridMessage.UpdatedVariantKey({ index: i, key: value }),
                          )
                          .attr("placeholder", "Key")
                          .attr("spellcheck", "false"),
                        h.input
                          .attr("aria-label", `Variant name ${i + 1}`)
                          .value(v.name ?? "")
                          .on("input", ({ value }) =>
                            VariantGridMessage.UpdatedVariantName({ index: i, name: value }),
                          )
                          .attr("placeholder", "Name (optional)"),
                      ),
                  ),
                ),
              ),
              h.tbody(
                h.tr(
                  h.th
                    .attr("scope", "row")
                    .children(
                      "Weight (%)",
                      h.button
                        .class("matrix-even")
                        .on("click", VariantGridMessage.ClickedSplitEvenly())
                        .children(Scale(h), "Split evenly"),
                    ),
                  variants.map((v, i) =>
                    h.td.key(v.id).children(
                      Weight(h, {
                        label: `Weight for ${v.key} (%)`,
                        value: v.weight,
                        change: (weight) => VariantGridMessage.UpdatedWeight({ index: i, weight }),
                      }),
                    ),
                  ),
                ),
                variables
                  ? variables.map((variable, index) =>
                      h.tr.key(String(index)).children(
                        h.th.attr("scope", "row").children(
                          field("Variable", index)
                            .attr("aria-label", `Variable key ${index + 1}`)
                            .value(variable.key)
                            .attr("placeholder", "Variable key")
                            .attr("spellcheck", "false")
                            .on("input", ({ value }) =>
                              VariantGridMessage.UpdatedVariableKey({ index, key: value }),
                            ),
                          h.div.class("matrix-actions").children(
                            h.select
                              .attr("aria-label", `Variable type ${index + 1}`)
                              .value(variable.type)
                              .on("change", ({ value }) =>
                                Schema.is(VariableType)(value)
                                  ? VariantGridMessage.ChangedVariableType({ index, type: value })
                                  : undefined,
                              )
                              .children(
                                h.option.attr("value", "boolean").children("Boolean"),
                                h.option.attr("value", "number").children("Number"),
                                h.option.attr("value", "string").children("String"),
                                h.option.attr("value", "json").children("JSON object"),
                              ),
                            h.button
                              .class("icon ghost")
                              .disabled(variables.length === 1)
                              .attr("title", "Remove variable")
                              .attr("aria-label", `Remove variable ${variable.key}`)
                              .on("click", VariantGridMessage.ClickedRemoveVariable({ index }))
                              .children(Trash2(h)),
                          ),
                          h.button
                            .class("ghost")
                            .attr("aria-label", "Schema for " + variable.key)
                            .on("click", VariantGridMessage.ClickedSchema({ index }))
                            .children(variable.schema !== undefined ? "Edit schema" : "Add schema"),
                        ),
                        variants.map((v, i) =>
                          h.td.key(v.id).children(
                            Cell(h, {
                              type: variable.type,
                              label: `${variable.key} for ${v.key}`,
                              value: v.cells[index],
                              change: (text) =>
                                VariantGridMessage.UpdatedCell({ column: i, row: index, text }),
                            }),
                          ),
                        ),
                      ),
                    )
                  : h.tr(
                      h.th.attr("scope", "row").children("Value (JSON)"),
                      variants.map((v, i) =>
                        h.td.key(v.id).children(
                          Cell(h, {
                            label: `Value (JSON) for ${v.key}`,
                            value: v.cells[0],
                            change: (text) => VariantGridMessage.UpdatedCell({ column: i, row: 0, text }),
                          }),
                        ),
                      ),
                    ),
              ),
            ),
          ),
        experiment &&
          variants.some((v) => v.weight === 0) &&
          h.small("Each experimental variant needs traffic. Choose Split evenly or set positive weights."),
      )
    },
  })
  .pipe(Component.provide(ConfirmFlagChange.layer))
