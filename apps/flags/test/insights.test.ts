import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { compileInsight, type Insight } from "../src/core/insights.ts"
import { sqlPlan, select, physical } from "../src/worker/studioSql.ts"

const day = 86400000
const asOf = Date.parse("2026-11-02T12:00:00Z")
const trend: Insight = { kind: "trend", events: ["Open"], days: 3, asOf }
const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

function fixture() {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec("CREATE TABLE events(user_id TEXT, event TEXT, timestamp INTEGER, properties TEXT)")
  const insert = db.prepare("INSERT INTO events VALUES (?,?,?,?)")
  const add = (id: string | null, name: string, age: number, props = {}) =>
    insert.run(id, name, asOf - age, JSON.stringify(props))
  function run(spec: Insight) {
    const plan = sqlPlan(compileInsight(spec), {})
    const query = select(plan, {}, {}, 500)
    return db.prepare(query.sql).all(...query.bindings)
  }
  return { add, run, db }
}

it("counts people or all events and fills empty dates, including both edges of a UTC selection", () => {
  const { add, run } = fixture()
  add("early", "Open", 2.5 * day + 1)
  add("a", "Open", 2.5 * day)
  add("a", "Open", 2 * day)
  add(null, "Open", day)
  add("b", "Open", 0)
  add("future", "Open", -1)
  expect(run(trend)).toEqual([
    { label: "2026-10-31", value: 1 },
    { label: "2026-11-01", value: 0 },
    { label: "2026-11-02", value: 1 },
  ])
  expect(run({ ...trend, measure: "events" }).map((r) => r.value)).toEqual([2, 1, 1])
  expect(run({ ...trend, events: ["Absent"] }).map((r) => r.value)).toEqual([0, 0, 0])
})

it("groups partial Sunday weeks with literal top-level property names and safely quoted values", () => {
  const { add, run } = fixture()
  const event = "It's :open"
  const props = { "$plan.name": "Free", company: "O'Brien", beta: true }
  add("a", event, 2 * day, props)
  add("a", event, day, props)
  add("a", event, 0, props)
  add("b", event, 0, { ...props, beta: false })
  add("c", event, 0, { ...props, company: "Other" })
  add("d", event, 0, { ...props, "$plan.name": "Plus" })
  expect(
    run({
      ...trend,
      interval: "week",
      events: [event],
      breakdown: "$plan.name",
      filters: [
        { property: "company", value: "O'Brien" },
        { property: "beta", value: "true" },
      ],
    }),
  ).toEqual([
    { label: "2026-10-25", series: "Free", value: 1 },
    { label: "2026-10-25", series: "Plus", value: 0 },
    { label: "2026-11-01", series: "Free", value: 1 },
    { label: "2026-11-01", series: "Plus", value: 1 },
  ])
})

it("orders funnel steps strictly, limits the full journey, and pins the entry breakdown", () => {
  const { add, run } = fixture()
  const entry = { plan: "Basic", app: "web" }
  for (const id of ["a", "b", "c", "d"]) add(id, "Open", 2 * day, entry)
  add("a", "Finish", 2 * day - 1000, entry)
  add("a", "Play", 2 * day - 2000, { plan: "Plus", app: "web" })
  add("a", "Finish", day, { plan: "Plus", app: "web" }) // exactly 24h
  add("b", "Play", 2 * day, entry) // same instant
  add("b", "Finish", day, entry)
  add("c", "Play", 2 * day - 1, entry)
  add("c", "Finish", day - 1, entry)
  add("d", "Play", 2 * day - 1, { app: "native" })
  add("d", "Finish", day, entry)
  const spec: Insight = {
    ...trend,
    kind: "funnel",
    events: ["Open", "Play", "Finish"],
    breakdown: "plan",
    filters: [{ property: "app", value: "web" }],
  }
  expect(run(spec)).toEqual([
    { label: "Open", series: "Basic", value: 4 },
    { label: "Play", series: "Basic", value: 2 },
    { label: "Finish", series: "Basic", value: 1 },
  ])
  expect(run({ ...spec, windowHours: 1 }).map((r) => r.value)).toEqual([4, 2, 0])
})

