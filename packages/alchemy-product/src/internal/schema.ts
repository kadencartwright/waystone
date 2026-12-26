import { compileSchema as compile, draft2020, type Keyword } from "json-schema-library"
import * as format from "@hyperjump/json-schema-formats"
import { remotes } from "json-schema-library/remotes"
import { RE2JS } from "re2js"
import type { Json } from "./types.ts"

// These are bundled documents. Neither schema compilation nor validation uses a network resolver.
const metas = remotes.filter((doc) => doc.$id?.startsWith("https://json-schema.org/draft/2020-12/"))
const meta = compile({ $ref: draft2020.$schema }, { remotes: metas, formatAssertion: false })
const keywords = new Set(metas.flatMap((doc) => Object.keys(doc.properties ?? {})))
for (const obsolete of ["$recursiveRef", "$recursiveAnchor", "dependencies"]) keywords.delete(obsolete)
const assertions: Record<string, (input: string) => boolean> = {
  date: format.isDate,
  time: format.isTime,
  "date-time": format.isDateTime,
  duration: format.isDuration,
  email: format.isEmail,
  "idn-email": format.isIdnEmail,
  hostname: format.isHostname,
  "idn-hostname": format.isIdn,
  ipv4: format.isIPv4,
  ipv6: format.isIPv6,
  uri: format.isUri,
  "uri-reference": format.isUriReference,
  iri: format.isIri,
  "iri-reference": format.isIriReference,
  "uri-template": format.isUriTemplate,
  uuid: format.isUuid,
  "json-pointer": format.isJsonPointer,
  "relative-json-pointer": format.isRelativeJsonPointer,
  regex: format.isRegex,
}
const escapeToken = (name: string) => name.replaceAll("~", "~0").replaceAll("/", "~1")

