import { expect, it } from "vitest"
import {
  addVariant,
  buildVariant,
  convertPayloads,
  draftVariant,
  finalizeRule,
  removeVariant,
  share,
} from "../src/console/variant-form"
import type { Json, Variable, Variant } from "../src/core/types.ts"

const draft = (values: Json[]) =>
  values.map((value, i) => draftVariant({ key: "v" + (i + 1), value, weight: share(i, values.length) }))

it("converts compatible payloads to typed cells without changing their values", () => {
  const a = { show: true, days: 8, title: "Try now", options: { compact: false } }
  const b = { options: {}, days: 0, show: false, title: 'First\n"line"' }
  const result = convertPayloads(draft([a, b]), "offer", [])
  expect(result.reshaped).toBe(false)
  expect(result.variables.map((v) => v.type)).toEqual(["boolean", "number", "string", "json"])
  expect(result.variants.map((v) => buildVariant(v, result.variables).value)).toEqual([a, b])
  const named: Variant = { key: "trial", name: "Trial", weight: 10000, value: a }
  expect(buildVariant(draftVariant(named, result.variables), result.variables)).toEqual(named)
})

it("avoids reserved names and retains arrays or mixed payloads during conversion", () => {
  const typed = convertPayloads(draft([false, true]), "offer", ["offer", "enabled"])
  expect(typed.reshaped).toBe(true)
  expect(typed.variables).toEqual([{ key: "enabled-2", type: "boolean" }])
  expect(buildVariant(typed.variants[0], typed.variables).value).toEqual({ "enabled-2": false })
  const mixed = convertPayloads(draft([null, [1, 2], "old"]), "offer", [])
  expect(mixed.wrapped).toBe(true)
  expect(mixed.variants.map((v) => buildVariant(v, mixed.variables).value)).toEqual([
    { offer: { value: null } },
    { offer: { value: [1, 2] } },
    { offer: { value: "old" } },
  ])
})

it("maintains independent traffic splits and stable references through duplicate, rename and deletion", () => {
  const variants = draft([false, true, true])
  const rules = [
    { name: "custom", when: { all: [] }, weights: { v1: 1, v2: 4999, v3: 5000 } },
    { name: "forced", when: { all: [] }, variant: "v2" },
  ]
  const next = addVariant(variants, rules, undefined, variants[1])
  expect(next.variants[3].cells).toEqual(["true"])
  expect(next.variants[3].weight).toBe(0)
  expect(next.rules[0].weights).toEqual({ v1: 1, v2: 4999, v3: 5000, v4: 0 })
  next.variants[1].key = "renamed"
  expect(finalizeRule(next.rules[1], next.variants).variant).toBe("renamed")
  expect(() => removeVariant(next.variants, next.rules, next.variants[1])).toThrow("rule serving")
  const removed = removeVariant(next.variants, next.rules, next.variants[0])
  expect(finalizeRule(removed.rules[0], removed.variants).weights).toEqual({ renamed: 5000, v3: 5000, v4: 0 })
  expect(removed.variants.reduce((sum, v) => sum + v.weight, 0)).toBe(10000)
})

it("makes exact even splits across all supported variant counts", () => {
  for (let n = 1; n <= 32; n++) {
    const weights = Array.from({ length: n }, (_, i) => share(i, n))
    expect(weights.reduce((a, b) => a + b, 0)).toBe(10000)
    expect(Math.max(...weights) - Math.min(...weights)).toBeLessThanOrEqual(1)
  }
})

it("reports empty numbers and invalid JSON cells instead of coercing them to usable values", () => {
  const variables: Variable[] = [
    { key: "days", type: "number" },
    { key: "style", type: "json" },
  ]
  const [v] = draft([null])
  expect(() => buildVariant({ ...v, cells: ["", "{}"] }, variables)).toThrow("number")
  expect(() => buildVariant({ ...v, cells: ["0", "[]"] }, variables)).toThrow("object")
  expect(() => buildVariant({ ...v, cells: ["0", "null"] }, variables)).toThrow("object")
  expect(() => buildVariant({ ...v, cells: ["0", "1"] }, [variables[0], variables[0]])).toThrow("unique")
})
