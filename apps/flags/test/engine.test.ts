import { describe, expect, it } from "vitest"
import { evaluate, validateConfig, validateContext } from "../src/core/engine.ts"
import { sampleConfig, sampleContext } from "../src/core/sample.ts"
import type { Condition, Config, Context, Experiment, Flag, Json, Operator, Rule } from "../src/core/types.ts"

const everyone: Rule = { name: "everyone", when: { all: [] } }
const base: Flag = {
  key: "test",
  enabled: true,
  fallback: "off",
  variants: [
    { key: "off", weight: 0, value: false },
    { key: "on", weight: 10000, value: { url: "/new" } },
  ],
  rules: [everyone],
}
const design: Experiment = {
  id: "test-exp",
  control: "off",
  primary: { key: "activate", threshold: 0.05, direction: "increase" },
  minPerArm: 500,
  windowHours: 24,
  layer: { key: "test-layer", start: 0, end: 10000 },
}
const ab: Flag = {
  ...base,
  experiment: design,
  salt: "v2",
  group: "org",
  variants: base.variants.map((v) => ({ ...v, weight: 5000 })),
}
const config = (...flags: Flag[]) => validateConfig({ segments: {}, flags })
const org = (id: string, user = "user"): Context => ({ id: user, groups: { org: { id } } })
function matches(actual: Json | undefined, op: Operator, value: Json) {
  const when: Condition = { path: "attributes.item", op, value }
  const context = { id: "user", attributes: actual === undefined ? {} : { item: actual } }
  return (
    evaluate(config({ ...base, rules: [{ ...everyone, when }] }), validateContext(context)).test.variant ===
    "on"
  )
}

