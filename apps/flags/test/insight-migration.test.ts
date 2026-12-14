import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { studioDemo, studioEvents } from "../examples/studio.ts"
import type { Row, Values } from "../src/core/studio.ts"
import { definition, physical, select, snapshot, sqlPlan, validateValues } from "../src/worker/studioSql.ts"

const day = 86400000
const fall = Date.parse("2026-11-02T12:00:00Z")
const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

// Only the query clock is fixed. Execute the same typed imports, compiled model,
// parameter binding and query definitions as the demo, in an independent SQLite.
function fixture(now: number, imports?: Record<string, Row[]>, events = studioEvents(now)) {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec("CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT)")
  for (const e of events)
    db.prepare("INSERT INTO events VALUES (?,?,?,?)").run(
      e.user_id,
      e.event,
      e.timestamp,
      JSON.stringify(e.properties),
    )
  const clock = (sql: string) => sql.replaceAll("'now'", `'${new Date(now).toISOString()}'`)
  const writes = studioDemo(now)
  const pins: Record<string, number> = {}
  for (const op of writes) {
    if (op.op === "import") {
      const rows = imports ? (imports[op.name] ?? []) : op.rows
      const columns = snapshot(op.columns, rows)
      db.exec(`CREATE TABLE ${op.name}(${columns.map((c) => c + " " + op.columns[c])})`)
      const insert = db.prepare(`INSERT INTO ${op.name} VALUES (${columns.map(() => "?")})`)
      for (const row of rows) insert.run(...columns.map((c) => row[c]))
    }
    if (op.op === "model") {
      const { sql, bindings } = select(sqlPlan(clock(op.sql), {}), pins, {}, 10001)
      db.prepare(`CREATE TABLE ${physical(op.name, 1)} AS ${sql}`).run(...bindings)
      pins[op.name] = 1
    }
  }
  function run(name: string, values: Values = {}) {
    const saved = writes.find((op) => op.op === "save" && op.query.name === name)
    if (saved?.op !== "save") throw Error("Unknown demo query")
    validateValues(saved.query.params, values)
    const spec = saved.query
    const q = select(
      definition(
        spec.sql !== undefined
          ? { ...spec, sql: clock(spec.sql) }
          : { ...spec, insight: { ...spec.insight, asOf: now } },
      ),
      pins,
      values,
      500,
    )
    return db.prepare(q.sql).all(...q.bindings)
  }
  return { run, writes }
}

const monthly = "series_analytics_unique_monthly_listeners"
const daily = "series_analytics_unique_daily_listeners"
const weekly = "series_analytics_weekly_active_listeners"
const clicks = "series_analytics_related_resource_clicks"
const sunrise = { series_id: "sunrise" }

it("runs all dashboard tiles and returns the matching listener audience by identity", () => {
  const { run, writes } = fixture(fall)
  const dashboards = writes.filter((op) => op.op === "dashboard")
  expect(dashboards.map((d) => d.dashboard.name)).toEqual(["series_analytics", "year_in_review"])
  for (const { dashboard } of dashboards)
    for (const tile of dashboard.tiles) {
      expect(tile.version).toBe(1)
      expect(run(tile.name, tile.values).length).toBeGreaterThan(0)
    }
  expect(run(monthly, sunrise)).toEqual([{ value: 5 }])
  expect(run(monthly, { series_id: "evening" })).toEqual([{ value: 1 }])
  expect(run(monthly, { series_id: "" })).toEqual([{ value: 0 }])
  expect(run("recurring_listeners", sunrise)).toEqual([{ user_id: "member-0" }, { user_id: "member-1" }])
  expect(run("recap_trend").reduce((n, r) => n + Number(r.value), 0)).toBe(8)
  expect(run("recap_funnel").map((r) => r.value)).toEqual([8, 6, 4])
  expect(run("recap_listener_overlap", sunrise)).toEqual([{ value: 80 }])
  expect(run("recap_listener_overlap", { series_id: "empty" })).toEqual([{ value: null }])
  expect(run("recap_completions").reduce((n, r) => n + Number(r.value), 0)).toBe(4)
  const enriched = run("recap_by_listener")
  expect(enriched.filter((row) => row.series === "Once").map((row) => row.value)).toEqual([4, 4, 2])
  expect(enriched.filter((row) => row.series === "Returning").map((row) => row.value)).toEqual([2, 2, 2])
  expect(enriched.filter((row) => row.series === "No listens").map((row) => row.value)).toEqual([2, 0, 0])
  expect(run("recap_retention")[0]).toMatchObject({ label: "Day 1", value: 62.5, retained: 5, eligible: 8 })
})

