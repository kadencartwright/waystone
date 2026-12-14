import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { compileDrill, compileInsight, isEventMetric, type Insight } from "../src/core/insights.ts"
import { select, sqlPlan } from "../src/worker/studioSql.ts"

const asOf = Date.parse("2026-11-04T12:00:00Z")
const day = 86400000
const trend: Insight = { kind: "trend", days: 3, asOf, events: ["Read"] }
const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

function fixture() {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec("CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT)")
  const insert = db.prepare("INSERT INTO events VALUES (?,?,?,?)")
  const add = (id: string, name: string, age: number, props = {}) =>
    insert.run(id, name, asOf - age * day, JSON.stringify(props))
  const run = (text: string) => {
    const { sql, bindings } = select(sqlPlan(text, {}), {}, {}, 1000)
    return db.prepare(sql).all(...bindings)
  }
  const rows = (spec: Insight, cohort?: string) => run(compileInsight(spec, cohort))
  const people = (spec: Insight, label: string, series?: string, cohort?: string) =>
    run(compileDrill(spec, label, series, cohort)).map((r) => r.user_id)
  return { add, rows, people }
}

it("aligns previous dates before weekly bucketing, including a Chicago DST boundary", () => {
  const { add, rows, people } = fixture()
  add("a", "Read", 2)
  add("b", "Read", 5)
  add("c", "Read", 5 + 7 / 24)
  add("d", "Read", 5 + 8 / 24)
  add("a", "Write", 4)
  const spec: Insight = { ...trend, events: ["Read", "Write"], timezone: "America/Chicago", compare: true }
  expect(rows(spec)).toHaveLength(12)
  expect(rows(spec).filter((r) => r.value)).toEqual([
    { label: "2026-11-02", series: "Read · Current", value: 1 },
    { label: "2026-11-02", series: "Read · Previous", value: 2 },
    { label: "2026-11-03", series: "Write · Previous", value: 1 },
  ])
  expect(people(spec, "2026-11-02", "Read · Previous")).toEqual(["b", "c"])
  expect(rows({ ...spec, interval: "week" })).toHaveLength(4)
  expect(people({ ...spec, interval: "week" }, "2026-11-01", "Read · Previous")).toEqual(["b", "c"])
})

it("evaluates formula precedence over counts, leaves zero denominators null, and disallows arbitrary SQL", () => {
  const { add, rows } = fixture()
  add("a", "Read", 1)
  add("b", "Read", 1)
  add("b", "Write", 1)
  add("a", "Read", 0)
  const spec = { ...trend, events: ["Read", "Write"], formula: "100 * B / A - (B + 0.5)" }
  expect(rows(spec).map((row) => row.value)).toEqual([null, 48.5, -0.5])
  for (const formula of ["", "avg(A)", "B / C", "A OR 1", "A1", "2 + 3", "A + )", "A/B;"]) {
    expect(() => compileInsight({ ...spec, formula })).toThrow()
  }
  expect(() => compileDrill(spec, "2026-11-02")).toThrow()
  expect(isEventMetric(trend)).toBe(true)
  expect(isEventMetric({ ...trend, compare: true })).toBe(false)
  expect(isEventMetric({ ...trend, events: ["Read", "Write"] })).toBe(false)
  expect(isEventMetric({ ...trend, formula: "A" })).toBe(false)
})

it("applies dashboard and pinned cohort restrictions even with OR property filters and both breakdowns", () => {
  const { add, rows, people } = fixture()
  const props = { platform: "web", plan: "free", country: "US" }
  add("a", "Read", 1, { ...props, score: 8 })
  add("b", "Read", 1, { ...props, city: "Austin" })
  add("c", "Read", 1, { ...props, score: "9" })
  add("d", "Read", 1, { ...props, score: 10, country: "CA" })
  const spec: Insight = {
    ...trend,
    breakdown: "platform",
    secondBreakdown: "plan",
    filterMode: "any",
    filters: [
      { property: "city", op: "contains", value: "ust" },
      { property: "score", op: "gt", value: "5" },
    ],
    dashboardFilters: [{ property: "country", value: "US" }],
  }
  expect(rows(spec).map((row) => row.value)).toEqual([0, 2, 0])
  expect(people(spec, "2026-11-03", "web · free")).toEqual(["a", "b"])
  const cohort = "SELECT 'a' AS user_id"
  expect(rows(spec, cohort)[1].value).toBe(1)
  expect(people(spec, "2026-11-03", "web · free", cohort)).toEqual(["a"])
  expect(() => people(spec, "x; DELETE")).toThrow()
  expect(() =>
    rows({ ...spec, filters: [{ property: "city", value: "a", op: "invalid" }] as never }),
  ).toThrow()
})

