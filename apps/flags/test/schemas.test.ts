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
      false,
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
