import { metricsFor, isNumeric } from "./measurement.ts"
import { compileSchema } from "./schema.ts"
import type { Config, Context, Metric, Variable } from "./types.ts"
import { compareVersions, parseCidr } from "./matchers.ts"

type Data = Record<string, unknown>

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
function object(x: unknown, path: string): asserts x is Data {
  check(x !== null && typeof x === "object" && !Array.isArray(x), `${path} must be an object`)
}
function shape(x: unknown, path: string, required: string[], optional: string[] = []): asserts x is Data {
  object(x, path)
  for (const key of required) check(Object.hasOwn(x, key), `${path} requires ${key}`)
  for (const key of Object.keys(x)) {
    check(required.includes(key) || optional.includes(key), `${path} has unknown field ${key}`)
  }
}
function array(x: unknown, path: string, max: number, min = 0): asserts x is unknown[] {
  check(
    Array.isArray(x) && x.length >= min && x.length <= max,
    `${path} must be an array of ${min}–${max} items`,
  )
}
function text(x: unknown, path: string, max = 256): asserts x is string {
  check(
    typeof x === "string" && x.length <= max && x.trim().length > 0,
    `${path} must be a nonempty string of up to ${max} characters`,
  )
}
const reserved = new Set(["__proto__", "constructor", "prototype"])
function key(x: unknown, path: string, group = false): asserts x is string {
  check(
    typeof x === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(x) &&
      !reserved.has(x) &&
      !(group && x.includes(".")),
    `${path} is not a valid key`,
  )
}
function unique(keys: Set<string>, name: string, path: string) {
  check(!keys.has(name), `Duplicate ${path} "${name}"`)
  keys.add(name)
}
function integer(x: unknown, path: string, min = 0, max = 10000): asserts x is number {
  check(
    typeof x === "number" && Number.isInteger(x) && x >= min && x <= max,
    `${path} must be an integer from ${min} to ${max}`,
  )
}
function scalar(x: unknown) {
  return (
    x === null ||
    typeof x === "string" ||
    typeof x === "boolean" ||
    (typeof x === "number" && Number.isFinite(x))
  )
}

// Limit the entire tree, including arbitrary variant payloads and unqueried attributes.
function json(input: unknown, budget: number, depth: number) {
  function visit(x: unknown, remaining: number) {
    check(--budget >= 0 && remaining >= 0, "JSON is too large or deeply nested")
    if (scalar(x)) return
    if (Array.isArray(x)) {
      for (const value of x) visit(value, remaining - 1)
    } else {
      object(x, "JSON value")
      const prototype = Object.getPrototypeOf(x)
      check(prototype === Object.prototype || prototype === null, "Expected plain JSON data")
      for (const value of Object.values(x)) visit(value, remaining - 1)
    }
  }
  visit(input, depth)
}

export function validateContext(input: unknown): Context {
  json(input, 4096, 24)
  shape(input, "context", ["id"], ["attributes", "groups"])
  text(input.id, "context.id")
  if (input.attributes !== undefined) object(input.attributes, "context.attributes")
  if (input.groups !== undefined) {
    object(input.groups, "context.groups")
    check(Object.keys(input.groups).length <= 64, "Too many groups")
    for (const [name, group] of Object.entries(input.groups)) {
      key(name, "group name", true)
      const path = `groups.${name}`
      shape(group, path, ["id"], ["attributes"])
      text(group.id, path + ".id")
      if (group.attributes !== undefined) object(group.attributes, path + ".attributes")
    }
  }
  return input as Context
}

function contextPath(input: unknown, path: string, scalarOnly = false) {
  text(input, path, 512)
  const parts = input.split(".")
  const [root, group, field] = parts
  if (root === "groups") key(group, path + " group", true)
  check(
    parts.every((p) => p && !reserved.has(p)) &&
      ((root === "id" && parts.length === 1) ||
        (root === "attributes" && (!scalarOnly || parts.length > 1)) ||
        (root === "groups" &&
          ((!scalarOnly && parts.length === 2) ||
            (field === "attributes" && (!scalarOnly || parts.length > 3)) ||
            (field === "id" && parts.length === 3)))),
    `${path} must address id, attributes or a group`,
  )
}