// The independently checked Fieldwork fall fixture (Chicago, 2026-11-02).
// Synthetic source IDs are private to this test. Exact ingest timestamps and
// unsigned extraction counters stay textual to avoid floating point ties.
const listen = (listen_id: string, user_id: string | null, when: string, content_id = "a") => ({
  listen_id,
  user_id,
  content_id,
  occurred_ms: Date.parse(when),
  progress: 10,
})
const observation = (
  listen_id: string,
  user_id: string | null,
  when: string,
  order = "1",
  nanos = "100",
) => ({
  ...listen(listen_id, user_id, when),
  extraction_sequence: order,
  created_exact: `2026-11-02T04:00:00.000000${nanos}Z`,
  batch_id: "one",
})
const listener_content = [{ content_id: "a", title: "First light", series: '["Sunrise"]' }]

it("matches the eight Chicago dates, partial Sunday weeks and 31-date distinct count across the fall transition", () => {
  const { run } = fixture(fall, {
    listener_content,
    listener_observations: [
      observation("a", "old", "2026-11-01T05:30:00Z"),
      observation("a", null, "2026-11-01T07:30:00Z", "2", "200"),
      {
        ...observation("a", "A", "2026-11-01T07:30:00Z", "2", "200"),
        content_id: null,
        occurred_ms: null,
        batch_id: "two",
        progress: 90,
      },
      observation("b", "wrong", "2026-11-01T06:30:00Z", "9007199254740992"),
      observation("b", "B", "2026-11-01T06:30:00Z", "9007199254740993"),
      observation("c", "C", "2026-11-01T07:30:00Z"),
      observation("old", "expired", "2026-09-30T23:59:59Z"),
      observation("nano", "earlier", "2026-11-01T09:00:00Z"),
      observation("nano", "B", "2026-11-01T10:00:00Z", "1", "200"),
    ],
    listener_mixpanel: [
      listen("late", "A", "2026-11-01T05:45:00Z"),
      listen("early", "A", "2026-11-01T04:30:00Z"), // previous Chicago date wins the UTC-day group
      listen("next", "B", "2026-11-02T05:30:00Z"),
      listen("second", "A", "2026-11-02T12:00:00Z"),
      listen("first", "F", "2026-10-03T05:00:00Z"),
      listen("beta", "H", "2026-11-01T08:00:00Z", "other"),
      listen("unknown", null, "2026-11-01T08:00:00Z"),
    ],
    listener_warehouse: [
      listen("a", "duplicate", "2026-11-01T08:00:00Z"),
      listen("old", "suppressed", "2026-11-01T09:00:00Z"),
      listen("d", "D", "2026-11-02T06:00:00Z"),
      listen("e", "E", "2026-10-03T04:30:00Z"),
      listen("e2", "E", "2026-10-03T06:00:00Z"),
    ],
  })
  const dailyRows = run(daily, sunrise)
  expect(dailyRows.map((r) => r.date)).toEqual([
    "2026-10-26",
    "2026-10-27",
    "2026-10-28",
    "2026-10-29",
    "2026-10-30",
    "2026-10-31",
    "2026-11-01",
    "2026-11-02",
  ])
  expect(dailyRows.map((r) => r.value)).toEqual([0, 0, 0, 0, 0, 1, 2, 2])
  const weeklyRows = run(weekly, sunrise)
  expect(weeklyRows.map((r) => r.date)).toEqual([
    "2026-09-27",
    "2026-10-04",
    "2026-10-11",
    "2026-10-18",
    "2026-10-25",
    "2026-11-01",
  ])
  expect(weeklyRows.map((r) => r.value)).toEqual([1, 0, 0, 0, 1, 4])
  expect(run(monthly, sunrise)).toEqual([{ value: 5 }])
})

it("uses a 23-hour Chicago date in spring and does not conflate UTC and local midnights", () => {
  const { run } = fixture(Date.parse("2026-03-09T12:00:00Z"), {
    listener_content,
    listener_warehouse: [
      listen("a", "A", "2026-03-08T07:59:59.999Z"),
      listen("b", "B", "2026-03-08T08:00:00Z"),
      listen("c", "C", "2026-03-09T04:59:59.999Z"),
      listen("d", "D", "2026-03-09T05:00:00Z"),
    ],
  })
  expect(run(daily, sunrise).slice(-2)).toEqual([
    { date: "2026-03-08", value: 3 },
    { date: "2026-03-09", value: 1 },
  ])
})

it("counts unique resource visitors by pathname, removing local and internal traffic", () => {
  const click = (user_id: string, host: string, path = "/SUNRISE", internal = false) => ({
    user_id,
    event: "Related Resource Clicked",
    timestamp: fall - day,
    properties: { $pathname: path, $host: host, is_internal: internal },
  })
  const { run } = fixture(fall, {}, [
    click("A", "example.test"),
    click("A", "example.test"),
    click("B", "localhost:3000"),
    click("C", "127.0.0.1"),
    click("D", "example.test", "/evening"),
    click("E", "example.test", "/sunrise", true),
  ])
  expect(run(clicks, { pathname: "/sunrise" }).map((r) => r.value)).toEqual([0, 0, 0, 0, 0, 0, 1, 0])
})

