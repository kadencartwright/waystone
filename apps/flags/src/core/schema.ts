import { RE2JS } from "re2js"
import type { Json } from "./types.ts"

// JSON Schema assertions supported by the Worker, local SDK and console. Reject unknown
// keywords rather than silently accepting a contract the Worker cannot enforce.
type Obj = Record<string, unknown>
type Check = (value: unknown, path: string) => string | undefined
const isObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
const options = new Set([
  "type",
  "title",
  "description",
  "enum",
  "const",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "items",
  "uniqueItems",
  "required",
  "properties",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
])
const types = ["string", "number", "integer", "boolean", "object", "array", "null"]
const canonical = (v: unknown) =>
  JSON.stringify(v, (_, x) =>
    isObject(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  )
const unique = (a: unknown[]) => new Set(a.map(canonical)).size === a.length
function ensure(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

export function compileSchema(schema: unknown, label: string) {
  let nodes = 0,
    work = 0
  function compile(raw: unknown, path: string, depth: number): Check {
    ensure(++nodes <= 256 && depth <= 12, label + " schema exceeds 256 nodes or 12 levels")
    if (typeof raw === "boolean" && depth > 0) return (_v, p) => (raw ? undefined : p + " is forbidden")
    ensure(isObject(raw), path + " must be a schema object")
    const s = raw
    for (const [k, v] of Object.entries(s)) {
      ensure(options.has(k), path + " unsupported keyword " + k)
      if (["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].includes(k))
        ensure(Number.isFinite(v), path + "." + k + " must be a number")
      if (/^(min|max)(Length|Items|Properties)$/.test(k))
        ensure(
          typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
          path + "." + k + " must be a nonnegative integer",
        )
      if (["title", "description"].includes(k))
        ensure(typeof v === "string", path + "." + k + " must be text")
    }
    const sub = (raw: unknown, key: string) => compile(raw, path + "." + key, depth + 1)
    const kind = s.type === undefined ? undefined : Array.isArray(s.type) ? s.type : [s.type]
    if (kind)
      ensure(kind.length && kind.every((t) => types.includes(t)) && unique(kind), path + " invalid type")
    let allowed: Set<string> | undefined
    if (s.enum !== undefined) {
      ensure(
        Array.isArray(s.enum) && s.enum.length > 0 && unique(s.enum),
        path + " enum must contain distinct values",
      )
      allowed = new Set(s.enum.map(canonical))
    }
    let regex: RE2JS | undefined
    if (s.pattern !== undefined) {
      ensure(
        typeof s.pattern === "string" && s.pattern.length <= 512,
        path + " pattern must be text up to 512 characters",
      )
      try {
        regex = RE2JS.compile(s.pattern)
      } catch {
        throw new Error(path + " invalid RE2 pattern")
      }
    }
    const props = new Map<string, Check>()
    if (s.properties !== undefined) {
      ensure(isObject(s.properties), path + " properties must be a map")
      for (const [k, v] of Object.entries(s.properties)) props.set(k, sub(v, "properties." + k))
    }
    const required = s.required === undefined ? [] : s.required
    ensure(
      Array.isArray(required) && required.every((k) => typeof k === "string") && unique(required),
      path + " required must list unique property names",
    )
    if (s.uniqueItems !== undefined)
      ensure(typeof s.uniqueItems === "boolean", path + " uniqueItems must be boolean")
    const extra =
      s.additionalProperties === undefined ? undefined : sub(s.additionalProperties, "additionalProperties")
    const item = s.items === undefined ? undefined : sub(s.items, "items")
    const not = s.not === undefined ? undefined : sub(s.not, "not")
    const logic = ["allOf", "anyOf", "oneOf"].flatMap((k) => {
      const arr = s[k]
      if (arr === undefined) return []
      ensure(Array.isArray(arr) && arr.length, path + "." + k + " must be a nonempty array")
      return [{ k, branches: arr.map((b, i) => sub(b, k + "." + i)) }]
    })
    return (value, p) => {
      if (++work > 200000) throw new Error(label + " schema validation budget exceeded")
      const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
      if (kind && !kind.includes(actual) && !(Number.isInteger(value) && kind.includes("integer")))
        return p + " expected " + kind.join(" or ")
      if (allowed && !allowed.has(canonical(value))) return p + " must match enum"
      if (Object.hasOwn(s, "const") && canonical(value) !== canonical(s.const)) return p + " must match const"
      if (typeof value === "number") {
        if (
          value < (s.minimum as number) ||
          value > (s.maximum as number) ||
          value <= (s.exclusiveMinimum as number) ||
          value >= (s.exclusiveMaximum as number)
        )
          return p + " outside schema range"
      }
      if (typeof value === "string") {
        const n = [...value].length
        if (n < (s.minLength as number) || n > (s.maxLength as number)) return p + " outside schema length"
        if (regex && !regex.test(value)) return p + " does not match pattern"
      }
      if (Array.isArray(value)) {
        if (value.length < (s.minItems as number) || value.length > (s.maxItems as number))
          return p + " invalid item count"
        if (s.uniqueItems && !unique(value)) return p + " requires unique items"
        if (item)
          for (const [i, v] of value.entries()) {
            const message = item(v, p + "[" + i + "]")
            if (message) return message
          }
      }
      if (isObject(value)) {
        const n = Object.keys(value).length
        if (n < (s.minProperties as number) || n > (s.maxProperties as number))
          return p + " invalid property count"
        for (const k of required) if (!Object.hasOwn(value, k)) return p + " requires " + k
        for (const [k, v] of Object.entries(value)) {
          const message = (props.get(k) ?? extra)?.(v, p + "." + k)
          if (message) return message
        }
      }
      if (not && !not(value, p)) return p + " matched an excluded schema"
      for (const { k, branches } of logic) {
        const matches = branches.filter((check) => !check(value, p)).length
        if (k === "allOf" ? matches !== branches.length : k === "anyOf" ? matches === 0 : matches !== 1)
          return p + " does not satisfy " + k
      }
    }
  }
  const check = compile(schema, label, 0)
  return (value: unknown, path: string) => {
    work = 0
    const error = check(value, path)
    if (error) throw new Error(error)
  }
}

export function schemaExample(type: string): Record<string, Json> {
  switch (type) {
    case "json":
      return {
        type: "object",
        required: ["tone"],
        properties: { tone: { type: "string", enum: ["blue", "green"] } },
        additionalProperties: false,
      }
    case "number":
      return { type: "integer", minimum: 0, maximum: 100 }
    case "boolean":
      return { type: "boolean" }
    default:
      return { type: "string", pattern: "^[A-Za-z ]+$", maxLength: 80 }
  }
}
