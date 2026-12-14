import { describe, expect, it } from "vitest"
import { validateConfig } from "../src/core/validation.ts"
import { compileSchema } from "../src/core/schema.ts"
import { sampleConfig } from "../src/core/sample.ts"
import type { Json } from "../src/core/types.ts"

describe("variable schemas", () => {
  it("enforces numeric ranges, enum and RE2 against every variant including zero traffic", () => {
    const config = structuredClone(sampleConfig)
    const offer = config.flags[3]
    const vars = offer.variables!
    vars[0].schema = { type: "string", pattern: "^(Subscribe|Try [a-z0-9 ]+)$", maxLength: 15 }
    vars[1].schema = { enum: [true, false] }
    vars[2].schema = { type: "integer", minimum: 0, maximum: 30 }
    vars[3].schema = {
      type: "object",
      properties: { tone: { enum: ["green", "blue"] } },
      additionalProperties: false,
    }
    expect(validateConfig(config)).toBe(config)
    offer.variants[1].weight += offer.variants[2].weight
    offer.variants[2].weight = 0
    const payload = offer.variants[2].value as Record<string, Json>
    for (const [key, value] of [
      ["trial-days", 30.1],
      ["trial-days", 31],
      ["checkout-label", "Hola"],
      ["badge-style", { tone: "red" }],
      ["badge-style", { x: 1 }],
    ] as const) {
      const prev = payload[key]
      payload[key] = value
      expect(() => validateConfig(config)).toThrow(key)
      payload[key] = prev
    }
  })
  it("supports nested array and object constraints, compound conditions and JSON equality", () => {
    const validate = compileSchema(
      {
        oneOf: [
          {
            type: "object",
            required: ["items"],
            properties: {
              items: { type: "array", items: { type: "integer" }, uniqueItems: true, minItems: 1 },
            },
          },
          { enum: [{ a: 1, b: 2 }] },
        ],
        not: { const: false },
      },
      "offer",
    )
    expect(() => validate({ items: [2, 4] }, "choice")).not.toThrow()
    expect(() => validate({ b: 2, a: 1 }, "choice")).not.toThrow()
    for (const value of [{ items: [1, 1] }, { items: [true] }, { items: [] }, [], false])
      expect(() => validate(value, "choice")).toThrow()
  })
  it("rejects unknown assertions, malformed constraints and invalid patterns even in unused branches", () => {
    for (const schema of [
      null,
      [],
      { pattern: "(?=bad)" },
      { pattern: 4 },
      { type: "float" },
      { enum: [0, 0] },
      { properties: { unused: { maxLength: -1 } } },
      { additionalProperties: "false" },
      { required: ["n", "n"] },
      { oneOf: [] },
      { $ref: "https://example.org" },
    ]) {
      expect(() => compileSchema(schema, "x")).toThrow()
    }
  })
})

