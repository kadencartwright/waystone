import { describe, expect, it } from "vitest"
import { evaluate, validateConfig } from "../src/core/engine.ts"
import { compareReleases } from "../src/core/impact.ts"
import type { Context, Experiment, Flag, Rule, Variable } from "../src/core/types.ts"

const variables: Variable[] = [
  { key: "show", type: "boolean" },
  { key: "copy", type: "string" },
  { key: "limit", type: "number" },
  { key: "style", type: "json" },
]
const control = { show: false, copy: "", limit: 0, style: {} }
const all: Rule = { name: "everyone", when: { all: [] } }
const banner: Flag = {
  key: "banner",
  enabled: true,
  variables,
  fallback: "control",
  variants: [
    { key: "control", name: "No banner", weight: 5000, value: control },
    {
      key: "a",
      weight: 2500,
      value: { show: true, copy: "Join", limit: 3, style: { palette: ["red", null] } },
    },
    { key: "b", weight: 2500, value: { show: true, copy: "Sign up", limit: 4.5, style: { size: 8 } } },
  ],
  rules: [all],
}
const experiment: Experiment = {
  id: "banner-test",
  control: "control",
  minPerArm: 500,
  windowHours: 24,
  primary: { key: "signup", direction: "increase", threshold: 0.01 },
}
const config = (...flags: unknown[]) => validateConfig({ segments: {}, flags })
const decision = (patch: Partial<Flag> = {}, ctx: Context = { id: "id-1" }) =>
  evaluate(config({ ...banner, ...patch }), ctx, { explain: true }).banner

describe("named variables", () => {
  it("returns all four typed values from one assignment, including a deliberately served fallback variant", () => {
    const variableKeys = ["show", "copy", "limit", "style"]
    expect(decision()).toMatchObject({
      reason: "weighted",
      variant: "control",
      variantName: "No banner",
      value: control,
      variableKeys,
    })
    expect(decision({ rules: [{ ...all, variant: "a" }] })).toMatchObject({
      reason: "rule",
      variant: "a",
      value: banner.variants[1].value,
      variableKeys,
    })
    expect(decision({ experiment })).toMatchObject({ experiment: "banner-test", unit: "id-1", variableKeys })
  })

  it("keeps raw fallbacks but leaves names unavailable when the user was not served a rule", () => {
    const cases: Partial<Flag>[] = [
      { enabled: false },
      { rules: [] },
      { rules: [{ ...all, rollout: 0 }] },
      { group: "workspace" },
      { experiment: { ...experiment, layer: { key: "banner", start: 0, end: 1 } } },
    ]
    for (const patch of cases) {
      const d = decision(patch)
      expect(d).toMatchObject({ variant: "control", variantName: "No banner", value: control })
      expect(d).not.toHaveProperty("variableKeys")
      expect(d).not.toHaveProperty("experiment")
    }
    const { variables: _, ...raw } = banner
    expect(evaluate(config(raw), { id: "id-1" }).banner).not.toHaveProperty("variableKeys")
  })

  it("validates every cell of every variant, including zero-weight variants", () => {
    for (const invalid of [
      null,
      [],
      "scalar",
      { ...control, extra: 0 },
      { show: false },
      { ...control, show: "false" },
      { ...control, copy: false },
      { ...control, limit: "0" },
      { ...control, limit: Infinity },
      { ...control, style: null },
      { ...control, style: [0] },
      { ...control, style: new Date() },
    ]) {
      const variants = [
        { ...banner.variants[0], weight: 10000 },
        { key: "unreachable", weight: 0, value: invalid },
      ]
      expect(() => config({ ...banner, variants })).toThrow()
    }
    for (const name of ["   ", 1, "x".repeat(257)]) {
      expect(() => config({ ...banner, variants: banner.variants.map((v) => ({ ...v, name })) })).toThrow(
        /name/,
      )
    }
  })

  it("requires 1–64 supported declarations with one owner per key across all flags", () => {
    expect(() => config(banner, { ...banner, key: "other", enabled: false })).toThrow(/Duplicate variable/)
    expect(() => config({ ...banner, variables: [...variables, variables[0]] })).toThrow(/Duplicate variable/)
    for (const declarations of [[], [{ key: "x", type: "object" }], [{ ...variables[0], extra: true }]]) {
      expect(() => config({ ...banner, variables: declarations })).toThrow(/variables/)
    }
    function many(n: number) {
      const declarations = Array.from({ length: n }, (_, i) => ({ key: "cell" + i, type: "boolean" }))
      const value = Object.fromEntries(declarations.map((d) => [d.key, false]))
      return { ...banner, variables: declarations, variants: banner.variants.map((v) => ({ ...v, value })) }
    }
    expect(() => config(many(64))).not.toThrow()
    expect(() => config(many(65))).toThrow(/64/)
  })

  it("rejects reserved variable keys and requires own properties on payloads", () => {
    function withKey(key: string, value: unknown) {
      return {
        ...banner,
        variables: [{ key, type: "boolean" }],
        variants: banner.variants.map((v) => ({ ...v, value })),
      }
    }
    for (const key of ["__proto__", "constructor", "prototype"])
      expect(() => config(withKey(key, { [key]: true }))).toThrow(/valid key/)
    expect(() => config(withKey("toString", {}))).toThrow(/requires toString/)
    expect(() => config(withKey("inherited", Object.create({ inherited: true })))).toThrow(/plain JSON/)
    expect(() => config(withKey("toString", { toString: false }))).not.toThrow()
    expect(() => config(withKey("x", JSON.parse('{"x":true,"__proto__":{}}')))).toThrow(/unknown field/)
  })

  it("detects changes to availability, ignoring presentation and declaration order", () => {
    const contexts = [{ id: "id-1" }]
    const before = config(banner)
    const { variables: _, ...raw } = banner
    for (const next of [raw, { ...banner, enabled: false }]) {
      expect(compareReleases(before, config(next), contexts).affected).toBe(1)
      expect(compareReleases(config(next), before, contexts).affected).toBe(1)
    }
    const after = config({
      ...banner,
      variables: variables.toReversed(),
      variants: banner.variants.map((v) => ({ ...v, name: "Renamed" })),
    })
    expect(compareReleases(before, after, contexts).affected).toBe(0)
  })
})

