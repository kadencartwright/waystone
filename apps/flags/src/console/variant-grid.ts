import { group, type UI, type DomEvent, handle, BindElement } from "./view"
import { screen } from "./screen"
import { Braces, Columns3, Copy, Plus, Scale, Trash2 } from "./icons"
import type { Variable } from "../core/types.js"
import {
  available,
  buildVariant,
  convertPayloads,
  initialValue,
  share,
  splitWeights,
  type DraftVariant,
} from "./variant-form"
import { Alert, Modal, errorText, percent, pretty } from "./ui"
import { compileSchema, schemaExample } from "../core/schema"
import "./variant-grid.css"

function Weight(
  h: UI,
  {
    label,
    value,
    change,
  }: {
    label: string
    value: number
    change: (weight: number) => void
  },
) {
  return h.input
    .attr("aria-label", label)
    .attr("type", "number")
    .attr("min", "0")
    .attr("max", "100")
    .attr("step", "0.01")
    .value(String(Number.isFinite(value) ? value / 100 : ""))
    .prop("oninput", (e: DomEvent<HTMLInputElement>) => change(Math.round(e.target.valueAsNumber * 100)))
}

function SplitTotal(h: UI, { values }: { values: number[] }) {
  const sum = values.reduce((a, b) => a + b, 0)
  const valid = sum === 10000 && values.every((n) => n >= 0 && n <= 10000)
  return h.span
    .class(`badge ${valid ? "Added" : "Removed"}`)
    .children(Number.isFinite(sum) ? `${percent(sum / 10000)} allocated` : "Enter all weights")
}

export function CustomSplit(
  h: UI,
  {
    index,
    variants,
    weights,
    change,
  }: {
    index: number
    variants: DraftVariant[]
    weights: Record<string, number>
    change: (weights: Record<string, number>) => void
  },
) {
  return h.div.class("split-panel").children(
    h.div.class("matrix-actions").children(
      h.strong("Split for this audience"),
      SplitTotal(h, { values: Object.values(weights) }),
      h.button
        .class("ghost")
        .on(
          "click",
          handle(() => change(splitWeights(variants))),
        )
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

function Cell(
  h: UI,
  {
    type,
    label,
    value,
    change,
  }: {
    type?: Variable["type"]
    label: string
    value: string
    change: (text: string) => void
  },
) {
  if (type === "boolean")
    return h.select
      .attr("aria-label", label)
      .value(value)
      .on(
        "change",
        handle((e) => change(e.value)),
      )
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
      .on(
        "input",
        handle((e) => change(e.value)),
      )
  return h.textarea
    .attr("aria-label", label)
    .value(value)
    .attr("rows", String(type === "string" ? 2 : 3))
    .attr("spellcheck", type === "string" ? "true" : "false")
    .class(type === "string" ? "text-cell" : "")
    .on(
      "input",
      handle((e) => change(e.value)),
    )
}

const SchemaEditor = screen(
  "SchemaEditor",
  ({ variable }: { variable: Variable; close: () => void; save: (schema?: Variable["schema"]) => void }) => ({
    raw: pretty(variable.schema ?? {}),
    error: "",
  }),
  (ui, { variable, close, save }) => {
    const [raw, setRaw] = ui.bind("raw")
    const [error, setError] = ui.bind("error")
    return (h) => {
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
              .on(
                "click",
                handle(() => setRaw(pretty(schemaExample(variable.type)))),
              )
              .children("Load ", variable.type, " example"),
            h.textarea
              .attr("rows", "12")
              .attr("aria-label", "Schema JSON")
              .value(raw)
              .on(
                "input",
                handle((e) => setRaw(e.value)),
              )
              .attr("spellcheck", "false"),
            error && Alert(h, { children: error }),
          ),
          h.footer(
            variable.schema !== undefined &&
              h.button
                .class("danger")
                .on(
                  "click",
                  handle(() => save()),
                )
                .children("Remove schema"),
            h.button.on("click", handle(close)).children("Cancel"),
            h.button
              .class("primary")
              .on(
                "click",
                handle(() => {
                  try {
                    const parsed = JSON.parse(raw)
                    compileSchema(parsed, variable.key)
                    save(parsed)
                  } catch (e) {
                    setError(errorText(e))
                  }
                }),
              )
              .children("Apply schema"),
          ),
        ),
      })
    }
  },
)