describe("targeting", () => {
  it("evaluates dependencies and segments even when only the dependent flag is requested", () => {
    const snapshot = validateConfig({ ...sampleConfig, flags: [...sampleConfig.flags].reverse() })
    const decision = evaluate(snapshot, validateContext(sampleContext), {
      keys: ["missing", "menu-shortcuts"],
    })
    expect(decision).toEqual({
      "menu-shortcuts": {
        value: ["find", "pin", "share"],
        variant: "visible",
        rule: "Menu enabled",
        reason: "weighted",
      },
    })
    expect(evaluate(snapshot, { id: "unqualified" })["menu-shortcuts"].variant).toBe("hidden")
    expect(evaluate(snapshot, sampleContext, { keys: [] })).toEqual({})
  })

  it("uses first eligible rule, skips missed rollouts and returns a bounded trace without subject attributes", () => {
    const snapshot = config({
      ...base,
      rules: [
        { name: "skip", when: { any: [{ not: { any: [] } }] }, variant: "off", rollout: 0 },
        {
          name: "email",
          when: { path: "attributes.email", op: "endsWith", value: "@example.test" },
          variant: "on",
        },
        { ...everyone, variant: "off" },
      ],
    })
    const ctx = { id: "u", attributes: { email: "private@example.test" } }
    const result = evaluate(snapshot, ctx, { explain: true }).test
    expect(result).toMatchObject({ variant: "on", value: { url: "/new" }, reason: "rule", rule: "email" })
    expect(result.trace).toContain("attributes.email endsWith → true")
    expect(result.trace?.join(" ")).not.toContain("private")
    expect(evaluate(snapshot, ctx).test.trace).toBeUndefined()
    const many = Array.from({ length: 128 }, (_, i) => ({ name: String(i), when: { any: [] } }))
    expect(evaluate(config({ ...base, rules: many }), ctx, { explain: true }).test.trace).toHaveLength(66)
  })

  it("distinguishes missing, null and type mismatches without coercion or prototype access", () => {
    expect(matches(undefined, "exists", false)).toBe(true)
    expect(matches(undefined, "neq", null)).toBe(false)
    expect(matches(undefined, "notIn", [1, 2])).toBe(false)
    expect(matches(null, "exists", true)).toBe(true)
    expect(matches(null, "eq", null)).toBe(true)
    expect(matches("7", "eq", 7)).toBe(false)
    expect(matches("7", "gte", 6)).toBe(false)
    expect(matches(5, "gt", 5)).toBe(false)
    expect(matches(5, "lte", 5)).toBe(true)
    expect(matches(4, "lt", 5)).toBe(true)
    expect(matches(3, "notIn", ["3", 4])).toBe(true)
    expect(matches([1, 2], "contains", 2)).toBe(true)
    expect(matches([1, 2], "contains", "1")).toBe(false)
    expect(matches("hello", "contains", "ll")).toBe(true)
    expect(matches("hello", "startsWith", "HE")).toBe(false)
    const when: Condition = { path: "attributes.toString", op: "exists", value: true }
    const s = config({ ...base, rules: [{ ...everyone, when }] })
    expect(evaluate(s, { id: "a", attributes: {} }).test.variant).toBe("off")
  })

  it("supports nested, cross-entity criteria with reusable segments", () => {
    const s: Config = {
      segments: {
        a: {
          any: [
            { path: "id", op: "eq", value: "staff" },
            { path: "groups.org.id", op: "in", value: ["alpha", "beta"] },
          ],
        },
        b: {
          all: [
            { segment: "a" },
            { not: { path: "attributes.history.0.changed", op: "exists", value: true } },
          ],
        },
      },
      flags: [{ ...base, rules: [{ ...everyone, when: { segment: "b" } }] }],
    }
    validateConfig(s)
    expect(evaluate(s, org("alpha")).test.variant).toBe("on")
    expect(evaluate(s, org("gamma")).test.variant).toBe("off")
    expect(evaluate(s, { id: "staff", attributes: { history: [{ changed: false }] } }).test.variant).toBe(
      "off",
    )
  })

  it("orders SemVer numeric and pre-release components exactly", () => {
    expect(matches("1.10.0+hash", "semverGte", "1.10.0+other")).toBe(true)
    expect(matches("1.0.0-rc.2", "semverLt", "1.0.0-rc.10")).toBe(true)
    expect(matches("1.0.0-rc.2", "semverLt", "1.0.0")).toBe(true)
    expect(matches("1.0.0-1", "semverLt", "1.0.0-alpha")).toBe(true)
    expect(matches("1.0.0-alpha", "semverLt", "1.0.0-alpha.1")).toBe(true)
    expect(matches("1.0.9007199254740992", "semverLt", "1.0.9007199254740993")).toBe(true)
    for (const bad of ["1.2", "v1.2.3", "01.0.0", "1.0.0-01", "1.0.0-β", ""]) {
      expect(matches(bad, "semverLt", "2.0.0")).toBe(false)
      expect(() => matches("1.0.0", "semverGte", bad)).toThrow()
    }
  })

  it("matches strict IPv4 and IPv6 networks at bit boundaries", () => {
    expect(matches("10.0.127.255", "cidr", "10.0.0.0/17")).toBe(true)
    expect(matches("10.0.128.0", "cidr", "10.0.0.0/17")).toBe(false)
    expect(matches("10.0.0.01", "cidr", "0.0.0.0/0")).toBe(false)
    expect(matches("2001:DB8:abcd:7fff::42", "cidr", "2001:db8:abcd::/49")).toBe(true)
    expect(matches("2001:db8:abcd:8000::", "cidr", "2001:db8:abcd::/49")).toBe(false)
    expect(matches("::ffff:192.0.2.1", "cidr", "::ffff:c000:201/128")).toBe(true)
    expect(matches("::1", "cidr", "0.0.0.0/0")).toBe(false)
    expect(matches("::1::2", "cidr", "::/0")).toBe(false)
    for (const bad of ["::/129", "192.0.2.1/33", "2001::1::2/0", "999.0.0.0/0", "10.0.0.0/-1"])
      expect(() => matches("::", "cidr", bad)).toThrow()
  })
})