const hour = 3_600_000
const recapEvent = (
  user_id: string,
  event: string,
  timestamp: number,
  extra: Record<string, string | number> = {},
) => ({
  user_id,
  event: "Year in Review " + event,
  timestamp,
  properties: { year: 2026, $host: "app.example.com", ...extra },
})

it("applies the original ordered one-hour funnel, host and year filters to all available history", () => {
  const start = fall - 60 * day
  const journey = (id: string, duration: number, extra = {}) => [
    recapEvent(id, "Opened", start, extra),
    recapEvent(id, "Started", start + 1000, extra),
    recapEvent(id, "Completed", start + duration, extra),
  ]
  const { run } = fixture(fall, {}, [
    ...journey("yes", hour),
    ...journey("expired", hour + 1),
    ...journey("wrong-host", 2000, { $host: "other.example" }),
    ...journey("wrong-year", 2000, { year: 2025 }),
    recapEvent("no-start", "Opened", start),
    recapEvent("no-start", "Completed", start + 2000),
  ])
  expect(run("recap_funnel").map((r) => r.value)).toEqual([3, 2, 1])
})

it("waits until Chicago midnight for the whole seven days and counts unique positive-progress listeners", () => {
  const midnight = Date.parse("2026-11-02T06:00:00Z")
  const start = midnight - 7 * day - hour
  const member_people = ["A", "B", "C", "D", "E", "A2"].map((user_id, i) => ({
    user_id,
    member_user_id: i === 5 ? 1 : i + 1,
  }))
  const activity = (user: string, at: number, progress = 1) => ({
    ...listen(user + at, user, new Date(at).toISOString()),
    progress,
  })
  const { run } = fixture(
    fall,
    {
      member_people,
      listener_warehouse: [
        activity("A", start + hour),
        activity("A2", midnight - 1),
        activity("B", start + hour - 1),
        activity("B", midnight),
        activity("C", midnight - 1, 0),
        activity("D", midnight - 1),
        activity("E", midnight - 1),
      ],
    },
    [
      recapEvent("A", "Started", start),
      recapEvent("A2", "Completed", start + hour),
      recapEvent("B", "Started", start),
      recapEvent("B", "Completed", start + hour + 1),
      recapEvent("C", "Started", start),
      recapEvent("C", "Completed", start),
      recapEvent("D", "Started", start + 1),
      recapEvent("E", "Started", start),
      recapEvent("unknown", "Started", start),
    ],
  )
  expect(run("recap_listening_followup")).toEqual([
    { Cohort: "Completed within one hour", Mature_participants: 2, Listened: 1, Listened_pct: 50 },
    { Cohort: "Did not complete within one hour", Mature_participants: 2, Listened: 1, Listened_pct: 50 },
  ])
})

it("distinguishes missing checkout coverage, deduplicates clicks and enforces the two payment windows", () => {
  const at = fall - day
  const callback = (id: string, kind: string, delay: number, quantity = 1, source = "year-in-review") => ({
    ...recapEvent(id, "", at + delay, { quantity, source }),
    event: kind + " Checkout Completed",
  })
  const activity = [
    recapEvent("A", "Started", at - 1),
    recapEvent("B", "Started", at - 1),
    recapEvent("A", "Upgrade Clicked", at),
    recapEvent("A", "Upgrade Clicked", at - 1),
    recapEvent("B", "Upgrade Clicked", at),
    recapEvent("C", "Upgrade Clicked", at),
    recapEvent("A", "Gift Clicked", at),
    recapEvent("A", "Gift Clicked", at + 10),
    callback("A", "Plus", 1000, 1, "other"),
  ]
  const missing = fixture(fall, {}, activity).run("recap_checkout")[0]
  expect(missing).toMatchObject({
    Participants: 2,
    Upgraded: null,
    Upgrade_rate_pct: null,
    Gift_checkouts: null,
    Gifts_purchased: null,
  })
  expect(missing.Upgrade_coverage).toMatch(/^No /)
  const result = fixture(fall, {}, [
    ...activity,
    callback("A", "Plus", 300000),
    callback("B", "Plus", 300001),
    callback("C", "Plus", 1000), // No qualifying start.
    callback("A", "Gift", hour, 3),
    callback("A", "Gift", hour + 11, 9),
    callback("A", "Gift", 1000, 2),
    callback("A", "Gift", -1, 9),
  ]).run("recap_checkout")[0]
  expect(result).toMatchObject({
    Participants: 2,
    Upgraded: 1,
    Upgrade_rate_pct: 50,
    Gift_checkouts: 2,
    Gifts_purchased: 5,
  })
})
