import type { Config, Experiment, Flag, Metric } from "@waystone/core/types"

export const experimentDefaults = (control: string): Experiment => ({
  id: "",
  control,
  primary: emptyMetric(),
  minPerArm: 500,
  windowHours: 24,
})
export const emptyMetric = (): Metric => ({ key: "", direction: "increase", threshold: 0.01 })
export function newFlag(experiment: boolean): Flag {
  const base = { key: "", enabled: true, rules: [{ name: "Everyone", when: { all: [] } }] }
  return experiment
    ? {
        ...base,
        fallback: "control",
        variants: [
          { key: "control", weight: 5000, value: false },
          { key: "treatment", weight: 5000, value: true },
        ],
        experiment: experimentDefaults("control"),
      }
    : {
        ...base,
        fallback: "off",
        variants: [
          { key: "off", weight: 0, value: false },
          { key: "on", weight: 10000, value: true },
        ],
      }
}

function entries(config: Config) {
  const items = new Map<string, unknown>()
  for (const f of config.flags) items.set(`Flag / ${f.key}`, f)
  for (const [key, value] of Object.entries(config.segments)) items.set(`Segment / ${key}`, value)
  for (const [key, value] of Object.entries(config.events ?? {})) items.set(`Event / ${key}`, value)
  if (config.analytics) items.set("Evaluation analytics", config.analytics)
  return items
}

export function diff(before: Config, after: Config) {
  const old = entries(before)
  const current = entries(after)
  return Array.from(new Set([...old.keys(), ...current.keys()]))
    .filter((key) => JSON.stringify(old.get(key)) !== JSON.stringify(current.get(key)))
    .map((key) => ({
      key,
      before: old.get(key),
      after: current.get(key),
      status: !old.has(key) ? "Added" : !current.has(key) ? "Removed" : "Modified",
    }))
}