describe("allocation", () => {
  it("locks the portable SHA-256 assignment protocol, including rejection sampling", () => {
    const s = config({ ...ab, rules: [{ ...everyone, rollout: 9999 }] })
    const examples = [
      ["abc", 2122, 5779, 7744],
      ["🏆", 526, 8698, 6070],
      ["a/b.12", 9270, 7995, 6146],
    ] as const
    for (const [id, variant, rollout, layer] of examples) {
      const d = evaluate(s, org(id), { explain: true }).test
      expect(d.trace).toContain(`layer test-layer bucket ${layer} in [0, 10000)`)
      expect(d.trace).toContain(`rollout ${rollout} < 9999 → true`)
      expect(d.trace).toContain(`variant bucket ${variant}`)
      expect(d.unit).toBe(id)
      expect(d.variant).toBe(variant < 5000 ? "off" : "on")
      expect(evaluate(s, org(id, "different-user"), { explain: true }).test).toEqual(d)
    }
    // First uint32 is 4294964348, outside the last complete bin.
    expect(evaluate(config(ab), org("1072113"), { explain: true }).test.trace).toContain(
      "variant bucket 1095",
    )
  })

  it("returns no exposure on missing unit, disabled flag, no match or outside layer", () => {
    expect(evaluate(config(ab), { id: "a" }).test).toEqual({
      variant: "off",
      value: false,
      reason: "missing-group",
    })
    const result = (f: Partial<Flag>) => evaluate(config({ ...ab, ...f }), org("abc")).test
    expect(result({ enabled: false })).toEqual({ variant: "off", value: false, reason: "disabled" })
    expect(result({ rules: [] })).toEqual({ variant: "off", value: false, reason: "fallback" })
    expect(result({ experiment: { ...design, layer: { key: "test-layer", start: 0, end: 7744 } } })).toEqual({
      variant: "off",
      value: false,
      reason: "outside-layer",
    })
    expect(result({})).toMatchObject({ variant: "off", experiment: design.id, unit: "abc" })
  })

  it("interpolates ramps, clamps endpoints and leaves existing assignments unchanged", () => {
    const start = "2026-02-01T00:00:00Z"
    const end = "2026-02-01T01:00:00Z"
    const ramp = { start, end, from: 0, to: 10000 }
    const s = config({ ...ab, rules: [{ ...everyone, ramp }] })
    const at = (minute: number) => evaluate(s, org("abc"), { now: Date.parse(start) + minute * 60_000 }).test
    expect(at(-1).reason).toBe("fallback")
    expect(at(30).reason).toBe("fallback")
    expect(at(35).experiment).toBe(design.id)
    expect(at(60)).toEqual(at(35))
    expect(at(90)).toEqual(at(35))
    const down = config({ ...ab, rules: [{ ...everyone, ramp: { ...ramp, from: 8000, to: 1000 } }] })
    expect(evaluate(down, org("abc"), { now: Date.parse(start) }).test.experiment).toBe(design.id)
    expect(evaluate(down, org("abc"), { now: Date.parse(end) }).test.reason).toBe("fallback")
  })

  it("partitions a layer without collisions or holes and keeps variant draws independent of inclusion", () => {
    const s = config(
      { ...ab, experiment: { ...design, layer: { key: "layer", start: 0, end: 4000 } } },
      {
        ...ab,
        key: "other",
        experiment: { ...design, id: "other", layer: { key: "layer", start: 4000, end: 10000 } },
      },
    )
    const half = config({ ...ab, rules: [{ ...everyone, rollout: 5000 }] })
    let first = 0,
      left = 0,
      right = 0
    for (let i = 0; i < 3000; i++) {
      const ctx = org(String(i))
      const { test, other } = evaluate(s, ctx)
      if (!!test.experiment === !!other.experiment) throw new Error(`Layer collision or hole at ${i}`)
      if (test.experiment) first++
      const d = evaluate(half, ctx).test
      if (d.experiment) d.variant === "off" ? left++ : right++
    }
    expect(first).toBeGreaterThan(1050)
    expect(first).toBeLessThan(1350)
    for (const count of [left, right]) {
      expect(count).toBeGreaterThan(625)
      expect(count).toBeLessThan(875)
    }
  })
})

