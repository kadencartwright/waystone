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

  // Verify Studio's persistent DO SQLite cache, scheduled pinned-dashboard warming,
  // stale-while-revalidate tile refreshes, and immediate opt-out invalidation.
  const tag = t.run.replace(/[^a-z0-9]/g, "").slice(0, 20)
  const pinnedQ = `trial_warm_${tag}`
  const pinnedBoard = `trial_warm_b_${tag}`
  const swrQ = `trial_swr_${tag}`
  const swrBoard = `trial_swr_b_${tag}`
  const sql = "SELECT event, count(*) AS n FROM events GROUP BY event ORDER BY event"
  const swrTtl = t.live ? 10 : 2
  const savedPinned = await t.flags(phase, "studio", {
    op: "save",
    expected: 0,
    query: { name: pinnedQ, title: "Trial warm", chart: "table", engine: "iceberg", ttlSeconds: 70, params: {}, sql },
  })
  const createdPinned = await t.flags(phase, "studio", {
    op: "dashboard",
    expected: 0,
    dashboard: {
      name: pinnedBoard,
      title: "Trial pinned",
      pinned: true,
      tiles: [{ name: pinnedQ, version: 1, values: {}, chart: "table" }],
    },
  })
  const savedSwr = await t.flags(phase, "studio", {
    op: "save",
    expected: 0,
    query: { name: swrQ, title: "Trial SWR", chart: "table", engine: "iceberg", ttlSeconds: swrTtl, params: {}, sql },
  })
  const createdSwr = await t.flags(phase, "studio", {
    op: "dashboard",
    expected: 0,
    dashboard: {
      name: swrBoard,
      title: "Trial SWR board",
      pinned: false,
      tiles: [{ name: swrQ, version: 1, values: {}, chart: "table" }],
    },
  })
  report.check(
    phase,
    "Iceberg dashboards are saved",
    [savedPinned, createdPinned, savedSwr, createdSwr].every((r) => r.status === 200),
    "all 200",
    [savedPinned.status, createdPinned.status, savedSwr.status, createdSwr.status],
  )
  const readTile = async (dashboard: string) => {
    const start = performance.now()
    const res = await t.flags<{ cached?: boolean; stale?: boolean; executedAt?: number; rows?: Row[] }>(
      phase,
      "studio",
      { op: "tile", dashboard, version: 1, index: 0 },
    )
    return { ms: Math.round(performance.now() - start), ...res }
  }
  // 1. Prime unpinned SWR board while waiting for the 1-minute cron to warm the pinned board.
  const swrCold = await readTile(swrBoard)
  const swrWarm = await readTile(swrBoard)
  report.check(
    phase,
    "tile hits persistent DO cache",
    swrWarm.status === 200 && swrWarm.body.cached === true && swrWarm.body.stale === false,
    "200 cached=true stale=false",
    { status: swrWarm.status, cached: swrWarm.body.cached, stale: swrWarm.body.stale, ms: swrWarm.ms },
  )
  // 2. Wait past SWR TTL and verify stale-while-revalidate + background DO alarm refresh.
  await sleep((swrTtl + 2) * 1_000)
  const swrStale = await readTile(swrBoard)
  report.check(
    phase,
    "expired tile returns stale immediately while refreshing in background",
    swrStale.status === 200 && swrStale.body.cached === true && swrStale.body.stale === true,
    "200 cached=true stale=true",
    { status: swrStale.status, cached: swrStale.body.cached, stale: swrStale.body.stale, ms: swrStale.ms },
  )
  const refreshed = await t.until(
    1,
    async () => {
      const check = await readTile(swrBoard)
      return check.status === 200 &&
        check.body.cached === true &&
        check.body.stale === false &&
        Number(check.body.executedAt) > Number(swrCold.body.executedAt)
        ? check
        : false
    },
    2_000,
  )
  report.check(
    phase,
    "background alarm refreshes stale tile to fresh cache",
    !!refreshed,
    "cached=true stale=false with newer executedAt",
    refreshed ? { ms: refreshed.ms, executedAt: refreshed.body.executedAt } : "did not refresh",
  )
  // 3. On live Cloudflare, verify the 1-minute Studio cron warmed the pinned board without any read.
  let cronWarm: Awaited<ReturnType<typeof readTile>> | undefined
  if (t.live) {
    await sleep(55_000)
    cronWarm = await readTile(pinnedBoard)
    report.check(
      phase,
      "scheduled warmLake fills pinned dashboard before first read",
      cronWarm.status === 200 &&
        cronWarm.body.cached === true &&
        cronWarm.body.stale === false &&
        (cronWarm.body.rows?.length ?? 0) > 0,
      "200 cached=true stale=false",
      { status: cronWarm.status, cached: cronWarm.body.cached, stale: cronWarm.body.stale, ms: cronWarm.ms },
    )
  }
  // 4. Opt-out clears cached ingestion query results immediately.
  await t.flags(phase, "consent", { id: t.id("cache-bust"), allowEvents: false }, { key })
  const afterOptOut = await t.flags<{ cached?: boolean }>(phase, "studio", {
    op: "run",
    name: swrQ,
    version: 1,
    values: {},
  })
  report.check(
    phase,
    "consent opt-out clears cached ingestion query immediately",
    afterOptOut.status === 200 && afterOptOut.body.cached === false,
    "200 cached=false",
    { status: afterOptOut.status, cached: afterOptOut.body.cached },
  )
  report.measure(phase, "Studio tile cache latency", {
    coldMs: swrCold.ms,
    warmMs: swrWarm.ms,
    swrMs: swrStale.ms,
    refreshedMs: refreshed ? refreshed.ms : null,
    cronWarmMs: cronWarm ? cronWarm.ms : null,
  })
}