it("attributes funnel conversion and losses to entry dates and identifies the right people at each step", () => {
  const { add, rows, people } = fixture()
  add("a", "Read", 2)
  add("a", "Share", 1.5)
  add("b", "Read", 2)
  add("b", "Share", 0)
  add("c", "Read", 1)
  const spec: Insight = { ...trend, kind: "funnel", events: ["Read", "Share"] }
  expect(rows({ ...spec, funnelView: "conversion" }).map((row) => row.value)).toEqual([100, 33.33])
  expect(rows({ ...spec, funnelView: "dropoff" })).toEqual([{ label: "Share", value: 2 }])
  expect(rows({ ...spec, funnelView: "trend" })).toEqual([
    { label: "2026-11-02", value: 50, converted: 1, entrants: 2 },
    { label: "2026-11-03", value: 0, converted: 0, entrants: 1 },
  ])
  expect(people(spec, "Share")).toEqual(["a"])
  expect(people({ ...spec, funnelView: "dropoff" }, "Share")).toEqual(["b", "c"])
  expect(people({ ...spec, funnelView: "trend" }, "2026-11-02")).toEqual(["a"])
})

it("keeps retention by cohort and hides periods that are still in progress", () => {
  const { add, rows, people } = fixture()
  add("a", "Read", 3)
  add("b", "Read", 2)
  add("a", "Read", 2)
  add("b", "Read", 0)
  const spec: Insight = {
    ...trend,
    kind: "retention",
    days: 4,
    events: ["Read", "Read"],
    retentionView: "grid",
  }
  expect(rows(spec)).toEqual([
    { label: "Day 1", series: "2026-11-01", value: 100, retained: 1, eligible: 1 },
    { label: "Day 1", series: "2026-11-02", value: 0, retained: 0, eligible: 1 },
    { label: "Day 2", series: "2026-11-01", value: 0, retained: 0, eligible: 1 },
  ])
  expect(people(spec, "Day 1", "2026-11-01")).toEqual(["a"])
})

it("finds consecutive transitions per person, active periods and lifecycle, using available pre-window history", () => {
  const { add, rows, people } = fixture()
  add("a", "Read", 2)
  add("a", "Share", 1.9)
  add("a", "Read", 1.8)
  add("a", "Read", 1)
  add("b", "Read", 30)
  add("b", "Read", 0)
  add("c", "Read", 3)
  const paths: Insight = { ...trend, kind: "paths", events: ["Read", "Share"] }
  expect(rows(paths)).toContainEqual({
    label: "Read → Share",
    value: 1,
    people: 1,
    source: "Read",
    target: "Share",
  })
  expect(people(paths, "Read → Share")).toEqual(["a"])
  const sticky: Insight = { ...trend, kind: "stickiness" }
  expect(rows(sticky)).toEqual([
    { label: "1", value: 1 },
    { label: "2", value: 1 },
  ])
  expect(people(sticky, "2")).toEqual(["a"])
  const lifecycle: Insight = { ...trend, kind: "lifecycle" }
  expect(rows(lifecycle).filter((r) => r.value)).toEqual([
    { label: "2026-11-02", series: "Dormant", value: 1 },
    { label: "2026-11-02", series: "New", value: 1 },
    { label: "2026-11-03", series: "Returning", value: 1 },
    { label: "2026-11-04", series: "Resurrected", value: 1 },
  ])
  expect(rows(lifecycle)).not.toContainEqual(
    expect.objectContaining({ label: "2026-11-04", series: "Dormant" }),
  )
  expect(people(lifecycle, "2026-11-04", "Dormant")).toEqual([])
  expect(people({ ...lifecycle, asOf: asOf + day / 2 }, "2026-11-04", "Dormant")).toEqual(["a"])
  expect(people(lifecycle, "2026-11-04", "Resurrected")).toEqual(["b"])
})