describe("Draft 2020-12 variable contracts", () => {
  it("checks references, dependencies, conditionals, formats and unevaluated properties together", () => {
    const check = compileSchema(
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $defs: { price: { type: "number", minimum: 0, multipleOf: 0.05 } },
        type: "object",
        required: ["mode"],
        properties: {
          mode: { enum: ["trial", "paid"] },
          url: { format: "uri" },
          contact: { format: "email" },
        },
        if: { properties: { mode: { const: "paid" } } },
        then: { required: ["price"], properties: { price: { $ref: "#/$defs/price" } } },
        else: { required: ["days"], properties: { days: { type: "integer", minimum: 1 } } },
        dependentRequired: { url: ["contact"] },
        dependentSchemas: { contact: { required: ["url"] } },
        unevaluatedProperties: false,
      },
      "offer",
    )
    const paid = { mode: "paid", price: 0.15, url: "https://example.com", contact: "sales@example.com" }
    expect(() => check(paid, "paid")).not.toThrow()
    expect(() => check({ mode: "trial", days: 7 }, "trial")).not.toThrow()
    for (const invalid of [
      { ...paid, price: 0.14 },
      { ...paid, days: 7 },
      { ...paid, url: "not a URI" },
      { ...paid, contact: "one@@example.com" },
      { ...paid, contact: "" },
      { mode: "trial", days: 7, url: paid.url },
      { mode: "trial", days: 7, contact: paid.contact },
      { mode: "trial", days: -1 },
    ])
      expect(() => check(invalid, "variant")).toThrow("variant")
  })

  it("accepts tuples, bounded contains, boolean schemas and Unicode strings", () => {
    const tuple = compileSchema(
      { prefixItems: [{ const: "USD" }, { type: "integer" }], minItems: 2, items: false },
      "price",
    )
    expect(() => tuple(["USD", 1], "price")).not.toThrow()
    expect(() => tuple(["USD", 1, 2], "price")).toThrow()
    const list = compileSchema({ contains: { type: "integer" }, minContains: 2, maxContains: 3 }, "scores")
    expect(() => list([1, 2, "absent"], "scores")).not.toThrow()
    expect(() => list([1, 2, 3, 4], "scores")).toThrow()
    expect(() => list([1], "scores")).toThrow()
    expect(() => compileSchema(true, "a")({}, "ok")).not.toThrow()
    expect(() => compileSchema(false, "b")({}, "forbidden")).toThrow("forbidden")
    expect(() => compileSchema({ maxLength: 1 }, "emoji")("🎶", "note")).not.toThrow()
  })

  it("validates property names and all matching patterns, including when nested in recursive definitions", () => {
    const check = compileSchema(
      {
        type: "object",
        $anchor: "node",
        propertyNames: { pattern: "^[a-z]+$" },
        patternProperties: { "^a": { type: "string" }, z$: { minLength: 3 } },
        properties: { child: { $ref: "#node" } },
        additionalProperties: false,
      },
      "tree",
    )
    expect(() => check({ child: { az: "abc" } }, "offer")).not.toThrow()
    for (const invalid of [{ child: { az: "a" } }, { child: { az: 123 } }, { a1: "abc" }, { extra: 1 }])
      expect(() => check(invalid, "offer")).toThrow("offer")
    expect(() => compileSchema({ pattern: "(?i)hello" }, "old")("HELLO", "match")).not.toThrow()
  })

  it("enforces additional properties on every field and the RE2 contract for pattern properties", () => {
    const check = compileSchema(
      {
        patternProperties: { "(?i)^badge$": { type: "string" } },
        additionalProperties: { type: "boolean" },
      },
      "extra",
    )
    expect(() => check({ BADGE: "blue", _id: true }, "valid")).not.toThrow()
    expect(() => check({ BADGE: 42 }, "invalid")).toThrow("invalid")
    expect(() => check({ _id: 42 }, "invalid")).toThrow("invalid")
    expect(() => compileSchema({ additionalProperties: false }, "closed")({ _id: 42 }, "invalid")).toThrow(
      "invalid",
    )
  })

  it("rejects invalid contracts in unreachable branches and only resolves in-document references", () => {
    for (const schema of [
      { $schema: "https://example.org/draft" },
      { type: "string", minLenght: 1 },
      { anyOf: [true, { $ref: "#/$defs/missing" }] },
      { $defs: { a: { $ref: "https://example.org/other" } } },
      { $ref: "#" },
      { allOf: [{ $ref: "#" }] },
      { $defs: { x: { $ref: "#/$defs/y" }, y: { $ref: "#/$defs/x" } } },
      { patternProperties: { "(?=test)": true } },
      { format: "custom" },
      { properties: { unused: { multipleOf: 0 } } },
      { dependentRequired: { feature: ["a", "a"] } },
      { prefixItems: [] },
    ])
      expect(() => compileSchema(schema, "offer")).toThrow()
    const data = { $ref: "https://example.org/just-data" }
    expect(() => compileSchema({ const: data }, "json")(data, "literal")).not.toThrow()
  })
})
