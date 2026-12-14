import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { compileDrill, compileInsight, type Insight } from "../src/core/insights.ts"
import { select, sqlPlan } from "../src/worker/studioSql.ts"

const asOf = Date.parse("2026-10-15T12:00:00Z")
const base: Insight = { kind: "paths", pathView: "journeys", days: 1, asOf, events: ["A", "B", "C"] }
const key = (...events: string[]) => JSON.stringify(events)
const databases: DatabaseSync[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

function fixture() {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec("CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT,session_id TEXT)")
  const insert = db.prepare("INSERT INTO events VALUES (?,?,?,?,?)")
  let clock = asOf - 1000
  const add = (id: string, events: string[], session?: string, props = {}, timestamp?: number) => {
    for (const event of events)
      insert.run(id, event, timestamp ?? clock++, JSON.stringify(props), session ?? null)
  }
  const run = (text: string) => {
    const { sql, bindings } = select(sqlPlan(text, {}), {}, {}, 1000)
    return db.prepare(sql).all(...bindings)
  }
  const rows = (spec = base, cohort?: string) => run(compileInsight(spec, cohort))
  const people = (spec: Insight, label: string, series?: string, cohort?: string) =>
    run(compileDrill(spec, label, series, cohort)).map((row) => row.user_id)
  return { add, rows, people }
}

it("keeps observed prefixes distinct, including exits, repeats and journeys longer than five steps", () => {
  const { add, rows, people } = fixture()
  add("a", ["A", "unselected", "B", "B", "A", "C", "A"])
  add("b", ["A", "B", "B", "A", "C", "B"])
  add("c", ["A", "B"])
  add("d", ["B", "C"])
  add("e", ["A"])
  add("f", ["A", "B", "C"])
  add("", ["A"])
  const prefix = key("A", "B", "B", "A", "C")
  const results = rows()
  expect(results[0]).toEqual({ label: prefix, value: 2, people: 2 })
  expect(results).toHaveLength(5)
  expect(people(base, prefix)).toEqual(["a", "b"])
  expect(people(base, key("A", "B"))).toEqual(["c"])
  expect(people(base, key("A"))).toEqual(["e"])
  expect(people(base, key("A", "B", "C"))).toEqual(["f"])
  expect(people(base, key("A", "B", "B"))).toEqual([])
})

it("counts repeated sessions separately, scopes session IDs to people, and deduplicates the drill", () => {
  const { add, rows, people } = fixture()
  add("a", ["A", "B"], "s1")
  add("a", ["A", "B"], "s2")
  add("b", ["A", "B"], "s1")
  add("b", ["C"], "s2")
  add("c", ["A"])
  add("c", ["C"], "")
  const session: Insight = { ...base, pathScope: "session" }
  expect(rows(session)).toEqual([
    { label: key("A", "B"), value: 3, people: 2 },
    { label: key("C"), value: 1, people: 1 },
  ])
  expect(people(session, key("A", "B"))).toEqual(["a", "b"])
  expect(people(base, key("A", "B", "A", "B"))).toEqual(["a"])
  expect(people({ ...base, pathScope: "person" }, key("A", "C"))).toEqual(["c"])
})

it("takes the first matching breakdown after time, dashboard, visual and cohort restrictions", () => {
  const { add, rows, people } = fixture()
  const spec: Insight = {
    ...base,
    breakdown: "plan",
    secondBreakdown: "platform",
    dashboardFilters: [{ property: "region", value: "US" }],
    filters: [{ property: "approved", value: "true" }],
  }
  const free = { plan: "Free", platform: "web", approved: true, region: "US" }
  const plus = { ...free, plan: "Plus" }
  add("a", ["C"], undefined, plus, asOf - 86400000)
  add("a", ["C"], undefined, { ...plus, region: "CA" })
  add("a", ["A"], undefined, free)
  add("a", ["C"], undefined, { ...plus, approved: false })
  add("a", ["B"], undefined, plus)
  add("a", ["C"], undefined, plus, asOf + 1)
  add("b", ["A", "B"], undefined, plus)
  add("c", ["A", "B"], undefined, free)
  const cohort = "SELECT 'a' AS user_id UNION ALL SELECT 'b'"
  const label = key("A", "B")
  expect(rows(spec, cohort)).toEqual([
    { label, series: "Free · web", value: 1, people: 1 },
    { label, series: "Plus · web", value: 1, people: 1 },
  ])
  expect(people(spec, label, "Free · web", cohort)).toEqual(["a"])
  expect(people(spec, label, "Plus · web", cohort)).toEqual(["b"])
  expect(people(spec, label, "Free · web")).toEqual(["a", "c"])
})

it("round trips unambiguous JSON drill keys for arrows, quotes, slashes and maximum-length names", () => {
  const { add, rows, people } = fixture()
  const escaped = String.raw`"O'Brien"\C`
  const long = '"'.repeat(160)
  const spec = { ...base, events: ["A → B", "A", "B → C", "C", escaped, long] }
  add("a", ["A → B", "C", escaped])
  add("b", ["A", "B → C", escaped])
  add("c", Array(5).fill(long))
  const expected = [key("A → B", "C", escaped), key("A", "B → C", escaped), key(...Array(5).fill(long))]
  expect(
    rows(spec)
      .map((row) => row.label)
      .sort(),
  ).toEqual([...expected].sort())
  expect(expected.map((label) => people(spec, label))).toEqual([["a"], ["b"], ["c"]])
  expect(() => compileDrill(spec, expected[2] + "x")).toThrow()
  expect(() => compileDrill(spec, "x; SELECT")).toThrow()
})

it("resolves timestamp ties like pairs, defaults to pairs, and rejects incompatible views", () => {
  const { add, rows } = fixture()
  add("a", ["B", "A"], undefined, {}, asOf)
  expect(rows()).toEqual([{ label: key("A", "B"), value: 1, people: 1 }])
  const { pathView, ...implicit } = base
  expect(rows(implicit)).toEqual(rows({ ...base, pathView: "pairs" }))
  expect(rows(implicit)[0]).toMatchObject({ source: "A", target: "B" })
  expect(() => compileInsight({ ...base, pathView: "other" } as never)).toThrow(/pairs or journeys/)
  expect(() => compileInsight({ ...base, kind: "trend" })).toThrow(/pairs or journeys/)
  expect(() => compileInsight({ ...base, kind: "funnel", pathView: "pairs" })).toThrow(/pairs or journeys/)
})
