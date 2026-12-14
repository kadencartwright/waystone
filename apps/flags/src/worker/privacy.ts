import * as Effect from "effect/Effect"
import { parseBridges, type Bridge } from "../../../../packages/protocol/bridges.ts"
import { dbCall, fault, json, readBody, unitHash, type Env } from "./common.js"
import { subjectId } from "./facts.js"
import { audienceSubject } from "./audienceProjection.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { listSources } from "./sources.js"
import type { Erase } from "./warehousePrivacy.js"

const validId = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 400 &&
  v.trim() === v &&
  !/[\u0000-\u001f\u007f]|[\ud800-\udfff]/u.test(v)

// Server-side consent is independent of browser token lifetimes. The primary
// check runs inside each D1 write, including requests already in flight.
export const consent = (env: Env, name: string, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    const { id, allowEvents } = body
    if (!validId(id) || typeof allowEvents !== "boolean")
      return yield* fault(400, "Expected a distinct ID and boolean allowEvents")
    const subject = subjectId(env, name, id)
    const bridge = yield* Effect.try({
      try: () => parseBridges(env.BRIDGES ?? "{}", [env.ADMIN_TOKEN, env.UNIT_SECRET]).get(name),
      catch: () => fault(503, "Invalid bridge configuration"),
    })
    if (bridge && !bridge.erasureKey)
      return yield* fault(503, "Configure the independent erasure key on both Workers")
    const db = env.DB
    const change = allowEvents
      ? db
          .prepare("DELETE FROM measurement_blocks WHERE env=? AND subject=? AND erased=0")
          .bind(name, subject)
      : db
          .prepare(
            "INSERT OR IGNORE INTO measurement_blocks(env,subject,audience_subject,erased) VALUES(?,?,?,0)",
          )
          .bind(name, subject, audienceSubject(env, name, id))
    const [, blocked, clock] = yield* dbCall(() =>
      db.batch<{ revision: number }>([
        change,
        db.prepare("SELECT 1 FROM measurement_blocks WHERE env=? AND subject=?").bind(name, subject),
        db
          .prepare(
            "INSERT INTO consent_clock VALUES(?,1) ON CONFLICT(env) DO UPDATE SET revision=revision+1 RETURNING revision",
          )
          .bind(name),
      ]),
    )
    if (allowEvents && blocked.results.length) return yield* fault(409, "This identity has been erased")
    if (bridge) yield* journal(bridge, name, id, { allowEvents, revision: clock.results[0].revision })
    return json({ allowEvents })
  })

function journal(
  bridge: Bridge,
  name: string,
  id: string,
  op: "prepare" | "purge" | { allowEvents: boolean; revision: number },
) {
  return Effect.tryPromise({
    try: async () => {
      const path = typeof op === "object" ? "/consent" : "/erasure"
      const res = await fetch(bridge.origin + "/internal/" + name + path, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: "Bearer " + bridge.erasureKey, "Content-Type": "application/json" },
        body: JSON.stringify(typeof op === "object" ? { id, ...op } : { id, op }),
      })
      if (!res.ok) throw res.status
      const { ids } = await res.json<{ ids: string[] }>()
      if (!Array.isArray(ids) || ids[0] !== id || ids.length > 513 || !ids.every(validId)) throw Error()
      return ids
    },
    catch: (e) =>
      typeof op === "object"
        ? e === 409
          ? fault(409, "Consent change superseded")
          : fault(503, "Collector consent pending. Retry the current consent decision.")
        : e === 409
          ? fault(409, "Use the canonical account ID")
          : fault(503, "Journal erasure pending. Retry with the same ID."),
  })
}