it("includes later complete returns once per eligible interval in a rolling cohort", () => {
  const { add, people, rows } = fixture()
  add("a", "Read", 4)
  add("b", "Read", 4)
  add("a", "Read", 2)
  add("a", "Read", 1)
  add("b", "Read", 0)
  const spec: Insight = {
    ...trend,
    kind: "retention",
    days: 5,
    events: ["Read", "Read"],
    returnMode: "onOrAfter",
  }
  expect(rows(spec).map((r) => r.value)).toEqual([50, 50, 50])
  expect(people(spec, "Day 1")).toEqual(["a"])
  expect(rows({ ...spec, returnMode: "exact" }).map((r) => r.value)).toEqual([0, 50, 50])
})
it("separates recorded sessions for paths and omits events with no session", () => {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec("CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT,session_id TEXT)")
  const insert = db.prepare("INSERT INTO events VALUES ('a',?,?,'{}',?)")
  insert.run("Read", asOf - 4, "one")
  insert.run("Share", asOf - 3, "two")
  insert.run("Read", asOf - 2, "two")
  insert.run("Share", asOf - 1, null)
  const spec: Insight = { ...trend, kind: "paths", events: ["Read", "Share"], pathScope: "session" }
  const { sql, bindings } = select(sqlPlan(compileInsight(spec), {}), {}, {}, 1000)
  expect(db.prepare(sql).all(...bindings)).toEqual([
    { label: "Share → Read", value: 1, people: 1, source: "Share", target: "Read" },
  ])
})

it("keeps arrow-bearing event pairs distinct, including repeated transitions and segment drills", () => {
  const { add, rows, people } = fixture()
  const events = ["A → B", "C", "A", "B → C"]
  const spec: Insight = { ...trend, kind: "paths", events, breakdown: "platform" }
  for (const [id, first, next, platform] of [
    ["one", "A → B", "C", "web"],
    ["two", "A", "B → C", "web"],
    ["three", "A", "B → C", "app"],
  ]) {
    add(id, first, 2, { platform })
    add(id, next, 1, { platform })
  }
  add("one", "A → B", 0.5, { platform: "web" })
  add("one", "C", 0, { platform: "web" })
  const links = rows(spec)
  expect(links).toHaveLength(4)
  expect(links[0]).toMatchObject({ source: "A → B", target: "C", value: 2, people: 1, series: "web" })
  const first = String(links[0].label)
  const second = String(links.find((link) => link.source === "A")?.label)
  expect(first).not.toBe(second)
  expect(people(spec, first, "web")).toEqual(["one"])
  expect(people(spec, second, "web")).toEqual(["two"])
  expect(people(spec, second, "app")).toEqual(["three"])
})

it.each(["neq", "notContains"] as const)(
  "includes missing and null properties in %s filters and drills",
  (op) => {
    const { add, rows, people } = fixture()
    add("free", "Read", 0, { plan: "free" })
    add("pro", "Read", 0, { plan: "pro" })
    add("unset", "Read", 0)
    add("null", "Read", 0, { plan: null })
    const filter = { property: "plan", op, value: op === "neq" ? "free" : "ree" }
    const spec = { ...trend, filters: [filter] }
    expect(rows(spec).at(-1)?.value).toBe(3)
    expect(people(spec, "2026-11-04")).toEqual(["null", "pro", "unset"])
    const present: Insight = { ...spec, dashboardFilters: [{ property: "plan", op: "set", value: "" }] }
    expect(people(present, "2026-11-04")).toEqual(["pro"])
  },
)

it("reports weekly dormancy only after local Sunday midnight, including the Chicago DST transition", () => {
  const { add, rows, people } = fixture()
  add("reader", "Read", 7, { plan: "pro" })
  const boundary = Date.parse("2026-11-08T06:00:00Z")
  const spec: Insight = {
    ...trend,
    kind: "lifecycle",
    days: 21,
    interval: "week",
    breakdown: "plan",
    timezone: "America/Chicago",
    asOf: boundary - 1,
  }
  const dormant = { label: "2026-11-01", series: "Dormant · pro" }
  expect(rows(spec)).not.toContainEqual(expect.objectContaining(dormant))
  expect(people(spec, dormant.label, dormant.series)).toEqual([])
  const closed = { ...spec, asOf: boundary }
  expect(rows(closed)).toContainEqual({ ...dormant, value: 1 })
  expect(people(closed, dormant.label, dormant.series)).toEqual(["reader"])
})