describe("per-rule distributions", () => {
  const weights = { b: 3000, a: 5000, control: 2000 }
  const custom: Rule = { ...all, name: "custom", weights }
  it("applies the audience's split in declared variant order with the existing stable bucket", () => {
    const rules: Rule[] = [{ ...custom, when: { path: "attributes.pro", op: "eq", value: true } }, all]
    const forPro = (id: string) => decision({ rules }, { id, attributes: { pro: true } })
    expect(forPro("id-0").variant).toBe("b") // bucket 9618
    expect(forPro("id-1").variant).toBe("control") // bucket 70
    const pro = forPro("id-2")
    expect(pro).toMatchObject({ variant: "a", rule: "custom", value: banner.variants[1].value })
    expect(pro.trace).toContain("variant bucket 2507")
    expect(pro.trace).toContain("rule split (bp) control=2000, a=5000, b=3000")
    const standard = decision({ rules }, { id: "id-2" })
    expect(standard).toMatchObject({ variant: "control", rule: "everyone" })
    expect(standard.trace).toContain("variant bucket 2507")
  })

  it("respects zeroes, half-open boundaries, 100% overrides and rollout fallthrough", () => {
    const variants = banner.variants.map((v) => ({ ...v, weight: v.key === "control" ? 10000 : 0 }))
    const split = (a: number) => ({ ...all, weights: { control: 0, a, b: 10000 - a } })
    const pick = (...rules: Rule[]) => decision({ variants, rules }).variant
    expect(pick(split(70))).toBe("b")
    expect(pick(split(71))).toBe("a")
    expect(pick(split(10000))).toBe("a")
    expect(pick({ ...custom, rollout: 0 }, split(0))).toBe("b")
    expect(pick(all)).toBe("control")
  })

  it("rejects incomplete, ambiguous, malformed and experimental rule splits", () => {
    for (const invalid of [
      null,
      [],
      { b: 10000 },
      { ...weights, unknown: 0 },
      { ...weights, a: "5000" },
      { ...weights, a: 4999 },
      { ...weights, b: -1, a: 8001 },
      { ...weights, a: 5000.5, b: 2999.5 },
      { ...weights, ["__proto__"]: 0 },
      Object.create(weights),
    ])
      expect(() => config({ ...banner, rules: [{ ...all, weights: invalid }] })).toThrow()
    expect(() => config({ ...banner, rules: [{ ...custom, variant: "a" }] })).toThrow(/both/)
    expect(() => config({ ...banner, rules: [custom], experiment })).toThrow(/experiment/)
  })
})
