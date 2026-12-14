import { evaluate, validateContext } from "./engine.ts"
import type { Config, Decision } from "./types.ts"

// Compare the product experience, ignoring trace text, rule names and other metadata.
function experience(d: Decision | undefined) {
  if (!d) return ""
  return JSON.stringify([d.variant, d.experiment, d.unit, d.variableKeys?.toSorted(), d.value], (_, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}

export function compareReleases(before: Config, after: Config, inputs: unknown, now = Date.now()) {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 1000)
    throw new Error("Use a JSON array of 1–1,000 contexts.")
  const keys = new Set([...before.flags, ...after.flags].map((f) => f.key))
  if (keys.size * inputs.length > 100_000)
    throw new Error("Reduce this sample to at most 100,000 flag and context pairs.")
  const changes = Array.from(keys, (key) => ({
    key,
    changed: 0,
    entering: 0,
    leaving: 0,
    examples: [] as { row: number; from: string; to: string }[],
  }))
  let affected = 0
  for (const [index, input] of inputs.entries()) {
    const context = validateContext(input)
    const old = evaluate(before, context, { now })
    const next = evaluate(after, context, { now })
    let changed = false
    for (const item of changes) {
      const a = old[item.key]
      const b = next[item.key]
      if (experience(a) === experience(b)) continue
      changed = true
      item.changed++
      if (a?.experiment !== b?.experiment) {
        if (a?.experiment) item.leaving++
        if (b?.experiment) item.entering++
      }
      if (item.examples.length < 5)
        item.examples.push({ row: index + 1, from: a?.variant ?? "∅", to: b?.variant ?? "∅" })
    }
    if (changed) affected++
  }
  return { total: inputs.length, affected, flags: changes.filter((item) => item.changed) }
}