function predicate(x: Data, path: string) {
  shape(x, path, ["path", "op", "value"])
  contextPath(x.path, path + ".path")
  const value = x.value
  const error = `${path}.value is invalid for ${typeof x.op === "string" ? x.op : "operator"}`
  switch (x.op) {
    case "eq":
    case "neq":
    case "contains":
      return check(scalar(value), error)
    case "in":
    case "notIn":
      array(value, path + ".value", 1024, 1)
      return check(value.every(scalar), error)
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return check(typeof value === "number", error)
    case "exists":
      return check(typeof value === "boolean", error)
    case "startsWith":
    case "endsWith":
      return text(value, path + ".value", 1024)
    case "semverGte":
    case "semverLt":
      return check(typeof value === "string" && compareVersions(value, value) === 0, error)
    case "cidr":
      return check(typeof value === "string" && parseCidr(value), error)
    default:
      throw new Error(`${path}.op is not supported`)
  }
}

function timestamp(input: unknown, path: string): number {
  text(input, path)
  const format =
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
  const date = input.slice(0, 10)
  check(
    format.test(input) &&
      Number.isFinite(Date.parse(input)) &&
      new Date(date).toISOString().startsWith(date + "T"),
    `${path} must be an ISO date-time with an explicit timezone`,
  )
  return Date.parse(input)
}

export function validateMetric(m: unknown, path = "metric"): asserts m is Metric {
  object(m, path)
  const numeric = m.aggregation === "sum" || m.aggregation === "average"
  check(
    numeric || m.aggregation === undefined || m.aggregation === "binary",
    `${path}.aggregation must be binary, sum or average`,
  )
  shape(
    m,
    path,
    ["key", "direction", "threshold"],
    numeric ? ["aggregation", "min", "max", "currency", "definition"] : ["aggregation", "definition"],
  )
  key(m.key, path + ".key")
  if (m.definition !== undefined) {
    shape(m.definition, path + ".definition", ["key", "revision"])
    key(m.definition.key, path + ".definition.key")
    integer(m.definition.revision, path + ".definition.revision", 1, Number.MAX_SAFE_INTEGER)
  }
  check(m.direction === "increase" || m.direction === "decrease", `${path} has an invalid metric direction`)
  let range = 1
  if (numeric) {
    const min = m.min === undefined ? 0 : m.min
    check(
      typeof min === "number" &&
        min >= -1e12 &&
        min <= 0 &&
        typeof m.max === "number" &&
        m.max >= 0 &&
        m.max <= 1e12 &&
        m.max > min,
      `${path} needs different min and max bounds containing zero, within ±1e12`,
    )
    range = m.max - min
    if (m.currency !== undefined)
      check(
        typeof m.currency === "string" && /^[A-Z]{3}$/.test(m.currency),
        `${path}.currency must contain three uppercase letters`,
      )
  }
  check(
    typeof m.threshold === "number" && m.threshold >= 0 && m.threshold <= range,
    `${path} metric threshold must be in [0,${range}]`,
  )
}

type Range = { start: number; end: number; group?: string }
function experiment(
  x: unknown,
  path: string,
  variants: Set<string>,
  group: string | undefined,
  ids: Set<string>,
  layers: Map<string, Range[]>,
) {
  shape(
    x,
    path,
    ["id", "control", "primary", "windowHours", "minPerArm"],
    ["guardrails", "secondary", "inference", "layer", "measurement"],
  )
  key(x.id, path + ".id")
  unique(ids, x.id, "experiment id")
  key(x.control, path + ".control")
  check(
    variants.size >= 2 && variants.has(x.control),
    `${path} needs at least two arms including the control`,
  )
  integer(x.windowHours, path + ".windowHours", 1, 2160)
  integer(x.minPerArm, path + ".minPerArm", 1, 1_000_000_000)
  if (x.guardrails !== undefined) array(x.guardrails, path + ".guardrails", 16)
  if (x.secondary !== undefined) array(x.secondary, path + ".secondary", 16)
  check(
    x.inference === undefined || x.inference === "sequential" || x.inference === "bayesian",
    path + " has an unknown inference method",
  )
  const metrics = new Set<string>()
  for (const m of [x.primary, ...(x.guardrails ?? []), ...(x.secondary ?? [])]) {
    validateMetric(m, path + ".metric")
    check(x.inference !== "bayesian" || !isNumeric(m), "Bayesian inference requires binary metrics")
    unique(metrics, m.key, "metric key")
  }
  // Keep outcome bit indexes and D1's worst-case bind count bounded.
  check(metrics.size <= 17, "An experiment supports up to 17 metrics in total")
  if (x.measurement !== undefined) {
    const w = x.measurement
    shape(w, path + ".measurement", ["exposure", "outcomes"], ["activation", "latenessMinutes"])
    key(w.exposure, path + ".measurement.exposure")
    if (w.activation !== undefined) key(w.activation, path + ".measurement.activation")
    shape(w.outcomes, path + ".measurement.outcomes", [...metrics])
    for (const ref of Object.values(w.outcomes)) key(ref, path + ".measurement.outcomes")
    if (w.latenessMinutes !== undefined)
      integer(w.latenessMinutes, path + ".measurement.latenessMinutes", 0, 1440)
  }
  reserve(x, path, group, layers)
}

