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

function Weight({
  label,
  value,
  change,
}: {
  label: string
  value: number
  change: (weight: number) => void
}) {
  return (
    <input
      aria-label={label}
      type="number"
      min={0}
      max={100}
      step="0.01"
      value={Number.isFinite(value) ? value / 100 : ""}
      onChange={(e) => change(Math.round(e.target.valueAsNumber * 100))}
    />
  )
}

function SplitTotal({ values }: { values: number[] }) {
  const sum = values.reduce((a, b) => a + b, 0)
  const valid = sum === 10000 && values.every((n) => n >= 0 && n <= 10000)
  return (
    <span className={`badge ${valid ? "Added" : "Removed"}`}>
      {Number.isFinite(sum) ? `${percent(sum / 10000)} allocated` : "Enter all weights"}
    </span>
  )
}

export function CustomSplit({
  index,
  variants,
  weights,
  change,
}: {
  index: number
  variants: DraftVariant[]
  weights: Record<string, number>
  change: (weights: Record<string, number>) => void
}) {
  return (
    <div className="split-panel">
      <div className="matrix-actions">
        <strong>Split for this audience</strong>
        <SplitTotal values={Object.values(weights)} />
        <button className="ghost" onClick={() => change(splitWeights(variants))}>
          <Scale />
          Split evenly
        </button>
      </div>
      <div className="split-weights">
        {variants.map((v) => (
          <label key={v.id}>
            {v.key} (%)
            <Weight
              label={`Rule ${index + 1} weight for ${v.key} (%)`}
              value={weights[v.id]}
              change={(weight) => change({ ...weights, [v.id]: weight })}
            />
          </label>
        ))}
      </div>
    </div>
  )
}

