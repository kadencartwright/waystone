import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { studioDemo } from "../examples/studio.ts"
import type { Row } from "../src/core/studio.ts"
import {
  ListenerIncremental,
  listenerModels,
  listenerPartition,
  type ListenerModel,
} from "../src/worker/listenerIncremental.ts"
import { listenerProfiles, type ListenerProfile } from "../src/worker/listenerSources.ts"

const databases: DatabaseSync[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

const now = Date.parse("2026-11-10T12:00:00Z")
const day = 86_400_000
const profiles: Record<ListenerProfile, string> = {
  "sanity-content": "listener_content",
  "r2-observations": "listener_observations",
  "sql-server-listens": "listener_warehouse",
  "mixpanel-history": "listener_mixpanel",
}
const models = Object.keys(listenerModels) as ListenerModel[]

function setup() {
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  const storage = {
    exec(sql: string, ...args: (string | number | null)[]) {
      const statement = db.prepare(sql)
      if (statement.columns().length) {
        const result = statement.all(...args)
        return Object.assign(result, { toArray: () => result, one: () => result[0] })
      }
      return { rowsWritten: statement.run(...args).changes }
    },
  } as unknown as SqlStorage
  const open = (ns = "main", cold = false, models?: ListenerModel[]) =>
    new ListenerIncremental(storage, ns, cold, models)
  return { db, open }
}

function drain(fn: () => boolean) {
  for (let i = 0; i < 1000; i++) if (fn()) return
  throw Error("Listener batches did not converge")
}

function read(index: ListenerIncremental, model: ListenerModel, full = false, count = 8) {
  const changes = new Map<string, Row | null>()
  for (const part of full ? Array.from({ length: count }, (_, i) => i) : index.partitions(model, count)) {
    let after = ""
    do {
      const { rows, deleted, next } = index.read(model, after, 2, full, { index: part, count })
      for (const [key, row] of [
        ...rows.map((r) => [String(r.row_id), r] as const),
        ...deleted.map((k) => [k, null] as const),
      ]) {
        expect(listenerPartition(key, count)).toBe(part)
        expect(changes.has(key)).toBe(false)
        changes.set(key, row)
      }
      if (next) expect(next > after).toBe(true)
      after = next ?? ""
    } while (after)
  }
  return changes
}

function observation(listen: Row, seq: string) {
  const created_exact = "2026-11-10T18:11:12.000040Z"
  return {
    ...listen,
    created_exact,
    extraction_sequence: seq,
    batch_id: "b",
    observation_id: JSON.stringify([listen.listen_id, created_exact, seq, "b"]),
  }
}

function referenceFixture() {
  const { db, open } = setup()
  let tick = now
  const reference = studioDemo(now)
  for (const [profile, table] of Object.entries(profiles)) {
    const { columns, key } = listenerProfiles[profile as ListenerProfile]
    db.exec(
      `CREATE TABLE ${table} (${Object.entries(columns)
        .map(([k, type]) => k + " " + type)
        .join(",")}, PRIMARY KEY(${key}))`,
    )
  }
  db.exec(`CREATE TABLE clock(ts INTEGER);INSERT INTO clock VALUES(${now})`)
  for (const op of reference)
    if (op.op === "model" && op.name.startsWith("listener_")) {
      const sql = op.sql.replace(
        "unixepoch('now','start of day','-32 days') * 1000",
        "(SELECT ts / 86400000 * 86400000 - 32 * 86400000 FROM clock)",
      )
      db.exec("CREATE VIEW " + op.name + " AS " + sql)
    }
  const published = { blended: new Map<string, Row>(), snapshot: new Map<string, Row>() }
  let generation = 0
  const ingest = (profile: ListenerProfile, rows: Row[], deleted: string[] = [], full = false) => {
    const source = profiles[profile]
    const { columns, key } = listenerProfiles[profile]
    const keys = Object.keys(columns)
    if (full) db.exec("DELETE FROM " + source)
    const insert = db.prepare(`INSERT OR REPLACE INTO ${source} VALUES(${keys.map(() => "?").join(",")})`)
    for (const row of rows) insert.run(...keys.map((k) => row[k]))
    for (const id of deleted) db.prepare("DELETE FROM " + source + " WHERE " + key + "=?").run(id)
    const token = String(++generation)
    const l = open()
    l.ingest(profile, rows, deleted, token, tick)
    drain(() => l.finish(profile, token, full, 2, tick))
  }
  const verify = () => {
    const l = open()
    drain(() => l.refresh(tick, 2))
    const results = { blended: read(l, "blended"), snapshot: read(l, "snapshot") }
    for (const model of models) {
      const m = published[model]
      for (const [k, v] of results[model])
        if (v) m.set(k, v)
        else m.delete(k)
      expect(read(l, model, true)).toEqual(m)
      const fields = Object.keys(listenerModels[model].columns).filter((k) => k !== "row_id")
      const ordered = (rows: Row[]) => rows.map((row) => JSON.stringify(fields.map((k) => row[k]))).sort()
      expect(ordered([...m.values()])).toEqual(
        ordered(db.prepare("SELECT * FROM listener_" + model).all() as Row[]),
      )
      drain(() => l.ack(model, 2))
      expect(l.partitions(model, 8)).toEqual([])
    }
    return results
  }
  for (const [profile, table] of Object.entries(profiles)) {
    const op = reference.find((t) => t.op === "import" && t.name === table)
    if (!op || op.op !== "import") throw Error("Missing listener fixture")
    const rows = op.rows.map((r) =>
      profile === "r2-observations"
        ? {
            ...r,
            observation_id: JSON.stringify([r.listen_id, r.created_exact, r.extraction_sequence, r.batch_id]),
          }
        : r,
    )
    ingest(profile as ListenerProfile, rows, [], true)
  }
  const advance = (ms: number) => {
    tick += ms
    db.prepare("UPDATE clock SET ts=?").run(tick)
  }
  return { db, reference, ingest, verify, advance, published }
}

it("matches the original listener SQL through delta delivery, retries, late edits and expiry", () => {
  const { ingest, verify, advance, published } = referenceFixture()
  verify()
  const base = {
    listen_id: "two",
    user_id: "member-10",
    content_id: "a",
    occurred_ms: now - 4 * day,
    progress: 99,
  }
  const newest = observation(base, "9007199254740993")
  ingest("r2-observations", [newest])
  expect(verify().snapshot.size).toBe(2)
  ingest("r2-observations", [newest])
  expect(verify().blended.size).toBe(0)
  const partial = observation(
    { ...base, content_id: "c", user_id: null, occurred_ms: null, progress: null },
    "9007199254740994",
  )
  ingest("r2-observations", [partial])
  expect([...verify().blended.values()][0]).toMatchObject({ ...base, content_id: "c" })
  ingest("r2-observations", [], [partial.observation_id, newest.observation_id])
  verify()
  ingest("r2-observations", [], [], true)
  expect([...verify().blended.values()]).toContainEqual(
    expect.objectContaining({ listen_id: "two", user_id: "member-7" }),
  )
  // Mixpanel IDs live in a separate namespace even when the upstream id is shared.
  ingest("mixpanel-history", [base])
  verify()
  expect([...published.blended.values()].filter((r) => r.listen_id === "two")).toHaveLength(2)
  ingest("sanity-content", [{ content_id: "a", title: "Revised", series: '["evening"]' }])
  const meta = verify()
  expect(meta.snapshot.size).toBeGreaterThan(2)
  expect(meta.blended.size).toBe(0)
  ingest("sanity-content", [], ["a"])
  verify()
  // A DST transition, ties on progress, multiple listens with one winner, and a null person.
  const at = Date.parse("2026-11-01T04:30:00Z")
  const first = { ...base, listen_id: "late", occurred_ms: at, progress: 2 }
  const best = { ...base, listen_id: "best", occurred_ms: at + 3600000, progress: 45 }
  ingest("sql-server-listens", [
    first,
    best,
    { ...best, listen_id: "other" },
    { ...best, listen_id: "anon", user_id: null },
  ])
  expect([...verify().snapshot.values()]).toContainEqual(
    expect.objectContaining({ day: "2026-10-31", occurred_ms: at, listen_id: "best" }),
  )
  ingest("sql-server-listens", [], ["best", "late"])
  verify()
  advance(32 * day)
  const aged = verify()
  expect(aged.snapshot.size).toBeGreaterThan(0)
  expect(aged.blended.size).toBe(0)
  expect(published.snapshot.size).toBe(0)
})

it("matches all three Series Analytics listener reports after every 15-minute snapshot refresh", () => {
  const { db, reference, ingest, verify, advance } = referenceFixture()
  // Only apply the published changes. A missing tombstone would leave the old
  // person, day or series visible here even if a fresh index read looked right.
  const columns = Object.entries(listenerModels.snapshot.columns)
  db.exec(
    `CREATE TABLE indexed_snapshot (${columns.map(([k, t]) => k + " " + t).join(",")}, PRIMARY KEY(row_id))`,
  )
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO indexed_snapshot VALUES (${columns.map(() => "?").join(",")})`,
  )
  const remove = db.prepare("DELETE FROM indexed_snapshot WHERE row_id=?")
  const reports = reference.flatMap((op) => {
    if (
      op.op !== "save" ||
      !op.query.name.startsWith("series_analytics_") ||
      !op.query.params.series_id ||
      !op.query.sql
    )
      return []
    const sql = op.query.sql.replaceAll("unixepoch('now')", "(SELECT ts / 1000 FROM clock)")
    return [
      {
        name: op.query.name,
        original: db.prepare(sql),
        incremental: db.prepare(sql.replaceAll("listener_snapshot", "indexed_snapshot")),
      },
    ]
  })
  expect(reports.map((r) => r.name).sort()).toEqual([
    "series_analytics_unique_daily_listeners",
    "series_analytics_unique_monthly_listeners",
    "series_analytics_weekly_active_listeners",
  ])
  const first = {
    listen_id: "new",
    user_id: "returning",
    content_id: "a",
    occurred_ms: now - day,
    progress: 70,
  }
  const next = { ...first, listen_id: "repeat", occurred_ms: now - 2 * day, progress: 10 }
  const moved = { ...first, user_id: "corrected", content_id: "c", occurred_ms: now - 4 * day }
  const override = observation({ ...next, content_id: "c" }, "77")
  const source = "sql-server-listens"
  // The last two columns are independently known 31-day distinct counts.
  const scenarios: [string, () => void, number, number][] = [
    ["initial publication", () => {}, 5, 1],
    ["new listener", () => ingest(source, [first]), 6, 1],
    ["same listener on a second day", () => ingest(source, [next]), 6, 1],
    ["duplicate delivery", () => ingest(source, [next]), 6, 1],
    ["correction moves person, series and day", () => ingest(source, [moved]), 6, 2],
    ["R2 takes precedence", () => ingest("r2-observations", [override]), 5, 3],
    ["R2 deletion restores SQL", () => ingest("r2-observations", [], [override.observation_id]), 6, 2],
    [
      "correction merges daily groups",
      () => ingest(source, [{ ...next, listen_id: first.listen_id, progress: 99 }]),
      6,
      1,
    ],
    ["delete the winning listen", () => ingest(source, [], [first.listen_id]), 6, 1],
    [
      "reassign content",
      () => ingest("sanity-content", [{ content_id: "a", title: "Dusk", series: '["evening"]' }]),
      2,
      6,
    ],
    ["remove last listen for a person", () => ingest(source, [], [next.listen_id]), 2, 5],
    ["idle tick", () => {}, 2, 5],
  ]
  for (const [label, mutate, sunrise, evening] of scenarios) {
    advance(15 * 60_000)
    mutate()
    const { snapshot } = verify()
    if (label === "duplicate delivery" || label === "idle tick") expect(snapshot.size, label).toBe(0)
    for (const [key, row] of snapshot) {
      if (row) upsert.run(...columns.map(([k]) => row[k]))
      else remove.run(key)
    }
    for (const [series_id, distinct] of Object.entries({ sunrise, evening, missing: 0, "": 0 })) {
      for (const { name, original, incremental } of reports) {
        const context = `${label} / ${series_id} / ${name}`
        const rows = incremental.all({ series_id })
        expect(rows, context).toEqual(original.all({ series_id }))
        if (name.endsWith("monthly_listeners")) expect(rows, context).toEqual([{ value: distinct }])
        if (distinct === 0) {
          expect(rows.length, context).toBeGreaterThan(0)
          expect(
            rows.every((r) => r.value === 0),
            context,
          ).toBe(true)
        }
      }
    }
  }
})

it("keeps checkpoints durable, drops absent keys in replacement feeds and isolates resets", () => {
  const { open } = setup()
  const profile = "sql-server-listens"
  const rows = Array.from({ length: 18 }, (_, i) => ({
    listen_id: String(i),
    user_id: "x" + i,
    content_id: "a",
    progress: 100,
    occurred_ms: now,
  }))
  const l = open()
  l.ingest(profile, rows, [], "base", now)
  expect(l.finish(profile, "base", true, 3, now)).toBe(true)
  expect(read(open(), "blended", true).size).toBe(18)
  for (const m of models) drain(() => l.ack(m, 2))
  l.ingest(profile, rows.slice(0, 3), [], "new", now)
  expect(l.finish(profile, "new", true, 3, now)).toBe(false)
  drain(() => open().finish(profile, "new", true, 3, now))
  for (const m of models) {
    expect(read(l, m, true).size).toBe(3)
    expect([...read(l, m).values()]).toEqual(Array.from({ length: 15 }, () => null))
  }
  const other = open("other")
  other.ingest(profile, rows, [], "base", now)
  l.reset()
  expect(read(open(), "blended", true).size).toBe(0)
  expect(read(other, "blended", true).size).toBe(18)
  expect(() => l.read("blended", "", 0)).toThrow("batch")
  expect(() => l.partitions("snapshot", 3)).toThrow("partition")
})

it("skips change journals for the cold baseline and distinguishes a null observation from a deletion", () => {
  const { open } = setup()
  const cold = open("main", true)
  const source = { listen_id: "sql", user_id: "user", content_id: "a", occurred_ms: now, progress: 2 }
  cold.ingest("sql-server-listens", [source], [], "base", now)
  cold.ingest("sanity-content", [{ content_id: "a", title: "Episode", series: "[]" }], [], "base", now)
  expect(cold.refresh(now)).toBe(true)
  for (const m of models) {
    expect(cold.partitions(m, 16)).toEqual([])
    expect(read(cold, m, true).size).toBe(1)
  }
  const live = open()
  const blank = { user_id: null, content_id: null, occurred_ms: null, progress: null }
  const a = observation({ ...blank, listen_id: "new" }, "1")
  const b = observation({ ...blank, listen_id: "sql" }, "1")
  // The first no-op delta does not advance the lake generation number.
  expect(live.finish("r2-observations", "first", false, 2, now)).toBe(true)
  live.ingest("r2-observations", [a, b], [], "first", now)
  const current = read(live, "blended")
  expect(current.size).toBe(2)
  for (const row of current.values()) expect(row).toMatchObject(blank)
  expect([...read(live, "snapshot").values()]).toEqual([null])
  for (const m of models) expect(live.ack(m)).toBe(true)
  live.ingest("r2-observations", [], [a.observation_id, b.observation_id], "second", now)
  const changes = read(live, "blended")
  expect(changes.size).toBe(2)
  expect([...changes.values()]).toContain(null)
  expect([...changes.values()]).toContainEqual(expect.objectContaining(source))
})

it("records changes only for requested outputs", () => {
  const { open } = setup()
  for (const model of models) {
    const one = open(model, false, [model])
    one.ingest(
      "sql-server-listens",
      [{ listen_id: "a", user_id: "one", content_id: "x", progress: 4, occurred_ms: now }],
      [],
      "input",
      now,
    )
    expect(one.refresh(now)).toBe(true)
    for (const output of models) expect(read(one, output).size).toBe(output === model ? 1 : 0)
  }
})
