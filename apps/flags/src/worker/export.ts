import * as Effect from "effect/Effect"
import { dbCall, fault, json, readBody, type Env } from "./common.js"
import { confirmedProfiles } from "./audienceProjection.js"
import { requireAdmin, type Actor } from "./governance.js"

import { bridges, Ingestion } from "./ingestion.js"
import type { Bridge } from "../../../../packages/protocol/bridges.ts"
type Lane = "batch" | "facts"
type Row = { id: number; payload: string; attempts: number }
const lanes: Lane[] = ["batch", "facts"]

// Acknowledged sign-ins advance analytical identity independently of flag
// bucketing. The extra queue item is private to this worker and never captured
// from SDK fields. A concurrent erasure removes the source row before this runs.
const confirmedLinks = (db: D1Database, ids: string) =>
  db
    .prepare(
      `
  INSERT INTO studio_queue(env,payload)
  SELECT env,json_object('confirmedLink',CAST(member AS TEXT),'distinct_id',person,'subject',subject)
  FROM (
    SELECT env,json_extract(payload,'$.distinct_id') person,json_extract(payload,'$.subject') subject,
      coalesce(json_extract(payload,'$.properties.$anon_distinct_id'),json_extract(payload,'$.properties.anon_distinct_id')) member
    FROM exports WHERE id IN (SELECT value FROM json_each(?))
      AND json_extract(payload,'$.event')='$identify' AND json_extract(payload,'$.source')='server'
  ) WHERE member IS NOT NULL AND CAST(member AS TEXT)<>person`,
    )
    .bind(ids)

const deliver = Effect.fn("Exports.deliver")(function* (
  name: string,
  target: Bridge,
  lane: Lane,
  batch: Row[],
) {
  const ingestion = yield* Ingestion
  const rows = yield* Effect.try({
    try: () => batch.map((row) => JSON.parse(row.payload) as unknown),
    catch: () => fault(0, "Invalid export payload"),
  })
  const { status, body } = yield* ingestion.post(
    target,
    name,
    lane === "batch" ? { batch: rows } : { facts: rows },
  )
  const { accepted, duplicates = 0 } = body
  if (
    typeof accepted !== "number" ||
    typeof duplicates !== "number" ||
    accepted + duplicates !== batch.length
  )
    return 502
  if (
    ("conflicts" in body && body.conflicts !== 0) ||
    ("warnings" in body && (!Array.isArray(body.warnings) || body.warnings.length))
  )
    return 409
  return status
})

