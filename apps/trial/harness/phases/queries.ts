// Does Basin SQL accept every statement the product sends, and answer it the
// way SQLite does on the same rows? The test suites only ever saw SQLite and a
// local DataFusion.
import { lakeQueries, plain } from "../../../flags/scripts/lake-queries.ts"
import { lake, schemas } from "../../../ingest/tests/lake.ts"
import { foldRun, members, resolve, visible } from "../../../ingest/src/foldRun.ts"
import type { Row, Trial } from "../context.ts"
import { sleep } from "../stats.ts"

const phase = "queries"
const MAX_ROWS = 10_000

export async function queries(t: Trial) {
  const { report } = t
  const people = ["ann", "ben", "o'neil"].map(t.id)
  const quoted = (id: string) => "'" + id.replaceAll("'", "''") + "'"
  const at = Date.now() - 60_000
  let n = 0
  const event = (name: string, id: string, properties: Row = {}) => t.event(name, id, properties, at + n++)
  const first = people.flatMap((id) => [
    event("visit", id + "-device", { path: "/home" }),
    event("$identify", id, { $anon_distinct_id: id + "-device", $set: { plan: "free", name: id } }),
    event("listen", id + "-device", { $set: { plan: "pro" } }),
  ])
  await t.accepted(phase, first)
  // A retry of part of the request.
  await t.accepted(phase, first.slice(0, 2))
  await t.accepted(phase, [
    event("$identify", people[1], { $anon_distinct_id: people[0] + "-device" }),
    event("$create_alias", people[0], { alias: people[0] + "-tablet" }),
    event("listen", people[0], { $unset: ["plan"] }),
    event("listen", t.id("stranger")),
  ])
  const mine = `distinct_id LIKE '${t.run}-%'`
  // Three traits sent with a sign-in, three sent by a device, one unset, three
  // sign-ins, one false claim and one alias.
  const facts = await t.arrived("identity_facts", phase, 12, mine, "fact_id")
  report.check(phase, "every identity fact arrives", facts === 12, "12", facts)
  const { finished, states } = await t.fold(phase)
  report.check(phase, "the fold finishes", finished, "reaches idle", states)

  const key = await t.release(phase, true)
  const consent = await t.flags(phase, "consent", { id: people[1], allowEvents: false }, { key })
  const erased = await t.flags(phase, "privacy", { id: people[2], op: "erase", confirmed: true })
  const answers = [consent.status, erased.status]
  report.check(
    phase,
    "consent and erasure are accepted",
    answers.every((s) => s === 200),
    "200",
    answers,
  )
  const denied = await t.arrived("denials", phase, 3, mine, "distinct_id")
  report.check(phase, "the opt-out, the erased account and its device arrive", denied === 3, "3", denied)

  // The hourly fold at minute 17 would decide them under our feet.
  const minute = new Date().getUTCMinutes()
  if (t.live && minute >= 2 && minute < 20) {
    console.log("  waiting for the hourly fold to pass")
    await sleep((20 - minute) * 60_000)
  }
  // Leave two facts undecided, so the fold's state query has work to do.
  await t.accepted(phase, [
    event("listen", people[0], { $set: { plan: "team" } }),
    event("listen", people[0] + "-tablet", { $set: { theme: "dark" } }),
  ])
  await t.arrived("identity_facts", phase, 14, mine, "fact_id")
  // The two tables commit separately, and the copy below needs both.
  await t.arrived("events", phase, 15, mine)

  // The table of repeated events has to exist. The job writes its first row.
  await t.admin(phase, "repeats")
  await t.arrived("repeats", phase, 1, "batch = 0", "batch")

  // Compare on a copy of what Cloudflare actually stored.
  const copy = lake()
  try {
    for (const table of Object.keys(schemas) as (keyof typeof schemas)[]) {
      const rows = await t.rows(
        `SELECT * FROM waymark.${table} WHERE project_id = '${phase}' LIMIT ${MAX_ROWS}`,
      )
      if (rows.length === MAX_ROWS) throw new Error("Too many rows to copy. Use a fresh stack")
      for (const row of rows) copy.add[table](row as never)
    }
    const statements = await lakeQueries(phase, Date.now())
    // The report files cover every project. Keep them to the copied rows.
    for (const [name, sql] of statements)
      if (name.endsWith(".sql"))
        statements.set(
          name,
          sql.replace(
            /\bwaymark\.(\w+)/g,
            (_, table) => `(SELECT * FROM waymark.${table} WHERE project_id = '${phase}')`,
          ),
        )
    const record = (name: string) => async (sql: string) => {
      statements.set(name + " " + statements.size, sql)
      return t.rows(sql)
    }
    await foldRun(record("fold"), { project: phase, now: Date.now() })
    await visible(record("fold visibility"), phase, { from: 0, to: 1_000 })
    await members(record("erasure"), phase, people[0])
    await resolve(record("resolve"), phase, people[0] + "-tablet")

    let same = 0
    let accepted = 0
    const wrong: string[] = []
    for (const [name, sql] of statements) {
      const answer = await t.sql(sql)
      if (!answer.ok) {
        wrong.push(`${name}: ${answer.status} ${answer.error.slice(0, 160)}`)
        continue
      }
      accepted++
      // SQLite has no Basin JSON functions. Being accepted is the check here.
      if (/\bjson_get/.test(sql)) continue
      const expected = plain(copy.db.prepare(sql).all() as Row[])
      if (JSON.stringify(plain(answer.rows)) === JSON.stringify(expected)) same++
      else wrong.push(`${name}: ${answer.rows.length} rows, expected ${expected.length} or other values`)
    }
    report.check(
      phase,
      "Basin SQL accepts and agrees on every statement",
      !wrong.length,
      "no differences",
      wrong,
    )
    report.measure(phase, "statements", { total: statements.size, accepted, compared: same })
  } finally {
    copy.close()
  }
  const leaked = await t.reported(
    phase,
    `SELECT COUNT(*) AS n FROM events WHERE distinct_id LIKE ${quoted(people[2] + "%")}`,
  )
  report.check(
    phase,
    "reports hide the erased account",
    Number(leaked[0].n) === 0,
    "0 rows",
    Number(leaked[0].n),
  )
}
