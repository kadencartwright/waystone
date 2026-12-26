import { Study } from "@waystone/alchemy-product/Experiments"
import * as Effect from "effect/Effect"
import type { Experiment, Flag } from "@waystone/alchemy-product/Flags"
import { evaluate, validateContext } from "@waystone/alchemy-product/Flags"
import { metricsFor } from "@waystone/alchemy-product/Experiments"
import { analyze, type StatRow } from "@waystone/alchemy-product/Experiments"
import { admission, observation, subjectId } from "./facts.js"
import { enrich } from "./audiences.js"
import { dbCall, fault, validated, type Env } from "./common.js"
import { exportBuffer } from "./ingestion.js"
import { latest } from "./releases.js"

const design = (db: D1Database, name: string, id: string) =>
  Effect.gen(function* () {
    const row = yield* dbCall(() =>
      db
        .prepare("SELECT flag FROM experiments WHERE env = ? AND id = ?")
        .bind(name, id)
        .first<{ flag: string }>(),
    )
    if (!row) return yield* fault(404, "Unknown experiment")
    return JSON.parse(row.flag) as Flag & { experiment: Experiment }
  })

export const expose = (env: Env, name: string, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    if (
      typeof body.key !== "string" ||
      typeof body.experiment !== "string" ||
      typeof body.variant !== "string"
    )
      return yield* fault(400, "Expected key, experiment, variant and context")
    const input = yield* validated(() => validateContext(body.context))
    const { config, version } = yield* latest(env.DB, name)
    const context = yield* enrich(env, name, input, config)
    const decision = evaluate(config, context, { keys: [body.key] })[body.key]
    if (
      !decision?.experiment ||
      !decision.unit ||
      decision.experiment !== body.experiment ||
      decision.variant !== body.variant
    )
      return yield* fault(409, "The exposure does not match the current assignment")
    const study = config.flags.find((f) => f.key === body.key)!
    if (!study.experiment || study.experiment.measurement)
      return yield* fault(409, "Use capture for this experiment")
    const buffer = yield* exportBuffer(env, name)
    const result = yield* dbCall(() =>
      admission(
        env,
        name,
        { ...study, experiment: study.experiment! },
        decision.unit!,
        decision.variant,
        version,
        {
          subject: subjectId(env, name, context.id),
          uuid: "",
          at: Date.now(),
          source: "manual",
          buffer,
        },
      ).all(),
    )
    if (!result.results.length && (yield* latest(env.DB, name)).version !== version)
      return yield* fault(409, "The release changed during exposure. Check the assignment again.")
    return { recorded: result.results.length === 1 }
  })

export const convert = (env: Env, name: string, body: Record<string, unknown>, actorId?: string) =>
  Effect.gen(function* () {
    if (
      typeof body.experiment !== "string" ||
      typeof body.metric !== "string" ||
      typeof body.unit !== "string" ||
      !body.unit.trim() ||
      body.unit.length > 256
    )
      return yield* fault(400, "Expected experiment, metric and unit")
    const study = yield* design(env.DB, name, body.experiment)
    const { experiment } = study
    if (experiment.measurement) return yield* fault(409, "Use capture for this experiment")
    const metrics = metricsFor(experiment)
    const index = metrics.findIndex((m) => m.key === body.metric)
    if (index < 0) return yield* fault(400, "Unknown metric")
    const raw = body.unit
    const metric = metrics[index]
    if (metric.aggregation === "sum" || metric.aggregation === "average") {
      const { eventId, value } = body
      if (
        typeof eventId !== "string" ||
        !eventId.trim() ||
        eventId.length > 256 ||
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        Math.abs(value) > 1e12
      )
        return yield* fault(
          400,
          "Numeric events need a nonblank eventId up to 256 characters and a value within ±1e12",
        )
    } else if (body.value !== undefined || body.eventId !== undefined) {
      return yield* fault(400, "Binary events do not accept a value or eventId")
    }
    const buffer = yield* exportBuffer(env, name)
    const result = yield* dbCall(() =>
      observation(
        env,
        name,
        study,
        raw,
        index,
        {
          subject: actorId ? subjectId(env, name, actorId) : study.group ? "" : subjectId(env, name, raw),
          uuid: "",
          at: Date.now(),
          source: "manual",
          buffer,
        },
        body.value as number | undefined,
        body.eventId as string | undefined,
      ).all(),
    )
    return { recorded: result.results.length === 1 }
  })