function reserve(x: Data, path: string, group: string | undefined, layers: Map<string, Range[]>) {
  if (x.layer !== undefined) {
    const layer = x.layer
    shape(layer, path + ".layer", ["key", "start", "end"])
    key(layer.key, path + ".layer.key")
    integer(layer.start, path + ".layer.start")
    integer(layer.end, path + ".layer.end")
    check(layer.start < layer.end, `${path} has an empty or reversed layer range`)
    const ranges = layers.get(layer.key) ?? []
    for (const r of ranges) {
      check(r.group === group, `Layer ${layer.key} must use the same randomization unit`)
      check(layer.end <= r.start || r.end <= layer.start, `Overlapping ranges in layer ${layer.key}`)
    }
    ranges.push({ start: layer.start, end: layer.end, ...(group === undefined ? {} : { group }) })
    layers.set(layer.key, ranges)
  }
}

function declarations(x: unknown, path: string, keys: Set<string>): asserts x is Variable[] {
  array(x, path, 64, 1)
  for (const [index, definition] of x.entries()) {
    const field = `${path}[${index}]`
    shape(definition, field, ["key", "type"], ["schema"])
    key(definition.key, field + ".key")
    unique(keys, definition.key, "variable key")
    const type = definition.type
    check(
      type === "boolean" || type === "string" || type === "number" || type === "json",
      `${field}.type must be boolean, string, number or json`,
    )
  }
}

function variableValues(value: unknown, path: string, variables: Variable[]) {
  shape(
    value,
    path,
    variables.map((v) => v.key),
  )
  for (const { key, type } of variables) {
    // json() already checks finite numbers and plain objects throughout the payload.
    if (type === "json") object(value[key], `${path}.${key}`)
    else check(typeof value[key] === type, `${path}.${key} must have type ${type}`)
  }
}

// Memoize the longest dependency path as well as detecting mixed segment/flag cycles.
function verifyGraph(graph: Map<string, Set<string>>) {
  const heights = new Map<string, number>()
  const active = new Set<string>()
  function height(key: string, depth: number): number {
    check(!active.has(key), `Dependency cycle at ${key}`)
    const known = heights.get(key)
    check(depth + (known ?? 1) <= 24, "Dependency chain exceeds 24 entries")
    if (known) return known
    active.add(key)
    let result = 1
    for (const dep of graph.get(key)!) result = Math.max(result, 1 + height(dep, depth + 1))
    active.delete(key)
    heights.set(key, result)
    return result
  }
  for (const key of graph.keys()) height(key, 0)
}

