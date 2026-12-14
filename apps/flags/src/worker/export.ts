import * as Effect from "effect/Effect"
import { dbCall, fault, json, readBody, type Env } from "./common.js"
import { confirmedProfiles } from "./audienceProjection.js"
import { requireAdmin, type Actor } from "./governance.js"

import { parseBridges, type Bridge } from "../../../../packages/protocol/bridges.ts"
type Lane = "batch" | "facts"
type Row = { id: number; payload: string; attempts: number }
const lanes: Lane[] = ["batch", "facts"]
const bridges = (env: Env) => parseBridges(env.BRIDGES ?? "{}", [env.ADMIN_TOKEN, env.UNIT_SECRET])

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

async function drain(db: D1Database, name: string, target: Bridge, lane: Lane, limit: number) {
  let delivered = 0
  for (let i = 0; i < limit; i++) {
    // One statement leases at most 100 rows. Avoid the R2 sink dependency on
    // the request path. The transport can retry even after losing a response.
    const rows = await db
      .prepare(
        `UPDATE exports SET due=unixepoch()+60,attempts=attempts+1 WHERE id IN (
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
      .all<Row>()
    const batch = rows.results.sort((a, b) => a.id - b.id)
    if (!batch.length) break
    const ids = JSON.stringify(batch.map((r) => r.id))
    let status = 0
    try {
      const res = await fetch(target.origin + "/internal/" + name + "/" + lane, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: "Bearer " + target.key, "Content-Type": "application/json" },
        body: JSON.stringify({ [lane]: batch.map((r) => JSON.parse(r.payload)) }),
      })
      status = res.status
      if (res.ok) {
        const receipt = (await res.json()) as { accepted: number; duplicates?: number }
        if (receipt.accepted + (receipt.duplicates ?? 0) !== batch.length) status = 502
        else if (
          ("conflicts" in receipt && receipt.conflicts !== 0) ||
          ("warnings" in receipt && (!Array.isArray(receipt.warnings) || receipt.warnings.length))
        )
          status = 409
      } else await res.body?.cancel()
    } catch {
      status = 0
    }
    if (status >= 200 && status < 300) {
      const remove = db.prepare("DELETE FROM exports WHERE id IN (SELECT value FROM json_each(?))").bind(ids)
      if (lane === "batch" && batch.some((r) => JSON.parse(r.payload).event === "$identify"))
        await db.batch([confirmedProfiles(db, ids), confirmedLinks(db, ids), remove])
      else await remove.run()
      delivered += batch.length
      continue
    }
    // A malformed payload or disputed identity must not strand its healthy
    // neighbors. Retry the rejected batch as individual rows on the next lease.
    if (batch.length > 1 && [400, 409, 413, 422].includes(status)) {
      await db
        .prepare("UPDATE exports SET status=?,due=unixepoch() WHERE id IN (SELECT value FROM json_each(?))")
        .bind(status, ids)
        .run()
      continue
    }
    await db
      .prepare(
        `UPDATE exports SET status=?,due=CASE
        WHEN attempts>=12 OR ? IN (400,409,413,422) THEN 0
        ELSE unixepoch()+MIN(1800,(1<<attempts)*5) END
      WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(status, status, ids)
      .run()
    if (![400, 409, 413, 422].includes(status)) break
  }
  return delivered
}

export async function scheduledExports(env: Env) {
  const db = env.DB
  await db
    .prepare(
      `DELETE FROM capture_receipts WHERE (env,source,uuid) IN
      (SELECT env,source,uuid FROM capture_receipts WHERE received<unixepoch()-259200 LIMIT 5000)`,
    )
    .run()
  for (const [name, target] of bridges(env))
    await Promise.all(lanes.map((lane) => drain(db, name, target, lane, 32)))
}

export const exportsRoute = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    const target = yield* Effect.try({
      try: () => bridges(env).get(name),
      catch: () => fault(503, "Invalid bridge configuration"),
    })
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
      const counts = yield* dbCall(() => Promise.all(lanes.map((l) => drain(env.DB, name, target, l, 8))))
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
    return json({ connected: !!target, delivered, lanes: rows.results })
  })
