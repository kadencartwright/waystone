import { expect, it } from "vitest"
import { evaluate, validateConfig, validateContext } from "../src/core/engine.ts"
import { sampleConfig } from "../src/core/sample.ts"
import type { Context, Flag, Rule } from "../src/core/types.ts"

const all: Rule = { name: "Segment", when: { all: [] } }
const byAccount: Rule = { ...all, bucketBy: "attributes.accountId", rollout: 9999 }
const campaign: Flag = {
  key: "campaign",
  enabled: true,
  fallback: "off",
  variants: [
    { key: "off", weight: 5000, value: false },
    { key: "on", weight: 5000, value: true },
  ],
  rules: [byAccount],
}
const config = (rules: unknown[], patch: Partial<Flag> = {}) =>
  validateConfig({ segments: {}, flags: [{ ...campaign, ...patch, rules }] })
const result = (rules: Rule[], ctx: Context, now = 0, patch: Partial<Flag> = {}) =>
  evaluate(config(rules, patch), validateContext(ctx), { now, explain: true }).campaign
const ctx = { id: "visitor", attributes: { accountId: "tenant-7" } }
const fallback: Rule = { name: "Default", when: { all: [] }, variant: "on" }

it("uses typed property values for both rollout and variant allocation without disclosing them", () => {
  const expected = result([byAccount], ctx)
  expect(expected.trace).toContain("rollout 3731 < 9999 → true")
  expect(expected.trace).toContain("variant bucket 1370")
  expect(expected.trace?.join(" ")).not.toContain("tenant-7")
  expect(result([byAccount], { ...ctx, id: "second" })).toEqual(expected)
  expect(result([{ ...byAccount, name: "Renamed", rollout: 3732 }], ctx).trace).toContain(
    "variant bucket 1370",
  )
  expect(result([{ ...byAccount, rollout: 3731 }, fallback], ctx).rule).toBe("Default")
  for (const [accountId, slot] of [
    ["7", 7600],
    [7, 6573],
    [0, 4060],
    [false, 1735],
  ] as const)
    expect(result([byAccount], { id: "u", attributes: { accountId } }).trace).toContain(
      "variant bucket " + slot,
    )
})

it("skips missing, blank, oversized and nonscalar properties even for full delivery", () => {
  for (const accountId of [null, "", " ", "x".repeat(257), ["id"], { name: "x" }]) {
    const d = result([{ ...all, bucketBy: byAccount.bucketBy, variant: "off" }, fallback], {
      id: "u",
      attributes: { accountId },
    })
    expect(d.rule).toBe("Default")
    expect(d.trace).toContain("bucket by attributes.accountId unavailable → skip")
  }
  expect(result([byAccount], { id: "u" }).reason).toBe("fallback")
  expect(result([{ ...all, bucketBy: "attributes.toString" }], ctx).reason).toBe("fallback")
  expect(
    result([{ ...all, bucketBy: "groups.org.attributes.accounts.0" }], {
      id: "u",
      groups: { org: { id: "team", attributes: { accounts: ["tenant"] } } },
    }).rule,
  ).toBe(all.name)
})

it("preserves default draws for explicit user and group IDs and keeps different paths independent", () => {
  const grouped = { ...ctx, groups: { org: { id: "workspace" } } }
  const ordinary = { ...all, rollout: 9999 }
  function buckets(rule: Rule, patch?: Partial<Flag>) {
    return result([rule], grouped, 0, patch).trace?.filter(
      (line) => line.startsWith("rollout") || line.startsWith("variant bucket"),
    )
  }
  expect(buckets({ ...ordinary, bucketBy: "id" })).toEqual(buckets(ordinary))
  expect(buckets({ ...ordinary, bucketBy: "groups.org.id" })).toEqual(buckets(ordinary, { group: "org" }))
  expect(result([byAccount], ctx, 0, { group: "org" }).reason).toBe("missing-group")
  // A zero-percent rule primes its own draw, never the next rule's property bucket.
  const mixed = result([{ ...all, name: "First", rollout: 0 }, byAccount], ctx)
  expect(mixed.trace).toContain("rollout 3731 < 9999 → true")
  const next = result(
    [
      { ...byAccount, rollout: 0 },
      { ...ordinary, name: "Next" },
    ],
    ctx,
  )
  expect(next.trace?.filter((line) => line.startsWith("rollout")).at(-1)).toEqual(buckets(ordinary)?.[0])
})