// Only person-level experiments use distinct IDs as units. A group assignment
// belongs to all of its members and must never be deleted by a name collision.
async function purge(env: Env, name: string, ids: string[], scope: Erase["scope"]) {
  const db = env.DB
  const { results: experiments } = await db
    .prepare("SELECT id FROM experiments WHERE env=? AND json_extract(flag,'$.group') IS NULL")
    .bind(name)
    .all<{ id: string }>()
  for (let start = 0; start < ids.length; start += 24) {
    const members = ids.slice(start, start + 24)
    const subjects = members.map((id) => subjectId(env, name, id))
    const audiences = members.map((id) => audienceSubject(env, name, id))
    const units = members.flatMap((id) => experiments.map((e) => unitHash(env, name, e.id, id)))
    const subjectList = JSON.stringify(subjects)
    const rows = JSON.stringify(subjects.map((subject, i) => [subject, audiences[i]]))
    const selector = "WHERE env=? AND subject IN (SELECT value FROM json_each(?))"
    const rawIds = JSON.stringify(members)
    const queueFilter = `WHERE env=?1 AND (json_extract(payload,'$.subject') IN (SELECT value FROM json_each(?2))
      OR (json_extract(payload,'$.event') IN ('$identify','$create_alias') AND
           CAST(coalesce(json_extract(payload,'$.properties.$anon_distinct_id'),json_extract(payload,'$.properties.anon_distinct_id'),
                  json_extract(payload,'$.properties.$alias'), json_extract(payload,'$.properties.alias')) AS TEXT) IN (SELECT value FROM json_each(?3))))`
    await db.batch([
      db
        .prepare(
          `INSERT INTO measurement_blocks(env,subject,audience_subject,erased)
        SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),1 FROM json_each(?) WHERE true
        ON CONFLICT(env,subject) DO UPDATE SET erased=1`,
        )
        .bind(name, rows),
      ...[
        "audience_members",
        "audience_hits",
        "audience_samples",
        "audience_observations",
        "audience_traits",
      ].map((t) => db.prepare("DELETE FROM " + t + " " + selector).bind(name, JSON.stringify(audiences))),
      ...["capture_receipts", "evaluations"].map((t) =>
        db.prepare("DELETE FROM " + t + " " + selector).bind(name, subjectList),
      ),
      ...["exports", "studio_queue"].map((t) =>
        db.prepare("DELETE FROM " + t + " " + queueFilter).bind(name, subjectList, rawIds),
      ),
    ])
    for (let i = 0; i < units.length; i += 500) {
      await db
        .prepare("DELETE FROM enrollments WHERE env=? AND unit IN (SELECT value FROM json_each(?))")
        .bind(name, JSON.stringify(units.slice(i, i + 500)))
        .run()
    }
    if (env.STUDIO) {
      const warehouse = env.STUDIO.get(env.STUDIO.idFromName(name))
      const res = await warehouse.fetch("https://warehouse.internal/", {
        method: "POST",
        headers: { "x-waystone-project": name },
        body: JSON.stringify({
          op: "erase",
          scope,
          ids: members,
          subjects,
          units,
          sources: listSources(env.WAYSTONE_SOURCES, name),
        }),
      })
      if (!res.ok) throw Error()
    }
  }
}

export const privacy = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    if (request.method !== "POST") return yield* fault(405, "Use POST")
    const { id, op, confirmed, scope } = yield* readBody(request)
    if (!validId(id)) return yield* fault(400, "Expected a canonical account ID")
    const subject = subjectId(env, name, id)
    const db = env.DB
    const status = () =>
      dbCall(() =>
        db
          .prepare("SELECT scope, requested, operational, reconciled FROM erasures WHERE env=? AND subject=?")
          .bind(name, subject)
          .first<{
            scope: Erase["scope"]
            requested: number
            operational: number | null
            reconciled: number | null
          }>(),
      )
    const before = yield* status()
    if (op === "status") return json({ erasure: before })
    if ((op !== "erase" && op !== "reconcile") || confirmed !== true)
      return yield* fault(400, "Choose erase or reconcile and confirm explicitly")
    if (scope !== undefined && scope !== (before?.scope ?? "operational"))
      return yield* fault(
        409,
        "New requests support operational cleanup only. Existing requests retain their scope.",
      )
    const audit = auditStatement(db, name, actor, "privacy." + op, "Subject " + subject.slice(0, 12))
    if (op === "reconcile") {
      if (before?.scope !== "historical")
        return yield* fault(409, "Only legacy historical requests require reconciliation")
      if (!before.operational) return yield* fault(409, "Complete operational erasure first")
      if (!before.reconciled)
        yield* dbCall(() =>
          db.batch([
            db
              .prepare("UPDATE erasures SET reconciled=unixepoch() WHERE env=? AND subject=?")
              .bind(name, subject),
            audit,
          ]),
        )
      return json({ erasure: yield* status() })
    }
    if (!before?.operational) {
      const bridge = yield* Effect.try({
        try: () => parseBridges(env.BRIDGES ?? "{}", [env.ADMIN_TOKEN, env.UNIT_SECRET]).get(name),
        catch: () => fault(503, "Invalid bridge configuration"),
      })
      if (bridge && !bridge.erasureKey)
        return yield* fault(503, "Configure the independent erasure key on both Workers")
      yield* dbCall(() =>
        db.batch([
          db
            .prepare("INSERT OR IGNORE INTO erasures(env,subject,scope) VALUES(?,?,'operational')")
            .bind(name, subject),
          audit,
        ]),
      )
      const ids = bridge
        ? yield* journal(bridge, name, id, "prepare").pipe(
            // A rejected device ID has no job to reconcile. Keep the audit
            // entry and fail closed on uncertain delivery or a failed purge.
            Effect.tapError((error) =>
              error.status === 409
                ? dbCall(() =>
                    db
                      .prepare("DELETE FROM erasures WHERE env=? AND subject=? AND operational IS NULL")
                      .bind(name, subject)
                      .run(),
                  )
                : Effect.void,
            ),
          )
        : [id]
      yield* dbCall(() => purge(env, name, ids, before?.scope ?? "operational"))
      if (bridge) yield* journal(bridge, name, id, "purge")
      yield* dbCall(() =>
        db
          .prepare("UPDATE erasures SET operational=unixepoch() WHERE env=? AND subject=?")
          .bind(name, subject)
          .run(),
      )
    }
    const erasure = yield* status()
    if (!erasure?.operational)
      return yield* fault(503, "Operational erasure pending. Retry with the same ID.")
    return json({ erasure }, erasure.scope === "historical" && !erasure.reconciled ? 202 : 200)
  })