export const VariantGrid = screen(
  "VariantGrid",
  (_: {
    existing: boolean
    flagKey: string
    variables?: Variable[]
    variants: DraftVariant[]
    reserved: string[]
    experiment: boolean
    change: (update: { variants: DraftVariant[]; variables?: Variable[] }) => void
    add: (copy?: DraftVariant) => void
    remove: (v: DraftVariant) => void
    attempt: (fn: () => void) => void
  }) => ({ schema: undefined as number | undefined }),
  (ui, { existing, flagKey, variables, variants, reserved, experiment, change, add, remove, attempt }) => {
    const [schema, setSchema] = ui.bind("schema")
    const matrix = ui.ref<HTMLDivElement>("matrix", null)
    const newKey = ui.ref<string | null>("newKey", null)
    ui.observe(
      "focus-new-key",
      () => {
        if (!newKey.current) return
        const key = matrix.current?.querySelector<HTMLInputElement>(`input[aria-label="${newKey.current}"]`)
        newKey.current = null
        key?.scrollIntoView({ block: "center", inline: "center" })
        key?.focus({ preventScroll: true })
        key?.select()
      },
      [variants.length, variables?.length],
    )
    function addColumn(copy?: DraftVariant) {
      newKey.current = `Variant key ${variants.length + 1}`
      add(copy)
    }
    function patch(index: number, part: Partial<DraftVariant>) {
      change({ variants: variants.with(index, { ...variants[index], ...part }) })
    }
    function toggleMode() {
      if (variables) {
        if (
          !window.confirm(
            "Remove the variable definitions? All values will remain in the JSON payload for each variant.",
          )
        )
          return
        change({
          variables: undefined,
          variants: variants.map((v) => ({
            ...v,
            cells: [JSON.stringify(buildVariant(v, variables).value)],
          })),
        })
      } else {
        const next = convertPayloads(variants, flagKey, reserved)
        if (next.wrapped || (existing && next.reshaped)) {
          const key = next.variables[0].key
          const path = next.wrapped ? `["${key}"].value` : `["${key}"]`
          if (
            !window.confirm(
              `This changes the raw payload. Existing readers of decision.value will need to read decision.value${path} instead. Convert this draft?`,
            )
          )
            return
        }
        change({ variables: next.variables, variants: next.variants })
      }
    }
    function addVariable() {
      newKey.current = `Variable key ${variables!.length + 1}`
      const key = available("variable", [...reserved, ...variables!.map((v) => v.key)])
      change({
        variables: [...variables!, { key, type: "string" }],
        variants: variants.map((v) => ({ ...v, cells: [...v.cells, ""] })),
      })
    }
    function deleteVariable(index: number) {
      if (!window.confirm(`Remove ${variables![index].key} and its values from every variant?`)) return
      change({
        variables: variables!.filter((_, i) => i !== index),
        variants: variants.map((v) => ({ ...v, cells: v.cells.filter((_, i) => i !== index) })),
      })
    }
    function changeType(index: number, type: Variable["type"]) {
      const prev = variables![index]
      const reset = type !== "string"
      if (
        reset &&
        variants.some((v) => v.cells[index] !== initialValue(prev.type)) &&
        !window.confirm(
          `Changing the type of ${prev.key} will reset this variable in every variant. Continue?`,
        )
      )
        return
      change({
        variables: variables!.with(index, { ...prev, type }),
        variants: reset
          ? variants.map((v) => ({ ...v, cells: v.cells.with(index, initialValue(type)) }))
          : variants,
      })
    }
    const full = variants.length >= 32
    return (h) => {
      return h.div.class("variant-grid").children(
        variables &&
          schema !== undefined &&
          SchemaEditor(h, {
            variable: variables[schema],
            close: () => setSchema(undefined),
            save: (value) => {
              change({ variables: variables.with(schema, { ...variables[schema], schema: value }), variants })
              setSchema(undefined)
            },
          }),
        h.div.class("matrix-actions").children(
          h.h3("Variants"),
          SplitTotal(h, { values: variants.map((v) => v.weight) }),
          h.button
            .class("matrix-mode")
            .on(
              "click",
              handle(() => attempt(toggleMode)),
            )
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
            .on(
              "click",
              handle(() => addColumn()),
            )
            .children(Plus(h), "Add variant"),
          variables &&
            h.button
              .disabled(variables.length >= 64)
              .on("click", handle(addVariable))
              .children(Plus(h), "Add variable"),
        ),
        h.div
          .class("table-wrap")
          .onMount(BindElement({ ref: matrix }))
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
                            .on(
                              "click",
                              handle(() => addColumn(v)),
                            )
                            .children(Copy(h)),
                          h.button
                            .class("icon ghost")
                            .attr("title", "Remove variant")
                            .attr("aria-label", `Remove variant ${v.key}`)
                            .disabled(variants.length <= (experiment ? 2 : 1))
                            .on(
                              "click",
                              handle(() => attempt(() => remove(v))),
                            )
                            .children(Trash2(h)),
                        ),
                        h.input
                          .attr("aria-label", `Variant key ${i + 1}`)
                          .value(v.key)
                          .on(
                            "input",
                            handle((e) => patch(i, { key: e.value })),
                          )
                          .attr("placeholder", "Key")
                          .attr("spellcheck", "false"),
                        h.input
                          .attr("aria-label", `Variant name ${i + 1}`)
                          .value(v.name ?? "")
                          .on(
                            "input",
                            handle((e) => patch(i, { name: e.value || undefined })),
                          )
                          .attr("placeholder", "Name (optional)"),
                      ),
                  ),
                ),
              ),
              h.tbody(
                h.tr(
                  h.th.attr("scope", "row").children(
                    "Weight (%)",
                    h.button
                      .class("matrix-even")
                      .on(
                        "click",
                        handle(() =>
                          change({
                            variants: variants.map((v, i) => ({ ...v, weight: share(i, variants.length) })),
                          }),
                        ),
                      )
                      .children(Scale(h), "Split evenly"),
                  ),
                  variants.map((v, i) =>
                    h.td.key(v.id).children(
                      Weight(h, {
                        label: `Weight for ${v.key} (%)`,
                        value: v.weight,
                        change: (weight) => patch(i, { weight }),
                      }),
                    ),
                  ),
                ),
                variables
                  ? variables.map((variable, index) =>
                      h.tr.key(String(index)).children(
                        h.th.attr("scope", "row").children(
                          h.input
                            .attr("aria-label", `Variable key ${index + 1}`)
                            .value(variable.key)
                            .attr("placeholder", "Variable key")
                            .attr("spellcheck", "false")
                            .on(
                              "input",
                              handle((e) =>
                                change({
                                  variants,
                                  variables: variables.with(index, { ...variable, key: e.value }),
                                }),
                              ),
                            ),
                          h.div.class("matrix-actions").children(
                            h.select
                              .attr("aria-label", `Variable type ${index + 1}`)
                              .value(variable.type)
                              .on(
                                "change",
                                handle((e) => changeType(index, e.value as Variable["type"])),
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
                              .on(
                                "click",
                                handle(() => deleteVariable(index)),
                              )
                              .children(Trash2(h)),
                          ),
                          h.button
                            .class("ghost")
                            .attr("aria-label", "Schema for " + variable.key)
                            .on(
                              "click",
                              handle(() => setSchema(index)),
                            )
                            .children(variable.schema !== undefined ? "Edit schema" : "Add schema"),
                        ),
                        variants.map((v, i) =>
                          h.td.key(v.id).children(
                            Cell(h, {
                              type: variable.type,
                              label: `${variable.key} for ${v.key}`,
                              value: v.cells[index],
                              change: (text) => patch(i, { cells: v.cells.with(index, text) }),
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
                            change: (text) => patch(i, { cells: [text] }),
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
    }
  },
)