const steps = [
  { at: "2027-03-10T02:00:00+02:00", rollout: 3731 },
  { at: "2027-03-10T00:05:00.001Z", rollout: 3732 },
  { at: "2027-03-10T01:00:00Z", rollout: 10000 },
  { at: "2027-03-11T00:00:00Z", rollout: 0 },
]
it("applies scheduled percentages at the exact UTC instant, supports reductions, and preserves assignment", () => {
  const scheduled = { ...all, bucketBy: byAccount.bucketBy, steps }
  const at = (step: number, delta = 0) =>
    result([scheduled, fallback], ctx, Date.parse(steps[step].at) + delta)
  expect(at(0, -1).trace).toContain("scheduled rollout 0 bp")
  expect(at(0).trace).toContain("scheduled rollout 3731 bp")
  expect(at(1, -1).rule).toBe("Default")
  expect(at(1).trace).toContain("variant bucket 1370")
  expect(at(2).trace).toContain("variant bucket 1370")
  expect(at(3, -1).rule).toBe("Segment")
  expect(at(3).rule).toBe("Default")
  expect(at(3, 86400000).rule).toBe("Default")
})

it("allows timed experiment enrollment but requires a stable randomization unit", () => {
  const experiment = { ...sampleConfig.flags[1].experiment!, control: "off" }
  const rule = { ...all, steps: [steps[2]] }
  const time = Date.parse(steps[2].at)
  expect(result([rule], ctx, time - 1, { experiment }).experiment).toBeUndefined()
  expect(result([rule], ctx, time, { experiment })).toMatchObject({ experiment: experiment.id, unit: ctx.id })
  expect(() => config([byAccount], { experiment })).toThrow(/bucketBy/)
})

it("rejects ambiguous schedules, malformed paths and out-of-order or invalid times", () => {
  for (const path of [
    null,
    1,
    "",
    "email",
    "attributes",
    "attributes..id",
    "groups.team",
    "groups.org.attributes",
    "groups.team.key",
    "attributes.constructor",
  ]) {
    expect(() => config([{ ...all, bucketBy: path }])).toThrow(/bucketBy/)
  }
  const ramp = { start: steps[0].at, end: steps[1].at, from: 0, to: 10000 }
  for (const fields of [
    { rollout: 1000, steps },
    { ramp, steps },
  ])
    expect(() => config([{ ...all, ...fields }])).toThrow(/only one/)
  const invalidSteps = [
    null,
    [],
    [null],
    [{ at: steps[0].at }],
    [...steps].reverse(),
    [steps[0], { at: "2027-03-10T00:00:00Z", rollout: 0 }],
    [{ at: "2027-02-29T00:00:00Z", rollout: 1 }],
    [{ at: "2027-01-01T00:00:00", rollout: 1 }],
    ...[-1, 1.5, 10001, "50"].map((rollout) => [{ at: steps[0].at, rollout }]),
  ]
  for (const invalid of invalidSteps) expect(() => config([{ ...all, steps: invalid }])).toThrow(/steps/)
  const many = Array.from({ length: 65 }, (_, i) => ({ at: new Date(i * 1000).toISOString(), rollout: i }))
  expect(() => config([{ ...all, steps: many }])).toThrow(/64/)
  expect(() => config([{ ...all, steps: many.slice(1) }])).not.toThrow()
})
