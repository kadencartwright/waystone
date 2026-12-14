import { Schema } from "effect"
import type { Json, Rule, Variable, Variant } from "@waystone/core/types"

// The editor must also represent incomplete values. Domain validation still
// runs at the boundary where the user applies a draft.
const commonMetric = {
  key: Schema.String,
  direction: Schema.Literals(["increase", "decrease"]),
  threshold: Schema.Number,
  definition: Schema.optionalKey(Schema.Struct({ key: Schema.String, revision: Schema.Number })),
}
export const MetricSchema = Schema.Union([
  Schema.Struct({ ...commonMetric, aggregation: Schema.optionalKey(Schema.Literal("binary")) }),
  Schema.Struct({
    ...commonMetric,
    aggregation: Schema.Literals(["sum", "average"]),
    min: Schema.optionalKey(Schema.Number),
    max: Schema.Number,
    currency: Schema.optionalKey(Schema.String),
  }),
])
export const ExperimentSchema = Schema.Struct({
  id: Schema.String,
  control: Schema.String,
  windowHours: Schema.Number,
  minPerArm: Schema.Number,
  primary: MetricSchema,
  guardrails: Schema.optionalKey(Schema.mutable(Schema.Array(MetricSchema))),
  secondary: Schema.optionalKey(Schema.mutable(Schema.Array(MetricSchema))),
  inference: Schema.optionalKey(Schema.Literals(["sequential", "bayesian"])),
  layer: Schema.optionalKey(Schema.Struct({ key: Schema.String, start: Schema.Number, end: Schema.Number })),
  measurement: Schema.optionalKey(
    Schema.Struct({
      exposure: Schema.String,
      activation: Schema.optionalKey(Schema.String),
      latenessMinutes: Schema.optionalKey(Schema.Number),
      outcomes: Schema.Record(Schema.String, Schema.String),
    }),
  ),
})
export const VariableType = Schema.Literals(["boolean", "number", "string", "json"])
export const VariableConstraint = Schema.Union([
  Schema.Boolean,
  Schema.Record(Schema.String, Schema.MutableJson),
])
export const VariableSchema = Schema.Struct({
  key: Schema.String,
  type: VariableType,
  schema: Schema.optionalKey(VariableConstraint),
})
// While editing, references (including per-rule weights) use a stable ID, so
// partially typed or temporarily duplicate keys cannot overwrite assignments.
export const DraftVariant = Schema.Struct({
  id: Schema.String,
  key: Schema.mutableKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  weight: Schema.Number,
  cells: Schema.mutable(Schema.Array(Schema.String)),
})
export type DraftVariant = typeof DraftVariant.Type

function encode(value: Json, type?: Variable["type"]) {
  return type === "string" ? String(value) : JSON.stringify(value)
}

function decode(text: string, label: string, type?: Variable["type"]): Json {
  if (type === "string") return text
  if (type === "number") {
    if (!text.trim() || !Number.isFinite(Number(text))) throw new Error(`Enter a number for ${label}.`)
    return Number(text)
  }
  let value: Json
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`Enter valid JSON for ${label}.`)
  }
  if (type === "json" && (!value || typeof value !== "object" || Array.isArray(value)))
    throw new Error(`${label} needs a JSON object.`)
  return value
}

export function draftVariant({ value, ...rest }: Variant, variables?: Variable[]): DraftVariant {
  const cells = variables
    ? variables.map((v) => encode((value as Record<string, Json>)[v.key], v.type))
    : [encode(value)]
  return { ...rest, id: rest.key, cells }
}

export function buildVariant({ id, cells, ...variant }: DraftVariant, variables?: Variable[]): Variant {
  if (variables && new Set(variables.map((v) => v.key)).size !== variables.length)
    throw new Error("Choose a unique key for each variable.")
  const value = variables
    ? Object.fromEntries(
        variables.map((v, i) => [v.key, decode(cells[i], `${v.key} in ${variant.key}`, v.type)]),
      )
    : decode(cells[0], `variant ${variant.key}`)
  return { ...variant, value }
}

export function available(base: string, used: string[]) {
  let result = base
  for (let suffix = 2; used.includes(result); suffix++) result = base.slice(0, 90) + "-" + suffix
  return result
}

function cellType(value: Json): Variable["type"] | undefined {
  switch (typeof value) {
    case "boolean":
      return "boolean"
    case "string":
      return "string"
    case "number":
      return "number"
    case "object":
      if (value !== null && !Array.isArray(value)) return "json"
  }
}

