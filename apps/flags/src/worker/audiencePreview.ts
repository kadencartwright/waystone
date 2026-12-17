import * as Effect from "effect/Effect"
import { evaluate } from "@waystone/core/engine"
import { compareReleases } from "@waystone/core/impact"
import { bindings, gatesFor, matches, metricsFor, type EventRule } from "@waystone/core/measurement"
import { plan } from "@waystone/core/stats"
import type { Config, Experiment, Json } from "@waystone/core/types"
import { dbCall, fault, json, mac, validated, type Env } from "./common.js"
import { auditStatement, type Actor } from "./governance.js"
import { latest, writeBatch } from "./releases.js"
import { needs } from "./profiles.js"
import { businessIds, DAY, dimensions, HOUR, measures, readSample, SAMPLE_TTL } from "./audienceProjection.js"

type Observation = { subject: string; event: string; details: string; at: number; id: string }
type Baseline = {
  subjects: number
  windowHours: number
  observationDays: number
  dailyEligible: number
  means: Record<string, number>
}
const unsupported = (r: EventRule) =>
  r.source === "browser" ||
  Object.keys(r.where ?? {}).some((k) => !dimensions.includes(k)) ||
  (r.idProperty && !businessIds.includes(r.idProperty)) ||
  (r.valueProperty && !measures.includes(r.valueProperty))

// Only values from the fixed rehearsal projection can be queried. Match
// digests of categorical properties, never collect or display their values.
function projectedRule(env: Env, name: string, rule: EventRule): EventRule {
  const where = Object.fromEntries(
    Object.entries(rule.where ?? {}).map(([key, value]) => [
      key,
      mac(env.UNIT_SECRET, ["audience-dimension-v1", name, key, JSON.stringify(value)]),
    ]),
  )
  return { ...rule, where }
}

const historical = Effect.fn("Audience.historical")(function* (
  env: Env,
  name: string,
  config: Config,
  experiment: Experiment,
  subjects: string[],
  now: number,
) {
  const rules = bindings(experiment, config.events ?? {})
  const window = experiment.windowHours * HOUR
  const until = now - window - (experiment.measurement?.latenessMinutes ?? 0) * 60_000
  const observationDays = (until - (now - SAMPLE_TTL)) / DAY
  if (
    !rules ||
    rules.activation ||
    !subjects.length ||
    observationDays <= 0 ||
    [rules.exposure, ...rules.outcomes].some(unsupported)
  )
    return null
  const exposure = projectedRule(env, name, rules.exposure)
  const outcomes = rules.outcomes.map((r) => projectedRule(env, name, r))
  const events = JSON.stringify([exposure.event, ...outcomes.map((r) => r.event)])
  const rows = yield* dbCall(() =>
    env.DB.prepare(
      `SELECT subject,event,details,occurred_at AS at,event_id AS id
    FROM audience_observations WHERE env=? AND expires_at>?
      AND subject IN (SELECT value FROM json_each(?)) AND event IN (SELECT value FROM json_each(?))
    ORDER BY rowid LIMIT 5001`,
    )
      .bind(name, now, JSON.stringify(subjects), events)
      .all<Observation>(),
  )
  // An incomplete sample would bias rates. The raw Iceberg reader is the
  // appropriate place for a larger historical query.
  if (rows.results.length > 5000) return null
  const starts = new Map<string, number>()
  for (const row of rows.results) {
    if (row.at <= until && matches(exposure, row.event, JSON.parse(row.details), "server"))
      starts.set(row.subject, Math.min(starts.get(row.subject) ?? Infinity, row.at))
  }
  if (!starts.size) return null
  const metrics = metricsFor(experiment)
  const units = metrics.map(() => new Map<string, Map<string, number>>())
  for (const row of rows.results) {
    const start = starts.get(row.subject)
    if (start === undefined || row.at < start || row.at >= start + window) continue
    const details = JSON.parse(row.details) as Record<string, Json>
    outcomes.forEach((rule, i) => {
      if (!matches(rule, row.event, details, "server")) return
      const value = rule.valueProperty ? details[rule.valueProperty] : 1
      const id = rule.idProperty ? details[rule.idProperty] : row.id
      if (typeof value !== "number" || typeof id !== "string") return
      const values = units[i].get(row.subject) ?? new Map<string, number>()
      if (!values.has(id)) values.set(id, value)
      units[i].set(row.subject, values)
    })
  }
  const means: Record<string, number> = Object.create(null)
  metrics.forEach((metric, i) => {
    let total = 0
    for (const values of units[i].values()) {
      if (metric.aggregation === "sum" || metric.aggregation === "average") {
        let sum = 0
        for (const value of values.values()) sum += value
        const value = metric.aggregation === "sum" ? sum : sum / values.size
        total += Math.max(metric.min ?? 0, Math.min(metric.max, value))
      } else total++
    }
    // All eligible subjects, including units with no observed outcome.
    means[metric.key] = total / starts.size
  })
  return {
    subjects: starts.size,
    windowHours: experiment.windowHours,
    observationDays,
    dailyEligible: starts.size / observationDays,
    means,
  } satisfies Baseline
})

