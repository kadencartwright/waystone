import { sha256 } from "@noble/hashes/sha2.js"
import type { Condition, Config, Context, Decision, Flag, Rule } from "./types.ts"
import { compareVersions, inCidr } from "./matchers.ts"

export { validateConfig, validateContext } from "./validation.ts"

const utf8 = new TextEncoder()

// The encoded tuple and big-endian prefix are part of the SDK assignment protocol.
function bucket(...parts: string[]): number {
  let digest = sha256(utf8.encode(JSON.stringify(["flagstone/v1", ...parts])))
  // Give each basis point exactly the same number of uint32 values.
  const width = Math.floor(2 ** 32 / 10000)
  while (true) {
    const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
    for (let i = 0; i < view.byteLength; i += 4) {
      const slot = Math.floor(view.getUint32(i) / width)
      if (slot < 10000) return slot
    }
    digest = sha256(digest)
  }
}

function lookup(context: Context, path: string) {
  let current: unknown = context
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function compare(actual: unknown, { op, value }: Extract<Condition, { path: string }>): boolean {
  if (op === "exists") return (actual !== undefined) === value
  if (actual === undefined) return false
  if (op === "contains") {
    if (Array.isArray(actual)) return actual.includes(value)
    return typeof actual === "string" && typeof value === "string" && actual.includes(value)
  }
  if (actual !== null && typeof actual === "object") return false
  switch (op) {
    case "eq":
      return actual === value
    case "neq":
      return actual !== value
    case "in":
      return Array.isArray(value) && value.some((item) => item === actual)
    case "notIn":
      return Array.isArray(value) && value.every((item) => item !== actual)
    case "gt":
      return typeof actual === "number" && typeof value === "number" && actual > value
    case "gte":
      return typeof actual === "number" && typeof value === "number" && actual >= value
    case "lt":
      return typeof actual === "number" && typeof value === "number" && actual < value
    case "lte":
      return typeof actual === "number" && typeof value === "number" && actual <= value
    case "startsWith":
      return typeof actual === "string" && typeof value === "string" && actual.startsWith(value)
    case "endsWith":
      return typeof actual === "string" && typeof value === "string" && actual.endsWith(value)
    case "cidr":
      return typeof actual === "string" && typeof value === "string" && inCidr(actual, value)
    case "semverGte":
    case "semverLt": {
      if (typeof actual !== "string" || typeof value !== "string") return false
      const diff = compareVersions(actual, value)
      return diff !== undefined && (op === "semverGte" ? diff >= 0 : diff < 0)
    }
  }
}

function propertyUnit(context: Context, path: string): [string, string] | undefined {
  const value = lookup(context, path)
  if (typeof value === "string") {
    if (!value.trim() || value.length > 256) return undefined
    // Explicit ID paths use the same buckets as their flag-level counterparts.
    if (path === "id") return ["", value]
    if (/^groups\.[^.]+\.id$/.test(path)) return [path.split(".")[1], value]
  } else if (typeof value !== "boolean" && !Number.isFinite(value)) return undefined
  // A colon cannot occur in group names. JSON preserves the scalar type in the hash.
  return ["property:" + path, JSON.stringify(value)]
}

function rollout(rule: Rule, now: number) {
  if (rule.steps) {
    // Find the latest step whose start is at or before the evaluation instant.
    let lo = 0
    let hi = rule.steps.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (Date.parse(rule.steps[mid].at) <= now) lo = mid + 1
      else hi = mid
    }
    return lo ? rule.steps[lo - 1].rollout : 0
  }
  if (!rule.ramp) return rule.rollout ?? 10000
  const { start, end, from, to } = rule.ramp
  const t0 = Date.parse(start)
  const elapsed = (now - t0) / (Date.parse(end) - t0)
  return Math.floor(from + (to - from) * Math.max(0, Math.min(1, elapsed)))
}

export type EvaluateOptions = { now?: number; keys?: string[]; explain?: boolean }