function commonType(values: Json[]) {
  const type = cellType(values[0])
  return values.every((v) => cellType(v) === type) ? type : undefined
}

// Preserve matching object payloads as-is. A uniform primitive becomes one
// named variable. For mixed types or arrays, keep the original JSON in a field.
export function convertPayloads(variants: DraftVariant[], flagKey: string, reserved: string[]) {
  const values = variants.map((v) => buildVariant(v).value)
  const type = commonType(values)
  const validKey = (k: string) =>
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(k) &&
    k !== "constructor" &&
    k !== "prototype" &&
    !reserved.includes(k)
  if (type === "json") {
    const objects = values as Record<string, Json>[]
    const keys = Object.keys(objects[0])
    if (
      keys.length > 0 &&
      keys.length <= 64 &&
      keys.every(validKey) &&
      objects.every(
        (obj) => Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k)),
      )
    ) {
      const variables = keys.map((key) => ({ key, type: commonType(objects.map((obj) => obj[key])) }))
      if (variables.every((v) => v.type)) {
        const typed = variables as Variable[]
        return {
          variables: typed,
          variants: variants.map((v, i) => ({
            ...v,
            cells: typed.map((t) => encode(objects[i][t.key], t.type)),
          })),
          wrapped: false,
          reshaped: false,
        }
      }
    }
  }
  const key = validKey(flagKey) ? flagKey : available(type === "boolean" ? "enabled" : "value", reserved)
  return {
    variables: [{ key, type: type ?? "json" }] as Variable[],
    variants: variants.map((v, i) => ({
      ...v,
      cells: [type ? encode(values[i], type) : encode({ value: values[i] })],
    })),
    wrapped: !type,
    reshaped: true,
  }
}

export function initialValue(type: Variable["type"]) {
  return { boolean: "false", string: "", number: "0", json: "{}" }[type]
}

// Distribute integer basis points exactly, including 3-, 6- and 7-way splits.
export function share(index: number, count: number, total = 10000) {
  return Math.floor(total / count) + (index < total % count ? 1 : 0)
}

export function splitWeights(variants: DraftVariant[]) {
  return Object.fromEntries(variants.map((v, i) => [v.id, share(i, variants.length)]))
}

type Allocation = Pick<Rule, "variant" | "weights">

export function finalizeRule(rule: Rule, variants: DraftVariant[]) {
  const result = { ...rule }
  if (rule.variant) result.variant = variants.find((v) => v.id === rule.variant)!.key
  if (rule.weights) result.weights = Object.fromEntries(variants.map((v) => [v.key, rule.weights![v.id]]))
  return result
}

export function addVariant<T extends Allocation>(
  variants: DraftVariant[],
  rules: T[],
  variables?: Variable[],
  copy?: DraftVariant,
) {
  const key = available(
    "v" + (variants.length + 1),
    variants.map((v) => v.key),
  )
  const next: DraftVariant = {
    id: available(
      key,
      variants.map((v) => v.id),
    ),
    key,
    weight: 0,
    cells: copy?.cells.slice() ?? variables?.map((v) => initialValue(v.type)) ?? variants[0].cells.slice(),
  }
  return {
    variants: [...variants, next],
    rules: rules.map((r) => (r.weights ? { ...r, weights: { ...r.weights, [next.id]: 0 } } : r)),
  }
}

export function removeVariant<T extends Allocation>(
  variants: DraftVariant[],
  rules: T[],
  removed: DraftVariant,
) {
  if (rules.some((r) => r.variant === removed.id))
    throw new Error("Change the rule serving this variant before removing it.")
  const splits = [removed.weight, ...rules.map((r) => r.weights?.[removed.id] ?? 0)]
  if (splits.some((n) => !Number.isInteger(n) || n < 0 || n > 10000))
    throw new Error("Complete the variant’s weights before redistributing traffic.")
  const remaining = variants.filter((v) => v.id !== removed.id)
  if (!remaining.length) throw new Error("A flag needs at least one variant.")
  return {
    variants: remaining.map((v, i) => ({
      ...v,
      weight: v.weight + share(i, remaining.length, removed.weight),
    })),
    rules: rules.map((r) => {
      const weights = r.weights
      if (!weights) return r
      const next = Object.fromEntries(
        remaining.map((v, i) => [v.id, weights[v.id] + share(i, remaining.length, weights[removed.id])]),
      )
      return { ...r, weights: next }
    }),
  }
}
