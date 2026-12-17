import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { denialFields, eventFields, identityFields } from "@waystone/protocol/contract"
import { table } from "@waystone/protocol/testing/lake"
import { sqlPlan } from "@waystone/core/studioSql"
import { ingestionRelations } from "../src/worker/icebergRelations.ts"
import { compileIceberg, type Bound } from "../src/worker/icebergSql.ts"

const catalog = new Set(["events", "identities"])
const DAY = 86_400_000
const now = 100 * DAY
const fill = ({ text, args }: Bound) => {
  let n = 0
  return text.replace(/\?/g, () => {
    const arg = args[n++]
    if (typeof arg === "string") return String(now - DAY)
    return `'${arg.literal}'`
  })
}
const compile = (sql: string) =>
  compileIceberg(sqlPlan(sql, sql.includes(":since") ? { since: "number" } : {}), catalog)
function run(db: DatabaseSync, sql: string, early: boolean) {
  const { window, tables, ...plan } = compile(sql)
  const relations = ingestionRelations(
    "live-us",
    tables,
    early && window ? { where: fill(window.where), since: window.since?.map(fill) } : undefined,
  )
  return db.prepare(`WITH ${relations.join(", ")} SELECT * FROM (${fill(plan)}) AS report`).all()
}

// Every event is delivered up to three times. Copies can disagree about when
// it happened, and can arrive in the same millisecond.
function lake() {
  const db = new DatabaseSync(":memory:")
  db.exec("ATTACH ':memory:' AS waymark")
  const event = table(db, "events", eventFields)
  const identity = table(db, "identities", identityFields)
  const denial = table(db, "denials", denialFields)
  let seed = 7
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n
  for (let i = 0; i < 400; i++) {
    const first = now - random(6) * DAY - random(5) * 1_000
    for (let copy = 0; copy <= random(3); copy++) {
      const received = first + [0, 1_000, DAY][copy === 0 ? 0 : random(3)]
      event({
        project_id: random(10) ? "live-us" : "other",
        source: random(3) ? "server" : "public",
        subject: "",
        uuid: "e" + i,
        event: ["Visit", "Listen"][random(2)],
        distinct_id: "d" + random(20),
        is_identified: false,
        session_id: "",
        device_id: "",
        occurred_at_ms: random(2) ? received : received - DAY,
        received_at_ms: received,
        properties_json: "{}",
      })
    }
  }
  for (let i = 0; i < 12; i++)
    identity({
      project_id: "live-us",
      fact_id: "f" + i,
      distinct_id: "d" + i,
      person_id: "p" + (i % 5),
      is_identified: true,
      occurred_at_ms: 1,
      received_at_ms: 1,
      version: i + 1,
      kind: "link",
      properties_json: "{}",
      traits_json: "[]",
      status: "",
    })
  const decide = { project_id: "live-us", denied: true, revision: 1 }
  denial({ ...decide, distinct_id: "p1", reason: "erasure", at_ms: now })
  denial({ ...decide, distinct_id: "p2", reason: "consent", at_ms: now - 2 * DAY })
  return db
}

const since = now - DAY
const early = [
  `SELECT uuid, "timestamp" FROM events WHERE "timestamp" >= ${since}`,
  `SELECT uuid FROM events WHERE "timestamp" >= :since AND event = 'Visit'`,
  `SELECT uuid FROM events WHERE occurred_at_ms BETWEEN ${now - 3 * DAY} AND ${now - 2 * DAY}`,
  `SELECT event, COUNT(*) AS n, COUNT(DISTINCT user_id) AS people FROM events e
   WHERE e.timestamp > ${since} AND e.timestamp < ${now} GROUP BY event`,
  // No plain lower bound, so every earlier copy is checked.
  `SELECT uuid FROM events WHERE "timestamp" < ${since}`,
  `SELECT uuid FROM events WHERE "timestamp" = ${since} OR "timestamp" > ${now - 1}`,
  `WITH recent AS (SELECT * FROM events WHERE "timestamp" >= ${since}) SELECT user_id, COUNT(*) AS n FROM recent GROUP BY user_id`,
  // Two uses with different ranges need both.
  `SELECT COUNT(*) AS n FROM events WHERE "timestamp" >= ${since}
   UNION ALL SELECT COUNT(*) FROM events WHERE "timestamp" < ${now - 4 * DAY}`,
  `SELECT a.uuid FROM events a JOIN events b ON a.user_id = b.user_id
   WHERE a.timestamp >= ${since} AND b.timestamp >= ${now - 2 * DAY} AND a.timestamp > b.timestamp`,
  `SELECT e.uuid, i.person_id FROM events e LEFT JOIN identities i ON i.distinct_id = e.distinct_id
   WHERE e.timestamp >= ${since}`,
]
const whole = [
  `SELECT event, COUNT(*) AS n FROM events GROUP BY event`,
  `SELECT uuid FROM events WHERE "timestamp" >= ${since} OR event = 'Visit'`,
  `SELECT event, MAX("timestamp") AS latest FROM events GROUP BY event HAVING MAX("timestamp") >= ${since}`,
  `SELECT uuid FROM events WHERE received_at_ms >= ${since}`,
  `SELECT uuid FROM events WHERE "timestamp" >= (SELECT MAX("timestamp") - 1000 FROM events)`,
  `SELECT uuid FROM events WHERE "timestamp" >=
   (SELECT MAX("timestamp") FROM events WHERE "timestamp" < ${since})`,
  `SELECT COUNT(*) AS n FROM events WHERE "timestamp" >= ${since} UNION ALL SELECT COUNT(*) FROM events`,
  // People with no recent event. Filtering events first would list everyone.
  `SELECT i.distinct_id FROM identities i LEFT JOIN events e ON e.distinct_id = i.distinct_id
   WHERE e.timestamp IS NULL`,
  `SELECT i.distinct_id, e.uuid FROM events e RIGHT JOIN identities i ON e.distinct_id = i.distinct_id
   WHERE e.timestamp IS NULL`,
  // The inner query filters by the outer event's time, not by its own.
  `SELECT uuid FROM events e WHERE EXISTS (SELECT 1 FROM events x WHERE x.user_id = e.user_id AND e.timestamp >= ${since})`,
  `SELECT uuid, i.version FROM events e, identities i WHERE i.occurred_at_ms < ${since}`,
]
const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort()

it.each(early)("filters events by time first and answers the same · %s", (sql) => {
  using db = lake()
  expect(compile(sql).window).toBeDefined()
  const rows = run(db, sql, true)
  expect(rows.length).toBeGreaterThan(0)
  expect(sorted(rows)).toEqual(sorted(run(db, sql, false)))
})
it.each(whole)("reads all of history when a report may need it · %s", (sql) => {
  using db = lake()
  expect(compile(sql).window).toBeUndefined()
  expect(sorted(run(db, sql, true))).toEqual(sorted(run(db, sql, false)))
})
it("bounds the search for earlier copies only by a plain lower limit", () => {
  expect(compile(early[0]).window!.since).toHaveLength(1)
  expect(compile(early[4]).window!.since).toBeUndefined()
  expect(compile(early[7]).window!.since).toBeUndefined()
  expect(compile(early[8]).window!.since).toHaveLength(2)
})