function Cell({
  type,
  label,
  value,
  change,
}: {
  type?: Variable["type"]
  label: string
  value: string
  change: (text: string) => void
}) {
  const props = { "aria-label": label, value }
  if (type === "boolean")
    return (
      <select {...props} onChange={(e) => change(e.target.value)}>
        <option value="true">True</option>
        <option value="false">False</option>
      </select>
    )
  if (type === "number")
    return <input type="number" step="any" {...props} onChange={(e) => change(e.target.value)} />
  return (
    <textarea
      {...props}
      rows={type === "string" ? 2 : 3}
      spellCheck={type === "string"}
      className={type === "string" ? "text-cell" : ""}
      onChange={(e) => change(e.target.value)}
    />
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
    return (
      <Modal title="Variable schema" label={variable.key} close={close}>
        <div className="modal-body stack">
          <p>
            Validate every variant before publication. Use enum for allowed values, pattern for RE2
            expressions, or a nested JSON Schema. Unsupported keywords are rejected.
          </p>
          <button className="start" onClick={() => setRaw(pretty(schemaExample(variable.type)))}>
            Load {variable.type} example
          </button>
          <textarea
            rows={12}
            aria-label="Schema JSON"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            spellCheck={false}
          />
          {error && <Alert>{error}</Alert>}
        </div>
        <footer>
          {variable.schema !== undefined && (
            <button className="danger" onClick={() => save()}>
              Remove schema
            </button>
          )}
          <button onClick={close}>Cancel</button>
          <button
            className="primary"
            onClick={() => {
              try {
                const parsed = JSON.parse(raw)
                compileSchema(parsed, variable.key)
                save(parsed)
              } catch (e) {
                setError(errorText(e))
              }
            }}
          >
            Apply schema
          </button>
        </footer>
      </Modal>
    )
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
    return (
      <div className="variant-grid">
        {variables && schema !== undefined && (
          <SchemaEditor
            variable={variables[schema]}
            close={() => setSchema(undefined)}
            save={(value) => {
              change({ variables: variables.with(schema, { ...variables[schema], schema: value }), variants })
              setSchema(undefined)
            }}
          />
        )}
        <div className="matrix-actions">
          <h3>Variants</h3>
          <SplitTotal values={variants.map((v) => v.weight)} />
          <button className="matrix-mode" onClick={() => attempt(toggleMode)}>
            {variables ? (
              <>
                <Braces />
                Use JSON payloads
              </>
            ) : (
              <>
                <Columns3 />
                Use typed variables
              </>
            )}
          </button>
        </div>
        <small>
          {variables
            ? "One assignment serves all the values in a column. Each variable key belongs to one flag in this environment."
            : "Use typed variables to read settings individually in the SDK. Conversion wraps a single value in a named object."}
        </small>
        <div className="matrix-actions">
          <button disabled={full} onClick={() => addColumn()}>
            <Plus />
            Add variant
          </button>
          {variables && (
            <button disabled={variables.length >= 64} onClick={addVariable}>
              <Plus />
              Add variable
            </button>
          )}
        </div>
        <div className="table-wrap" ref={matrix} role="region" aria-label="Variant matrix" tabIndex={0}>
          <table aria-label="Variant values">
            <thead>
              <tr>
                <th scope="col">
                  Variant
                  <br />
                  <small>Key and optional name</small>
                </th>
                {variants.map((v, i) => (
                  <th key={v.id} scope="col">
                    <div className="matrix-actions">
                      <span>Variant {i + 1}</span>
                      <button
                        className="icon ghost"
                        title="Duplicate variant"
                        aria-label={`Duplicate ${v.key}`}
                        disabled={full}
                        onClick={() => addColumn(v)}
                      >
                        <Copy />
                      </button>
                      <button
                        className="icon ghost"
                        title="Remove variant"
                        aria-label={`Remove variant ${v.key}`}
                        disabled={variants.length <= (experiment ? 2 : 1)}
                        onClick={() => attempt(() => remove(v))}
                      >
                        <Trash2 />
                      </button>
                    </div>
                    <input
                      aria-label={`Variant key ${i + 1}`}
                      value={v.key}
                      onChange={(e) => patch(i, { key: e.target.value })}
                      placeholder="Key"
                      spellCheck={false}
                    />
                    <input
                      aria-label={`Variant name ${i + 1}`}
                      value={v.name ?? ""}
                      onChange={(e) => patch(i, { name: e.target.value || undefined })}
                      placeholder="Name (optional)"
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">
                  Weight (%)
                  <button
                    className="matrix-even"
                    onClick={() =>
                      change({
                        variants: variants.map((v, i) => ({ ...v, weight: share(i, variants.length) })),
                      })
                    }
                  >
                    <Scale />
                    Split evenly
                  </button>
                </th>
                {variants.map((v, i) => (
                  <td key={v.id}>
                    <Weight
                      label={`Weight for ${v.key} (%)`}
                      value={v.weight}
                      change={(weight) => patch(i, { weight })}
                    />
                  </td>
                ))}
              </tr>
              {variables ? (
                variables.map((variable, index) => (
                  <tr key={index}>
                    <th scope="row">
                      <input
                        aria-label={`Variable key ${index + 1}`}
                        value={variable.key}
                        placeholder="Variable key"
                        spellCheck={false}
                        onChange={(e) =>
                          change({
                            variants,
                            variables: variables.with(index, { ...variable, key: e.target.value }),
                          })
                        }
                      />
                      <div className="matrix-actions">
                        <select
                          aria-label={`Variable type ${index + 1}`}
                          value={variable.type}
                          onChange={(e) => changeType(index, e.target.value as Variable["type"])}
                        >
                          <option value="boolean">Boolean</option>
                          <option value="number">Number</option>
                          <option value="string">String</option>
                          <option value="json">JSON object</option>
                        </select>
                        <button
                          className="icon ghost"
                          disabled={variables.length === 1}
                          title="Remove variable"
                          aria-label={`Remove variable ${variable.key}`}
                          onClick={() => deleteVariable(index)}
                        >
                          <Trash2 />
                        </button>
                      </div>
                      <button
                        className="ghost"
                        aria-label={"Schema for " + variable.key}
                        onClick={() => setSchema(index)}
                      >
                        {variable.schema !== undefined ? "Edit schema" : "Add schema"}
                      </button>
                    </th>
                    {variants.map((v, i) => (
                      <td key={v.id}>
                        <Cell
                          type={variable.type}
                          label={`${variable.key} for ${v.key}`}
                          value={v.cells[index]}
                          change={(text) => patch(i, { cells: v.cells.with(index, text) })}
                        />
                      </td>
                    ))}
                  </tr>
                ))
              ) : (
                <tr>
                  <th scope="row">Value (JSON)</th>
                  {variants.map((v, i) => (
                    <td key={v.id}>
                      <Cell
                        label={`Value (JSON) for ${v.key}`}
                        value={v.cells[0]}
                        change={(text) => patch(i, { cells: [text] })}
                      />
                    </td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {experiment && variants.some((v) => v.weight === 0) && (
          <small>Each experimental variant needs traffic. Choose Split evenly or set positive weights.</small>
        )}
      </div>
    )
  },
)
