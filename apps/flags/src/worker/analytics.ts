import * as Effect from "effect/Effect"
import { dbCall, fault, json, readBody, type Env } from "./common.js"
import { subjectId as subject } from "./facts.js"
import type { Config, Context, Decision } from "@waystone/core/types"
export const record = (
  env: Env,
  name: string,
  release: { config: Config; version: number },
  context: Context,
  decisions: Record<string, Decision>,
  source: "browser" | "server",
) =>
  Effect.gen(function* () {
    const settings = release.config.analytics
    if (!settings?.sampleRate || !Object.keys(decisions).length) return
    const id = subject(env, name, context.id)
    // Sampling by identity keeps subject lookup and distinct reach meaningful.
    if (parseInt(id.slice(0, 8), 16) / 2 ** 32 >= settings.sampleRate / 10000) return
    const summary = Object.entries(decisions).map(([key, d]) => ({
      key,
      variant: d.variant,
      reason: d.reason,
      rule: d.rule,
      experiment: d.experiment,
    }))
    yield* dbCall(() =>
      env.DB.prepare(
        `INSERT INTO evaluations(env,version,source,subject,decisions,recorded,expires)
   VALUES(?,?,?,?,?,unixepoch(),unixepoch()+?)`,
      )
        .bind(name, release.version, source, id, JSON.stringify(summary), settings.retentionDays * 86400)
        .run(),
    ).pipe(
      // Optional telemetry must never turn a successful evaluation into an outage.
      Effect.catchTag("Fault", () => Effect.sync(() => console.warn("Evaluation history write failed"))),
    )
  })

export const analytics = (request: Request, env: Env, name: string, admin: boolean) =>
  Effect.gen(function* () {
    const body = request.method === "POST" ? yield* readBody(request) : {}
    const { days = 7, subjectId, key } = body
    if (!admin && subjectId !== undefined)
      return yield* fault(403, "Only administrators may look up a subject")
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 90)
      return yield* fault(400, "Expected days from 1 to 90")
    if (
      subjectId !== undefined &&
      (typeof subjectId !== "string" || !subjectId.trim() || subjectId.length > 256)
    )
      return yield* fault(400, "Invalid subject ID")
    if (key !== undefined && (typeof key !== "string" || !key || key.length > 96))
      return yield* fault(400, "Invalid flag key")
    const where = ` FROM evaluations e, json_each(e.decisions) d
   WHERE e.env=? AND e.recorded>=unixepoch('now','start of day')+86400-? AND e.expires>unixepoch()
   ${subjectId !== undefined ? " AND e.subject=?" : ""}
   ${key !== undefined ? " AND json_extract(d.value,'$.key')=?" : ""}`
    const args = [
      name,
      days * 86400,
      ...(subjectId !== undefined ? [subject(env, name, subjectId)] : []),
      ...(key !== undefined ? [key] : []),
    ]
    const db = env.DB
    const [totals, breakdown, timeline, recent] = yield* dbCall(() =>
      db.batch([
        db
          .prepare(
            "SELECT COUNT(*) decisions, COUNT(DISTINCT e.subject) subjects, COUNT(DISTINCT e.id) calls" +
              where,
          )
          .bind(...args),
        db
          .prepare(
            `SELECT json_extract(d.value,'$.key') AS flag, json_extract(d.value,'$.variant') AS variant,
      COUNT(*) decisions, COUNT(DISTINCT e.subject) subjects, SUM(json_extract(d.value,'$.rule') IS NOT NULL) served` +
              where +
              " GROUP BY 1,2 ORDER BY 3 DESC,1,2 LIMIT 200",
          )
          .bind(...args),
        db
          .prepare(
            "SELECT date(e.recorded,'unixepoch') AS day, COUNT(*) decisions, COUNT(DISTINCT e.subject) subjects" +
              where +
              " GROUP BY 1 ORDER BY 1",
          )
          .bind(...args),
        db
          .prepare(
            `SELECT e.id, e.version, e.recorded, e.source, substr(e.subject,1,12) subject,
      json_extract(d.value,'$.key') AS flag,json_extract(d.value,'$.variant') AS variant,
      json_extract(d.value,'$.rule') AS rule,json_extract(d.value,'$.reason') AS reason,
      json_extract(d.value,'$.experiment') AS experiment` +
              where +
              (admin ? " ORDER BY e.recorded DESC, e.id DESC LIMIT 100" : " LIMIT 0"),
          )
          .bind(...args),
      ]),
    )
    return json({
      totals: totals.results[0],
      breakdown: breakdown.results,
      timeline: timeline.results,
      recent: recent.results,
    })
  })

// Bound the interactive query independently of the application’s traffic.
// The warehouse remains the reader for full historical trends and identity joins.
export const activity = (env: Env, name: string) =>
  Effect.gen(function* () {
    const data = yield* dbCall(() =>
      env.DB.prepare(
        `WITH latest AS (
    SELECT event,source,subject,version,accepted,warnings FROM capture_receipts
    WHERE env=? AND received>=unixepoch()-259200 ORDER BY received DESC LIMIT 5000
  )
  SELECT event,source,COUNT(*) AS events,COUNT(DISTINCT subject) AS subjects,
    SUM(json_array_length(accepted)) AS attributions,SUM(warnings<>'[]') AS warned,
    MIN(version) AS oldestVersion,MAX(version) AS newestVersion,
    SUM(COUNT(*)) OVER () AS sampled
  FROM latest GROUP BY event,source ORDER BY events DESC,event,source LIMIT 50`,
      )
        .bind(name)
        .all<{ sampled: number }>(),
    )
    return json({
      sampled: data.results[0]?.sampled ?? 0,
      rows: data.results.map(({ sampled, ...rest }) => rest),
    })
  })