type Obj = Record<string, unknown>
const isObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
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
function ensure(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

const single = new Set([
  "items",
  "contains",
  "additionalProperties",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
  "not",
  "if",
  "then",
  "else",
])
const many = new Set(["prefixItems", "allOf", "anyOf", "oneOf"])
const maps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"])
const sameInstance = new Set(["not", "allOf", "anyOf", "oneOf", "if", "then", "else", "dependentSchemas"])

// Walk schema positions only. Data in const, examples and enum can contain arbitrary keys.
// Check every reference, even in unused branches, and reject recursive paths that consume no data.
function inspect(schema: unknown, label: string) {
  const graph = new Map<string, string[]>()
  const anchors = new Map<string, string>()
  const patterns = new Map<string, RE2JS>()
  function pattern(source: unknown) {
    ensure(
      typeof source === "string" && source.length <= 512,
      label + " pattern must be text up to 512 characters",
    )
    if (!patterns.has(source)) {
      try {
        patterns.set(source, RE2JS.compile(source))
      } catch {
        throw new Error(label + " invalid RE2 pattern")
      }
    }
  }
  function walk(node: unknown, path: string, depth: number) {
    ensure(graph.size < 256 && depth <= 12, label + " schema exceeds 256 nodes or 12 levels")
    const edges: string[] = []
    graph.set(path, edges)
    if (typeof node === "boolean") return
    const location = label + path
    ensure(isObject(node), location + " must be a schema object or boolean")
    for (const [key, value] of Object.entries(node)) {
      ensure(keywords.has(key), location + " unsupported keyword " + key)
      if (key === "$schema") ensure(value === draft2020.$schema, location + " requires Draft 2020-12")
      if (key === "$id")
        ensure(
          depth === 0 && typeof value === "string" && format.isUriReference(value),
          location + " requires a valid root identifier",
        )
      if (key === "$ref" || key === "$dynamicRef") {
        ensure(typeof value === "string" && value.startsWith("#"), location + " requires a local reference")
        edges.push(decodeURIComponent(value))
      }
      if (key === "$anchor" || key === "$dynamicAnchor") {
        ensure(
          typeof value === "string" && !anchors.has("#" + value),
          location + " invalid or duplicate anchor",
        )
        anchors.set("#" + value, path)
      }
      if (key === "format")
        ensure(
          typeof value === "string" && Object.hasOwn(assertions, value),
          location + " unsupported format",
        )
      if (key === "pattern") pattern(value)
      if (key === "enum" && Array.isArray(value))
        ensure(
          value.length && new Set(value.map(canonical)).size === value.length,
          location + " enum must contain distinct values",
        )
      const visit = (child: unknown, suffix = "") => {
        const target = path + "/" + key + suffix
        if (sameInstance.has(key)) edges.push(target)
        walk(child, target, depth + 1)
      }
      if (single.has(key)) visit(value)
      if (many.has(key) && Array.isArray(value)) value.forEach((item, i) => visit(item, "/" + i))
      if (maps.has(key) && isObject(value))
        for (const [name, item] of Object.entries(value)) {
          if (key === "patternProperties") pattern(name)
          visit(item, "/" + escapeToken(name))
        }
    }
  }
  walk(schema, "#", 0)
  const active = new Set<string>()
  const checked = new Set<string>()
  function verify(ref: string) {
    const at = anchors.get(ref) ?? ref
    if (checked.has(at)) return
    ensure(!active.has(at), label + " recursive schema reference without a child value at " + at)
    const edges = graph.get(at)
    ensure(edges, label + " unresolved schema reference " + ref)
    active.add(at)
    for (const next of edges) verify(next)
    active.delete(at)
    checked.add(at)
  }
  for (const ref of graph.keys()) verify(ref)
  return patterns
}

export function compileSchema(schema: unknown, label: string) {
  const patterns = inspect(schema, label)
  const invalid = meta.validate(schema).errors[0]
  if (invalid) throw new Error(label + " " + invalid.message)

  // Keep flag validation bounded and linear in pattern input. Customize this draft only.
  let work = 0
  const matcher = (source: string) => {
    const match = patterns.get(source)!
    return Object.assign(/(?:)/u, { test: (value: string) => match.test(value) })
  }
  const rules = draft2020.keywords.map((rule): Keyword => {
    switch (rule.keyword) {
      case "$ref":
        // The library visits this keyword for every schema, including referenced subschemas.
        return {
          ...rule,
          parse(node) {
            node.validators.push(() => {
              ensure(++work <= 200_000, label + " schema validation budget exceeded")
              return undefined
            })
            return rule.parse!(node)
          },
        }
      case "pattern":
        return {
          ...rule,
          parse(node) {
            node.pattern = matcher(node.schema.pattern)
          },
        }
      case "patternProperties":
        return {
          ...rule,
          parse(node) {
            node.patternProperties = Object.keys(node.schema.patternProperties).map((name) => {
              const suffix = "/patternProperties/" + encodeURIComponent(escapeToken(name))
              return {
                name,
                pattern: matcher(name),
                node: node.compileSchema(
                  node.schema.patternProperties[name],
                  node.evaluationPath + suffix,
                  node.schemaLocation + suffix,
                ),
              }
            })
            return node.patternProperties.flatMap((item) => item.node.schemaValidation ?? [])
          },
        }
      case "additionalProperties":
        // The library ordinarily exempts "_id". All flag properties must satisfy the contract.
        return {
          ...rule,
          addValidate: (node) => node.schema.additionalProperties !== true,
          validate({ node, data, pointer, path }) {
            if (!isObject(data)) return
            for (const [property, value] of Object.entries(data)) {
              if (
                node.properties?.[property] ||
                node.patternProperties?.some((p) => p.pattern.test(property))
              )
                continue
              const at = pointer + "/" + escapeToken(property)
              if (!node.additionalProperties)
                return node.createError("no-additional-properties-error", {
                  schema: node.schema,
                  pointer: at,
                  value,
                  property,
                })
              const error = node.additionalProperties.validate(value, at, path).errors[0]
              if (error) return error
            }
          },
        }
      case "format": {
        const { parse: _parse, ...formatRule } = rule
        return {
          ...formatRule,
          validate({ node, data, pointer }) {
            if (typeof data === "string" && !assertions[node.schema.format](data))
              return node.createError(
                "format-error",
                { schema: node.schema, pointer, value: data },
                "Invalid " + node.schema.format + " at " + pointer,
              )
          },
        }
      }
      case "uniqueItems":
        // The default validator compares every pair. Flag payloads can contain large arrays.
        return {
          ...rule,
          validate({ node, data, pointer }) {
            if (!Array.isArray(data)) return
            const seen = new Set<string>()
            for (const [i, item] of data.entries()) {
              const value = canonical(item)
              if (seen.has(value))
                return node.createError(
                  "unique-items-error",
                  { schema: node.schema, pointer: pointer + "/" + i, value },
                  "Array items must be unique",
                )
              seen.add(value)
            }
          },
        }
      default:
        return rule
    }
  })
  const compiled = compile(structuredClone(schema) as Obj | boolean, {
    drafts: [{ ...draft2020, keywords: rules }],
    throwOnInvalidRef: true,
  })
  if (compiled.schemaErrors?.length) throw new Error(label + " " + compiled.schemaErrors[0].message)
  return (value: unknown, path: string) => {
    work = 0
    const error = compiled.validate(value).errors[0]
    if (error) throw new Error(path + " " + error.message)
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