export const results = (db: D1Database, name: string, id: string) =>
  Effect.gen(function* () {
    const { experiment, variants } = yield* design(db, name, id)
    const metrics = metricsFor(experiment)
    // Aggregate every metric in one D1 snapshot. Only server-generated column
    // indices and aggregate names are interpolated. All values use bindings.
    const activation = !!experiment.measurement?.activation
    const { outcome, grace } = Study.fromExperiment(experiment)
    const elapsed = outcome + grace
    const params = [elapsed, name, id]
    // Bucket 0 is pending and 1 is mature. For a two-step design add buckets
    // 2 (still eligible to activate) and 3 (expired without activation).
    const maturity = activation
      ? "(CASE WHEN activated_ms IS NULL THEN 2 ELSE 0 END) + (COALESCE(activated_ms,first_ms) + ? <= unixepoch('subsec')*1000)"
      : experiment.measurement
        ? "first_ms + ? <= unixepoch('subsec')*1000"
        : "enrolled*1000 + ? <= unixepoch()*1000"
    const unitColumns: string[] = []
    const totals = metrics
      .map((metric, i) => {
        if (metric.aggregation !== "sum" && metric.aggregation !== "average")
          return `SUM((outcomes >> ${i}) & 1) AS m${i}`
        const fn = metric.aggregation === "sum" ? "TOTAL" : "AVG"
        const filter = `FILTER (WHERE x.slot = ${i})`
        unitColumns.push(
          `COALESCE(${fn}(x.value) ${filter}, 0) AS v${i}`,
          `COUNT(x.value) ${filter} AS c${i}`,
        )
        const min = metric.min ?? 0
        params.push(min, metric.max, min, metric.max)
        return `TOTAL(MIN(MAX(v${i}, ?), ?)) AS m${i}, SUM(c${i}) AS events${i},
              SUM(v${i} < ? OR v${i} > ?) AS clipped${i}`
      })
      .join(", ")
    // Keep the compact binary-only query. In a mixed experiment, left-join all
    // events then reduce to one record per unit before counting binary outcomes.
    const sql = unitColumns.length
      ? `
      WITH per_unit AS (
        SELECT e.variant, ${maturity} AS mature, e.outcomes, ${unitColumns.join(", ")}
        FROM enrollments AS e
        LEFT JOIN numeric_events AS x USING (env, experiment, unit)
        WHERE e.env = ? AND e.experiment = ?
        GROUP BY e.unit
      )
      SELECT variant, mature, COUNT(*) AS n, ${totals} FROM per_unit GROUP BY variant, mature`
      : `SELECT variant, ${maturity} AS mature, COUNT(*) AS n, ${totals}
         FROM enrollments WHERE env = ? AND experiment = ? GROUP BY variant, mature`
    const start = activation
      ? "COALESCE(activated_ms,first_ms)"
      : experiment.measurement
        ? "first_ms"
        : "enrolled*1000"
    // Capture the revision and next reporting boundary in the same D1 snapshot.
    const [stamp, groups] = yield* dbCall(() =>
      db.batch([
        db
          .prepare(
            `SELECT evidence_revision AS revision,allocation_warning AS warning,
        (SELECT MIN(${start}+?1) FROM enrollments WHERE env=?2 AND experiment=?3
         AND ${start}+?1>unixepoch('subsec')*1000) AS cutoff FROM experiments WHERE env=?2 AND id=?3`,
          )
          .bind(elapsed, name, id),
        db.prepare(sql).bind(...params),
      ]),
    )
    const { revision, cutoff, warning } = stamp.results[0] as {
      revision: number
      cutoff: number | null
      warning: number
    }
    let pending = 0
    const activations = variants.map(({ key }) => ({
      variant: key,
      exposed: 0,
      activated: 0,
      expired: 0,
      waiting: 0,
    }))
    const rows: StatRow[] = []
    for (const row of groups.results as {
      variant: string
      mature: number
      n: number
      [k: `m${number}` | `events${number}` | `clipped${number}`]: number
    }[]) {
      if (activation) {
        const arm = activations.find((a) => a.variant === row.variant)!
        arm.exposed += row.n
        if (row.mature < 2) arm.activated += row.n
        if (row.mature === 2) arm.waiting += row.n
        if (row.mature === 3) arm.expired += row.n
      }
      if (row.mature === 3) continue
      if (row.mature !== 1) pending += row.n
      else
        metrics.forEach((m, i) =>
          rows.push({
            variant: row.variant,
            metric: m.key,
            n: row.n,
            ...(m.aggregation === "sum" || m.aggregation === "average"
              ? { sum: row[`m${i}`], events: row[`events${i}`], clipped: row[`clipped${i}`] }
              : { conversions: row[`m${i}`] }),
          }),
        )
    }
    const analysis = analyze(experiment, variants, rows, !!warning)
    if (analysis.srm.mismatch && !warning)
      yield* dbCall(() =>
        db.prepare("UPDATE experiments SET allocation_warning=1 WHERE env=? AND id=?").bind(name, id).run(),
      )
    return {
      experiment,
      pending,
      fence: { id, revision, cutoff },
      report: { ...analysis, ...(activation && { activations }) },
    }
  })