it("handles repeated stages and keeps empty funnels visible", () => {
  const { add, run } = fixture()
  const spec: Insight = { ...trend, kind: "funnel", events: ["Open", "Open", "Close", "Open", "Close"] }
  expect(run(spec).map((r) => r.value)).toEqual([0, 0, 0, 0, 0])
  add("x", "Open", day)
  add("x", "Open", day - 1)
  add("x", "Close", day - 2)
  const rows = run(spec)
  expect(rows.map((r) => r.value)).toEqual([1, 1, 1, 0, 0])
  expect(new Set(rows.map((r) => r.label)).size).toBe(5)
})

it("counts exact eligible retention once per person without treating incomplete periods as failures", () => {
  const { add, run } = fixture()
  for (const id of ["a", "b"]) add(id, "Open", 4 * day, { plan: "Free" })
  add("c", "Open", 2 * day, { plan: "Free" })
  add("new", "Open", day, { plan: "Free" })
  add("a", "Play", 3 * day)
  add("a", "Play", 3 * day - 1000)
  add("a", "Play", day)
  add("c", "Play", day)
  add("new", "Play", 0)
  const spec: Insight = { kind: "retention", days: 5, events: ["Open", "Play"], breakdown: "plan", asOf }
  expect(run(spec)).toEqual([
    { label: "Day 1", series: "Free", value: 66.67, retained: 2, eligible: 3 },
    { label: "Day 2", series: "Free", value: 0, retained: 0, eligible: 2 },
    { label: "Day 3", series: "Free", value: 50, retained: 1, eligible: 2 },
  ])
  expect(run({ ...spec, interval: "week" })).toEqual([])
  add("a", "Open", 9 * day, { plan: "Free" })
  expect(run({ ...spec, interval: "week", days: 11 })).toEqual([
    { label: "Week 1", series: "Free", value: 100, retained: 1, eligible: 1 },
  ])
})

it("reads a selected model revision even when its name matches an internal query alias", () => {
  const { add, db } = fixture()
  add("a", "Open", day)
  db.exec(`CREATE TABLE ${physical("filtered", 1)} AS SELECT * FROM events`)
  add("b", "Open", day)
  db.exec(`CREATE TABLE ${physical("filtered", 2)} AS SELECT * FROM events`)
  const plan = sqlPlan(compileInsight({ ...trend, source: "filtered" }), {})
  expect(plan.identifiers.has("filtered")).toBe(true)
  for (const version of [1, 2]) {
    const query = select(plan, { filtered: version }, {}, 500)
    expect(
      db
        .prepare(query.sql)
        .all(...query.bindings)
        .map((r) => r.value),
    ).toEqual([0, version, 0])
  }
})

it("rejects invalid dimensions, impossible intervals and unsafe or unbounded input", () => {
  for (const patch of [
    { source: "ws_internal" },
    { source: "sqlite_master" },
    { source: "events JOIN other" },
    { source: "raw.events" },
    { source: "select*" },
    { days: 0 },
    { days: 1.5 },
    { days: 91 },
    { asOf: "yesterday" },
    { interval: "hour" },
    { kind: "funnel" },
    { kind: "retention" },
    { measure: "avg" },
    { windowHours: -1 },
    { events: [""] },
    { events: ["Open;"] },
    { events: ["Open--"] },
    { events: ["a".repeat(161)] },
    { breakdown: "name')" },
    { filters: [{}] },
    { filters: new Array(6).fill({ property: "p", value: "v" }) },
  ])
    expect(() => compileInsight({ ...trend, ...patch } as Insight)).toThrow()
})

it("handles Chicago spring and fall transitions and all-history funnel entry", () => {
  const { run, db } = fixture()
  const insert = db.prepare("INSERT INTO events VALUES(?,?,?,'{}')")
  const times = [
    "2026-10-31T04:59:59Z",
    "2026-10-31T05:00:00Z",
    "2026-11-02T05:59:59Z",
    "2026-11-02T06:00:00Z",
    "2026-03-08T06:00:00Z",
    "2026-03-09T04:59:59Z",
    "2026-03-09T05:00:00Z",
  ]
  for (const t of times) insert.run(t, "Open", Date.parse(t))
  const local = { ...trend, timezone: "America/Chicago" as const }
  expect(run(local).map((r) => r.value)).toEqual([1, 1, 1])
  expect(run({ ...local, asOf: Date.parse("2026-03-09T10:00:00Z") }).map((r) => r.value)).toEqual([0, 2, 1])
  expect(run({ ...local, days: 90 })).toHaveLength(90)
  expect(
    run({ ...local, kind: "funnel", allHistory: true, events: ["Open", "Done"] }).map((r) => r.value),
  ).toEqual([7, 0])
})