export const preview = (
  env: Env,
  name: string,
  actor: Actor,
  body: Record<string, unknown>,
  config: Config,
  limit: number,
  audience?: string,
) =>
  Effect.gen(function* () {
    const before = yield* latest(env.DB, name)
    const now = Date.now()
    const keys = new Set([...before.config.flags, ...config.flags].map((f) => f.key))
    const max = Math.min(limit, Math.floor(100_000 / Math.max(1, keys.size)))
    const sample = yield* readSample(
      env,
      name,
      now,
      max,
      [...new Set([...needs(before.config).traits, ...needs(config).traits])],
      audience,
    )
    const result = sample.length
      ? yield* validated(() =>
          compareReleases(
            before.config,
            config,
            sample.map((s) => s.context),
            now,
          ),
        )
      : { total: 0, affected: 0, flags: [] }
    const response = {
      version: before.version,
      total: result.total,
      affected: result.affected,
      flags: result.flags.map(({ key, changed, entering, leaving }) => ({ key, changed, entering, leaving })),
    }
    // Auditing records the release version and sample count, never draft
    // contents, member IDs, attributes, or row-level comparisons.
    yield* writeBatch(env.DB, [
      auditStatement(
        env.DB,
        name,
        actor,
        "audience.preview",
        "v" + before.version + " · " + result.total + " samples",
      ),
    ])
    if (body.experiment === undefined && body.rates === undefined) return json(response)
    const flag = config.flags.find((f) => f.experiment?.id === body.experiment)
    if (!flag?.experiment) return yield* fault(400, "Choose an experiment from this draft")
    const study = flag.experiment
    const eligible = sample.filter(
      ({ context }) =>
        evaluate(config, context, { now, keys: [flag.key] })[flag.key]?.experiment === study.id,
    )
    const baselines = flag.group
      ? null
      : yield* historical(
          env,
          name,
          config,
          study,
          eligible.map((row) => row.subject),
          now,
        )
    if (body.rates === undefined) return json({ ...response, eligible: eligible.length, baselines })
    const target = yield* validated(() => {
      const rates = body.rates as Record<string, { control?: number; treatment: number }>
      const scenario = Object.fromEntries(
        gatesFor(study).map((metric) => {
          const value = rates?.[metric.key]
          const control = value?.control === undefined ? baselines?.means[metric.key] : value.control
          if (control === undefined || !value) throw Error("Supply assumptions for " + metric.key)
          return [metric.key, { control, treatment: value.treatment }]
        }),
      )
      return plan(study, flag.variants, scenario, body.power as number | undefined)
    })
    const daysAtSampleRate =
      target && baselines
        ? Math.ceil(
            target.total / baselines.dailyEligible +
              study.windowHours / 24 +
              (study.measurement?.latenessMinutes ?? 0) / 1440,
          )
        : null
    return json({ ...response, eligible: eligible.length, baselines, plan: target, daysAtSampleRate })
  })