/** Accepts a validated snapshot. Memoization is scoped to one evaluation and one subject. */
export function evaluate(
  config: Config,
  context: Context,
  options: EvaluateOptions = {},
): Record<string, Decision> {
  const now = options.now ?? Date.now()
  const flags = new Map(config.flags.map((f) => [f.key, f]))
  const segments = new Map<string, boolean>()
  const decisions = new Map<string, Decision>()

  function condition(c: Condition, log?: (line: string) => void): boolean {
    if ("all" in c) return c.all.every((child) => condition(child, log))
    if ("any" in c) return c.any.some((child) => condition(child, log))
    if ("not" in c) {
      const match = !condition(c.not, log)
      log?.(`not → ${match}`)
      return match
    }
    if ("flag" in c) {
      const decision = resolve(flags.get(c.flag)!)
      log?.(`prerequisite ${c.flag} = ${decision.variant} → ${decision.variant === c.variant}`)
      return decision.variant === c.variant
    }
    if ("segment" in c) {
      if (!segments.has(c.segment)) segments.set(c.segment, condition(config.segments[c.segment]!, log))
      const match = segments.get(c.segment)!
      log?.(`segment ${c.segment} → ${match}`)
      return match
    }
    const value = lookup(context, c.path)
    const match = compare(value, c)
    log?.(`${c.path} ${c.op}${value === undefined ? " (missing)" : ""} → ${match}`)
    return match
  }

  function resolve(flag: Flag): Decision {
    const saved = decisions.get(flag.key)
    if (saved) return saved
    const trace: string[] = []
    const log = options.explain
      ? (line: string) => {
          if (trace.length < 64) trace.push(line)
          else if (trace.length === 64) trace.push("Trace truncated")
        }
      : undefined
    const group = flag.group
    const unit = !group
      ? context.id
      : context.groups && Object.hasOwn(context.groups, group)
        ? context.groups[group]!.id
        : undefined
    const exp = flag.experiment
    const finish = (reason: string, variant = flag.fallback, rule?: Rule): Decision => {
      const { name, value } = flag.variants.find((v) => v.key === variant)!
      const result: Decision = { variant, value, reason }
      if (name !== undefined) result.variantName = name
      if (rule) {
        result.rule = rule.name
        // Fallback payloads stay accessible by flag, but named reads use their code defaults.
        if (flag.variables) result.variableKeys = flag.variables.map((v) => v.key)
        if (exp) {
          result.experiment = exp.id
          if (unit !== undefined) result.unit = unit
        }
      }
      if (log) {
        trace.push(`${reason} → ${variant}`)
        result.trace = trace
      }
      decisions.set(flag.key, result)
      return result
    }

    if (!flag.enabled) return finish("disabled")
    if (!unit) return finish("missing-group")
    const layer = exp?.layer ?? flag.eligibility?.layer
    if (layer) {
      // All experiments sharing a layer use the same bucket, regardless of flag or salt.
      const slot = bucket("layer", layer.key, group ?? "", unit)
      log?.(`layer ${layer.key} bucket ${slot} in [${layer.start}, ${layer.end})`)
      if (slot < layer.start || slot >= layer.end) return finish("outside-layer")
    }

    const assignment = (domain: string, source: string, identity: string) =>
      bucket(domain, flag.key, flag.salt ?? "", exp?.id ?? flag.eligibility?.id ?? "", source, identity)
    let defaultInclusion: number | undefined
    for (const rule of flag.rules) {
      log?.(`rule ${rule.name}`)
      if (!condition(rule.when, log)) continue
      let source = group ?? ""
      let identity = unit
      if (rule.bucketBy) {
        const property = propertyUnit(context, rule.bucketBy)
        if (!property) {
          log?.(`bucket by ${rule.bucketBy} unavailable → skip`)
          continue
        }
        log?.(`bucket by ${rule.bucketBy}`)
        source = property[0]
        identity = property[1]
      }
      const limit = rollout(rule, now)
      if (rule.steps) log?.(`scheduled rollout ${limit} bp`)
      if (limit < 10000) {
        const inclusion = rule.bucketBy
          ? assignment("rollout", source, identity)
          : (defaultInclusion ??= assignment("rollout", source, identity))
        log?.(`rollout ${inclusion} < ${limit} → ${inclusion < limit}`)
        if (inclusion >= limit) continue
      }
      if (rule.variant) return finish("rule", rule.variant, rule)
      // Custom splits move the existing bucket boundaries in declared variant order.
      // Never derive a new draw from the rule name or the order of a JSON map.
      const weights = rule.weights
      if (weights)
        log?.(`rule split (bp) ${flag.variants.map((v) => v.key + "=" + weights[v.key]).join(", ")}`)
      const full = flag.variants.find((v) => (weights?.[v.key] ?? v.weight) === 10000)
      if (full) return finish("weighted", full.key, rule)
      const draw = assignment("variant", source, identity)
      log?.(`variant bucket ${draw}`)
      let end = 0
      for (const variant of flag.variants) {
        end += weights?.[variant.key] ?? variant.weight
        if (draw < end) return finish("weighted", variant.key, rule)
      }
    }
    return finish("fallback")
  }

  const result: Record<string, Decision> = Object.create(null)
  for (const name of options.keys ?? flags.keys()) {
    const flag = flags.get(name)
    if (flag) result[name] = resolve(flag)
  }
  return result
}
