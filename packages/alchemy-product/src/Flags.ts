import type { Flag as Definition, Condition, Variant, Config } from "./internal/types.ts"
import { validateConfig } from "./internal/validation.ts"
export * from "./internal/engine.ts"
export * from "./internal/impact.ts"
export * from "./internal/matchers.ts"
export * from "./internal/schema.ts"
export type * from "./internal/types.ts"
export type Flag = Definition

// Conservative proofs only. Unknown predicates remain eligible for runtime evaluation.
function constant(c: Condition, config: Config, memo: Map<string, boolean | undefined>): boolean | undefined {
  if ("segment" in c) {
    if (!memo.has(c.segment)) memo.set(c.segment, constant(config.segments[c.segment], config, memo))
    return memo.get(c.segment)
  }
  if ("flag" in c) {
    const f = config.flags.find((f) => f.key === c.flag)!
    if (!f.enabled || !f.rules.length) return f.fallback === c.variant
  }
  if ("not" in c) {
    const value = constant(c.not, config, memo)
    return value === undefined ? undefined : !value
  }
  if ("all" in c || "any" in c) {
    const all = "all" in c
    const children = all ? c.all : c.any
    const equal = new Map()
    for (const item of children) {
      if (all && "path" in item && item.op === "eq") {
        if (equal.has(item.path) && equal.get(item.path) !== item.value) return false
        equal.set(item.path, item.value)
      }
    }
    const values = children.map((item) => constant(item, config, memo))
    return values.includes(!all) ? !all : values.includes(undefined) ? undefined : all
  }
}

export function planFlags(input: Config) {
  const config = validateConfig(input)
  const memo = new Map<string, boolean | undefined>()
  for (const flag of config.flags) {
    let covered = false
    const seen = new Set<string>()
    for (const rule of flag.rules) {
      const match = constant(rule.when, config, memo)
      const predicate = JSON.stringify(rule.when)
      if (
        covered ||
        seen.has(predicate) ||
        match === false ||
        rule.rollout === 0 ||
        rule.steps?.every((s) => !s.rollout) ||
        (rule.ramp && !rule.ramp.to && !rule.ramp.from)
      )
        throw Error("Unreachable rule " + flag.key + "/" + rule.name)
      if (!rule.bucketBy && !rule.steps && !rule.ramp && (rule.rollout ?? 10000) === 10000) {
        seen.add(predicate)
        covered = match === true
      }
    }
  }
  return config
}

export function promote(flag: Definition, winner: string): Definition {
  const { experiment, ...copy } = structuredClone(flag)
  if (!experiment || !flag.variants.some((v) => v.key === winner)) throw Error("Expected a study arm")
  for (const v of copy.variants) v.weight = v.key === winner ? 10000 : 0
  if (
    (experiment.layer && (experiment.layer.start !== 0 || experiment.layer.end !== 10000)) ||
    flag.rules.some((r) => r.ramp || r.steps || (r.rollout ?? 10000) < 10000)
  )
    copy.eligibility = { id: experiment.id, ...(experiment.layer && { layer: experiment.layer }) }
  return copy
}

export const Flag = {
  define: <T extends Definition>(flag: T) => flag,
  variants: <T extends Variant[]>(...variants: T) => variants,
  plan: planFlags,
  promote,
}