export function validateConfig(input: unknown): Config {
  json(input, 150_000, 48)
  shape(input, "config", ["flags", "segments"], ["analytics", "events"])
  if (input.events !== undefined) {
    object(input.events, "events")
    check(Object.keys(input.events).length <= 512, "Too many event definitions")
    for (const [ref, rule] of Object.entries(input.events)) {
      key(ref, "event definition")
      const field = "events." + ref
      shape(rule, field, ["event", "source"], ["where", "valueProperty", "idProperty"])
      text(rule.event, field + ".event", 200)
      check(rule.event === rule.event.trim(), "Invalid event name")
      check(
        ["server", "browser", "either"].includes(String(rule.source)) && typeof rule.source === "string",
        field + " needs a valid source",
      )
      if (rule.where !== undefined) {
        object(rule.where, field + ".where")
        check(Object.keys(rule.where).length <= 32, "Too many event predicates")
        for (const [prop, value] of Object.entries(rule.where)) {
          text(prop, field + ".property")
          check(!reserved.has(prop) && scalar(value), field + " needs scalar property filters")
        }
      }
      for (const prop of [rule.valueProperty, rule.idProperty])
        if (prop !== undefined) {
          text(prop, field + " property")
          check(!reserved.has(prop), "Invalid event property")
        }
    }
  }
  if (input.analytics !== undefined) {
    shape(input.analytics, "analytics", ["sampleRate", "retentionDays"])
    integer(input.analytics.sampleRate, "analytics.sampleRate")
    integer(input.analytics.retentionDays, "analytics.retentionDays", 1, 90)
  }
  array(input.flags, "flags", 1000)
  object(input.segments, "segments")
  const segments = input.segments
  check(Object.keys(segments).length <= 256, "Too many segments")

  const graph = new Map<string, Set<string>>()
  const byFlag = new Map<string, Set<string>>()
  const variableKeys = new Set<string>()
  const experiments = new Set<string>()
  const layers = new Map<string, Range[]>()
  let budget = 10_000
  function condition(x: unknown, path: string, refs: Set<string>, depth = 0): void {
    check(--budget >= 0 && depth <= 16, "Too many conditions or too deeply nested")
    object(x, path)
    if ("all" in x || "any" in x) {
      const op = "all" in x ? "all" : "any"
      shape(x, path, [op])
      const children = x[op]
      array(children, path + "." + op, 256)
      children.forEach((item, i) => condition(item, `${path}.${op}[${i}]`, refs, depth + 1))
    } else if ("not" in x) {
      shape(x, path, ["not"])
      condition(x.not, path + ".not", refs, depth + 1)
    } else if ("segment" in x) {
      shape(x, path, ["segment"])
      key(x.segment, path + ".segment")
      check(Object.hasOwn(segments, x.segment), `${path} refers to unknown segment ${x.segment}`)
      refs.add("segment:" + x.segment)
    } else if ("flag" in x) {
      shape(x, path, ["flag", "variant"])
      key(x.flag, path + ".flag")
      key(x.variant, path + ".variant")
      check(
        byFlag.get(x.flag)?.has(x.variant),
        `${path} refers to unknown flag or variant ${x.flag}.${x.variant}`,
      )
      refs.add("flag:" + x.flag)
    } else {
      predicate(x, path)
    }
  }

  // Index variants first so prerequisites can reference later flags.
  for (const [i, f] of input.flags.entries()) {
    const path = `flags[${i}]`
    shape(
      f,
      path,
      ["key", "enabled", "variants", "fallback", "rules"],
      ["description", "salt", "group", "experiment", "eligibility", "variables", "browser"],
    )
    key(f.key, path + ".key")
    check(!byFlag.has(f.key), `Duplicate flag key ${f.key}`)
    check(typeof f.enabled === "boolean", `${path}.enabled must be boolean`)
    if (f.browser !== undefined) check(typeof f.browser === "boolean", path + ".browser must be boolean")
    if (f.salt !== undefined) text(f.salt, path + ".salt")
    if (f.description !== undefined)
      check(
        typeof f.description === "string" && f.description.length <= 4096,
        `${path} description must be a string ≤4096 characters`,
      )
    if (f.group !== undefined) key(f.group, path + ".group", true)
    const variables = f.variables
    if (variables !== undefined) declarations(variables, path + ".variables", variableKeys)
    const constraints = variables?.flatMap((v) =>
      v.schema === undefined
        ? []
        : [{ key: v.key, check: compileSchema(v.schema, path + "." + v.key + ".schema") }],
    )
    array(f.variants, path + ".variants", 32, 1)
    const variants = new Set<string>()
    let total = 0
    for (const v of f.variants) {
      shape(v, path + ".variant", ["key", "weight", "value"], ["name"])
      key(v.key, path + ".variant.key")
      unique(variants, v.key, "variant key")
      if (v.name !== undefined) text(v.name, path + ".variant.name")
      if (variables) variableValues(v.value, `flag ${f.key}.variant ${v.key}.value`, variables)
      for (const constraint of constraints ?? [])
        constraint.check((v.value as Data)[constraint.key], f.key + "." + v.key + "." + constraint.key)
      integer(v.weight, path + ".variant.weight", f.experiment === undefined ? 0 : 1)
      total += v.weight
    }
    check(total === 10000, `${path} variant weights must total 10000`)
    key(f.fallback, path + ".fallback")
    check(variants.has(f.fallback), `${path} has an unknown fallback`)
    byFlag.set(f.key, variants)
    if (f.experiment !== undefined)
      experiment(f.experiment, path + ".experiment", variants, f.group, experiments, layers)
    if (f.eligibility !== undefined) {
      check(!f.experiment, "Cannot combine a promoted allocation and a study")
      check(
        f.variants.some((v) => (v as Data).weight === 10000),
        "A promoted allocation requires one winner",
      )
      shape(f.eligibility, path + ".eligibility", ["id"], ["layer"])
      key(f.eligibility.id, path + ".eligibility.id")
      unique(experiments, f.eligibility.id, "experiment id")
      reserve(f.eligibility, path + ".eligibility", f.group, layers)
    }
    array(f.rules, path + ".rules", 128)
  }
  for (const [name, expr] of Object.entries(segments)) {
    key(name, "segment key")
    const refs = new Set<string>()
    condition(expr, "segments." + name, refs)
    graph.set("segment:" + name, refs)
  }
  for (const f of input.flags as Config["flags"]) {
    const e = f.experiment
    if (e?.measurement) {
      const catalog = (input as Config).events ?? {}
      const ref = e.measurement.exposure
      check(Object.hasOwn(catalog, ref), "Missing exposure definition " + ref)
      check(
        !catalog[ref].valueProperty && !catalog[ref].idProperty,
        "Exposure rules cannot declare numeric properties",
      )
      const activation = e.measurement.activation
      if (activation) {
        check(Object.hasOwn(catalog, activation), "Missing activation definition " + activation)
        const rule = catalog[activation]
        check(!rule.valueProperty && !rule.idProperty, "Activation rules cannot declare numeric properties")
        check(rule.event !== catalog[ref].event, "Exposure and activation need distinct event names")
      }
      for (const m of metricsFor(e)) {
        const id = e.measurement.outcomes[m.key]
        check(Object.hasOwn(catalog, id), "Missing outcome definition " + id)
        const rule = catalog[id]
        check(rule.event !== catalog[ref].event, "Exposure and outcome need distinct event names")
        check(
          !activation || rule.event !== catalog[activation].event,
          "Activation and outcome need distinct event names",
        )
        check(
          isNumeric(m) ? !!rule.valueProperty : !rule.valueProperty && !rule.idProperty,
          "Only numeric outcomes require a value property and support a business ID",
        )
      }
    }
    const names = new Set<string>()
    const refs = new Set<string>()
    graph.set("flag:" + f.key, refs)
    for (const [i, rule] of f.rules.entries()) {
      const path = `flag ${f.key}.rules[${i}]`
      shape(rule, path, ["name", "when"], ["variant", "rollout", "ramp", "weights", "bucketBy", "steps"])
      text(rule.name, path + ".name")
      unique(names, rule.name, "rule name")
      condition(rule.when, path + ".when", refs)
      if (f.eligibility)
        check(
          rule.weights === undefined && rule.variant === undefined && rule.bucketBy === undefined,
          "Cannot override a promoted allocation",
        )
      if (rule.variant !== undefined) {
        check(!f.experiment, `${path} cannot force a variant in an experiment`)
        check(byFlag.get(f.key)!.has(rule.variant), `${path} has an unknown variant`)
      }
      if (rule.weights !== undefined) {
        check(!f.experiment, `${path} must use the experiment's allocation`)
        check(rule.variant === undefined, `${path} cannot specify both variant and weights`)
        const variants = byFlag.get(f.key)!
        shape(rule.weights, path + ".weights", [...variants])
        let total = 0
        for (const key of variants) {
          integer(rule.weights[key], `${path}.weights.${key}`)
          total += rule.weights[key]
        }
        check(total === 10000, `${path} weights must total 10000`)
      }
      if (rule.bucketBy !== undefined) {
        check(!f.experiment, `${path}.bucketBy is unavailable in experiments`)
        contextPath(rule.bucketBy, path + ".bucketBy", true)
      }
      if (rule.steps !== undefined) {
        check(
          rule.rollout === undefined && rule.ramp === undefined,
          `${path} must specify only one of steps, ramp or rollout`,
        )
        array(rule.steps, path + ".steps", 64, 1)
        let previous = -Infinity
        for (const [index, step] of rule.steps.entries()) {
          const field = `${path}.steps[${index}]`
          shape(step, field, ["at", "rollout"])
          const at = timestamp(step.at, field + ".at")
          check(at > previous, `${path}.steps must be in strictly increasing time order`)
          integer(step.rollout, field + ".rollout")
          previous = at
        }
      }
      if (rule.rollout !== undefined) integer(rule.rollout, path + ".rollout")
      if (rule.ramp !== undefined) {
        check(rule.rollout === undefined, `${path} must specify only one of ramp or rollout`)
        shape(rule.ramp, path + ".ramp", ["start", "end", "from", "to"])
        integer(rule.ramp.from, path + ".ramp.from")
        integer(rule.ramp.to, path + ".ramp.to")
        check(
          timestamp(rule.ramp.start, path + ".ramp.start") < timestamp(rule.ramp.end, path + ".ramp.end"),
          `${path} ramp must end after it starts`,
        )
      }
    }
  }
  verifyGraph(graph)
  return input as Config
}