const drain = Effect.fn("Exports.drain")(function* (
  db: D1Database,
  name: string,
  target: Bridge,
  lane: Lane,
  limit: number,
) {
  let delivered = 0
  for (let i = 0; i < limit; i++) {
    // One statement leases at most 100 rows. Avoid the R2 sink dependency on
    // the request path. The transport can retry even after losing a response.
    const rows = yield* dbCall(() =>
      db
        .prepare(
          `UPDATE exports SET due=unixepoch()+60,attempts=attempts+1,buffer_offset=NULL WHERE id IN (
      SELECT id FROM (
        SELECT id, SUM(length(CAST(payload AS BLOB))+1) OVER (ORDER BY due,id) AS bytes,
          ROW_NUMBER() OVER (ORDER BY due,id) AS position,
          SUM(CASE WHEN status IN (400,409,413,422) THEN 1 ELSE 0 END) OVER (ORDER BY due,id) AS isolate
          FROM (SELECT id,due,payload,status FROM exports WHERE env=? AND lane=? AND due<=unixepoch() AND due>0
           ORDER BY due,id LIMIT 100)
      ) WHERE bytes<786432 AND (position=1 OR isolate=0)
    ) RETURNING id,payload,attempts`,
        )
        .bind(name, lane)
        .all<Row>(),
    )
    const batch = rows.results.sort((a, b) => a.id - b.id)
    if (!batch.length) break
    const ids = JSON.stringify(batch.map((r) => r.id))
    const status = yield* deliver(name, target, lane, batch).pipe(
      Effect.catch((error) => Effect.succeed(error.status)),
    )
    if (status >= 200 && status < 300) {
      const remove = db.prepare("DELETE FROM exports WHERE id IN (SELECT value FROM json_each(?))").bind(ids)
      if (lane === "batch" && batch.some((r) => JSON.parse(r.payload).event === "$identify"))
        yield* dbCall(() => db.batch([confirmedProfiles(db, ids), confirmedLinks(db, ids), remove]))
      else yield* dbCall(() => remove.run())
      delivered += batch.length
      continue
    }
    // A malformed payload or disputed identity must not strand its healthy
    // neighbors. Retry the rejected batch as individual rows on the next lease.
    if (batch.length > 1 && [400, 409, 413, 422].includes(status)) {
      yield* dbCall(() =>
        db
          .prepare("UPDATE exports SET status=?,due=unixepoch() WHERE id IN (SELECT value FROM json_each(?))")
          .bind(status, ids)
          .run(),
      )
      continue
    }
    yield* dbCall(() =>
      db
        .prepare(
          `UPDATE exports SET status=?,due=CASE
        WHEN attempts>=12 OR ? IN (400,409,413,422) THEN 0
        ELSE unixepoch()+MIN(1800,(1<<attempts)*5) END
      WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .bind(status, status, ids)
        .run(),
    )
    if (![400, 409, 413, 422].includes(status)) break
  }
  return delivered
})

const drainLanes = (db: D1Database, name: string, target: Bridge, limit: number) =>
  Effect.validate(lanes, (lane) => drain(db, name, target, lane, limit), { concurrency: "unbounded" }).pipe(
    Effect.mapError(([error]) => error),
  )

const bufferSeconds = 72 * 3600
const expireBuffer = Effect.fn("Exports.expireBuffer")(function* (
  db: D1Database,
  targets: Map<string, Bridge>,
) {
  // Both statements see the same candidates inside the atomic D1 batch.
  const candidates = `SELECT id,env FROM exports WHERE buffer_offset IS NOT NULL AND created<?
    AND env NOT IN (SELECT value FROM json_each(?)) ORDER BY created,id LIMIT 5000`
  const parameters = [Math.floor(Date.now() / 1000) - bufferSeconds, JSON.stringify([...targets.keys()])]
  yield* dbCall(() =>
    db.batch([
      db
        .prepare(
          `INSERT INTO export_windows(env,evicted)
      SELECT env,count(*) FROM (${candidates}) GROUP BY env
      ON CONFLICT(env) DO UPDATE SET evicted=evicted+excluded.evicted`,
        )
        .bind(...parameters),
      db.prepare(`DELETE FROM exports WHERE id IN (SELECT id FROM (${candidates}))`).bind(...parameters),
    ]),
  )
})

export const scheduledExports = Effect.fn("Exports.scheduled")(function* (env: Env) {
  const db = env.DB
  yield* dbCall(() =>
    db
      .prepare(
        `DELETE FROM capture_receipts WHERE (env,source,uuid) IN
      (SELECT env,source,uuid FROM capture_receipts WHERE received<unixepoch()-259200 LIMIT 5000)`,
      )
      .run(),
  )
  const targets = yield* bridges(env)
  yield* expireBuffer(db, targets)
  for (const [name, target] of targets) yield* drainLanes(db, name, target, 32)
})

export const exportsRoute = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    const target = (yield* bridges(env)).get(name)
    let delivered = 0
    if (request.method === "POST") {
      const body = yield* readBody(request)
      if (!target) return yield* fault(409, "Connect this environment to an ingestion project first")
      if (body.op === "retry")
        yield* dbCall(() =>
          env.DB.prepare("UPDATE exports SET due=unixepoch(),attempts=0 WHERE env=? AND status IS NOT NULL")
            .bind(name)
            .run(),
        )
      else if (body.op !== "flush") return yield* fault(400, "Choose flush or retry")
      const counts = yield* drainLanes(env.DB, name, target, 8)
      delivered = counts[0] + counts[1]
    } else if (request.method !== "GET") return yield* fault(405, "Expected GET or POST")
    const rows = yield* dbCall(() =>
      env.DB.prepare(
        `SELECT lane,COUNT(*) AS pending,
      SUM(due=0) AS stopped, MIN(created) AS oldest, MAX(status) AS lastError
      FROM exports WHERE env=? GROUP BY lane`,
      )
        .bind(name)
        .all(),
    )
    const evicted = yield* dbCall(() =>
      env.DB.prepare("SELECT evicted FROM export_windows WHERE env=?").bind(name).first<number>("evicted"),
    )
    return json({
      connected: !!target,
      delivered,
      lanes: rows.results,
      standaloneBuffer: {
        maxBytes: 64 * 1024 * 1024,
        retentionSeconds: bufferSeconds,
        evicted: evicted ?? 0,
      },
    })
  })
