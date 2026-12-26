import { Flag as FlagshipResource } from "@alchemy.run/cloudflare/Flagship"
import type { FlagProps, FlagCondition, FlagConditionOperator } from "@alchemy.run/cloudflare/Flagship"
import { validateConfig, type Flag, type Condition } from "../Flags.ts"

const operators: Partial<Record<string, FlagConditionOperator>> = {
  eq: "equals",
  neq: "not_equals",
  gt: "greater_than",
  gte: "greater_than_or_equals",
  lt: "less_than",
  lte: "less_than_or_equals",
  contains: "contains",
  startsWith: "starts_with",
  endsWith: "ends_with",
  in: "in",
  notIn: "not_in",
}
function compile(c: Condition): FlagCondition {
  if ("all" in c) return { logicalOperator: "AND", clauses: c.all.map(compile) }
  if ("any" in c) return { logicalOperator: "OR", clauses: c.any.map(compile) }
  if (!("path" in c) || /^attributes\.audiences(?:\.|$)/.test(c.path))
    throw Error("Flagship cannot verify audiences or dependencies")
  const operator = operators[c.op]
  if (!operator || !/^(id|attributes\.[^.]+)$/.test(c.path)) throw Error("Unsupported Flagship predicate")
  const scalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "boolean" || typeof v === "number"
  if (!scalar(c.value) && !(Array.isArray(c.value) && c.value.every(scalar)))
    throw Error("Unsupported Flagship value")
  return { attribute: c.path.replace(/^attributes\./, ""), operator, value: c.value }
}
export function compileFlagship(appId: string, flag: Flag): FlagProps {
  if (flag.experiment || flag.eligibility)
    throw Error("Flagship lacks experiment splits and immutable release receipts")
  if (flag.group || flag.variables) throw Error("Expected a simple toggle")
  validateConfig({ flags: [flag], segments: {} })
  const variations = Object.fromEntries(flag.variants.map((v) => [v.key, v.value]))
  if (flag.variants.some((v) => typeof v.value !== "boolean")) throw Error("Expected boolean variations")
  return {
    appId,
    key: flag.key,
    enabled: flag.enabled,
    defaultVariation: flag.fallback,
    variations,
    rules: flag.rules.map((rule, priority) => {
      if (rule.steps || rule.ramp || rule.bucketBy || (rule.rollout ?? 10000) !== 10000)
        throw Error("Flagship cannot preserve flagstone/v1 rollout buckets")
      const serveVariation =
        rule.variant ?? flag.variants.find((v) => (rule.weights?.[v.key] ?? v.weight) === 10000)?.key
      if (!serveVariation) throw Error("Unsupported Flagship split")
      return {
        priority,
        serveVariation,
        conditions: "all" in rule.when ? rule.when.all.map(compile) : [compile(rule.when)],
      }
    }),
  }
}
export const Flagship = {
  compile: compileFlagship,
  define: (id: string, appId: string, flag: Flag) => FlagshipResource(id, compileFlagship(appId, flag)),
}