describe("validation", () => {
  it("rejects structurally invalid or excessive contexts and payloads", () => {
    for (const bad of [
      null,
      [],
      {},
      { id: "" },
      { id: "a", group: {} },
      { id: "a", groups: { org: {} } },
      { id: "a", attributes: { score: NaN } },
      { id: "a", attributes: { x: new Date() } },
      { id: "a", attributes: { list: Array(4096).fill(false) } },
    ])
      expect(() => validateContext(bad)).toThrow()
    const cyclic: Record<string, unknown> = { id: "x" }
    cyclic.attributes = cyclic
    expect(() => validateContext(cyclic)).toThrow(/deeply nested/)
    expect(() => config({ ...base, key: "__proto__" })).toThrow()
    expect(() => config({ ...base, fallback: "unknown" })).toThrow()
    expect(() => config(base, base)).toThrow(/Duplicate/)
    expect(() => config({ ...base, variants: [base.variants[0]] })).toThrow(/total/)
    expect(() => config({ ...base, rules: [everyone, everyone] })).toThrow(/Duplicate/)
    expect(() => validateConfig({ segments: {}, flags: [{ ...base, typo: true }] })).toThrow(/unknown field/)
    expect(() => validateConfig({ segments: { a: { all: [], any: [] } }, flags: [] })).toThrow(
      /unknown field/,
    )
    expect(() =>
      validateConfig({
        segments: { a: { path: "attributes.__proto__.x", op: "exists", value: true } },
        flags: [],
      }),
    ).toThrow()
    expect(() =>
      validateConfig({ segments: { a: { path: "id", op: "regex", value: ".*" } }, flags: [] }),
    ).toThrow()
  })

  it("rejects unknown references and cycles across flags and segments", () => {
    const segment = { segment: "a" }
    const f = { ...base, rules: [{ ...everyone, when: segment }] }
    expect(() => config(f)).toThrow(/unknown segment/)
    expect(() =>
      validateConfig({ flags: [f], segments: { a: { flag: "test", variant: "missing" } } }),
    ).toThrow(/unknown flag or variant/)
    expect(() => validateConfig({ flags: [f], segments: { a: { flag: "test", variant: "off" } } })).toThrow(
      /cycle/,
    )
    const segments: Config["segments"] = { a: { all: [] } }
    for (let n = 1; n < 25; n++) segments["a" + n] = { segment: n === 1 ? "a" : "a" + (n - 1) }
    expect(() => validateConfig({ flags: [], segments })).toThrow(/chain/)
  })

  it("rejects invalid rollout schedules", () => {
    const ramp = { start: "2026-01-01T00:00:00Z", end: "2026-04-01T00:00:00Z", from: 0, to: 10000 }
    for (const bad of [
      { rollout: 1.2 },
      { rollout: -1 },
      { rollout: 10001 },
      { rollout: 40, ramp },
      { ramp: { ...ramp, from: -1 } },
      { ramp: { ...ramp, start: ramp.end } },
      { ramp: { ...ramp, start: "2026-02-30T00:00:00Z" } },
      { ramp: { ...ramp, start: "2026-03-01T00:00:00" } },
    ])
      expect(() => config({ ...base, rules: [{ ...everyone, ...bad }] })).toThrow()
  })

  it("rejects ambiguous or biased experimental designs", () => {
    expect(() => config({ ...base, experiment: design })).toThrow()
    expect(() => config({ ...ab, rules: [{ ...everyone, variant: "off" }] })).toThrow(/force/)
    for (const bad of [
      { primary: { ...design.primary, threshold: 2 } },
      { guardrails: [design.primary] },
      { minPerArm: -1 },
      { windowHours: 0 },
      { control: "missing" },
      { layer: { key: "l", start: 1, end: 1 } },
    ])
      expect(() => config({ ...ab, experiment: { ...design, ...bad } })).toThrow()
    expect(() => config(ab, { ...ab, key: "other" })).toThrow(/experiment id/)
    const other = { ...ab, key: "other", experiment: { ...design, id: "other" } }
    expect(() => config(ab, other)).toThrow(/Overlapping/)
    expect(() => config(ab, { ...other, group: "workspace" })).toThrow(/randomization unit/)
  })
})
