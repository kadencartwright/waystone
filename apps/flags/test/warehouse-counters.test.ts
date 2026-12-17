import { afterAll, beforeAll, expect, it } from "vitest"
import { erase, event, fact, measureCounters, meteredWarehouse } from "../scripts/benchmark-counters.ts"

let runtime: Awaited<ReturnType<typeof meteredWarehouse>>
beforeAll(async () => {
  runtime = await meteredWarehouse()
})
afterAll(async () => runtime?.dispose())

it("bounds projection and cleanup reads independently of retained history, with a periodic repair", async () => {
  const { empty, loaded, cleanup, audit, restart } = await measureCounters(runtime)
  expect(loaded.reads).toBeLessThan(100)
  expect(loaded.reads).toBeLessThanOrEqual(empty.reads + 10)
  expect(loaded.writes).toBeGreaterThan(140)
  expect(cleanup.reads).toBeLessThan(100)
  expect(audit.reads).toBeGreaterThanOrEqual(2940)
  expect(restart.reads).toBeLessThan(100)
})

it("handles retries, source-qualified UUIDs, cascades, expiration and privacy suppression", async () => {
  const { call, counts } = runtime.fixture("correctness")
  const entries = [
    event("user"),
    { ...event("user"), source: "browser" },
    event("old"),
    fact("user"),
    fact("old"),
    fact("unit"),
    fact("other"),
  ]
  await call({ op: "project", entries, through: 5 })
  await call({ op: "project", entries, through: 5 }, { restart: true })
  expect(await counts()).toEqual({ events: 3, experiment_facts: 4 })
  await call({ op: "project", entries: [] }, { expire: true })
  expect(await counts()).toEqual({ events: 2, experiment_facts: 3 })
  await call(erase)
  await call(erase)
  await call({ op: "project", entries: [event("user"), fact("user")] })
  expect(await counts()).toEqual({ events: 0, experiment_facts: 1 })
})

it("rolls back an interrupted projection including the checkpoint and row counts", async () => {
  const { call, counts } = runtime.fixture("rollback")
  await call({ op: "project", entries: [event("seed")], through: 1 })
  await call(
    {
      op: "project",
      entries: [fact("next"), event("next"), { ...event("invalid"), properties: null }],
      through: 4,
    },
    { status: 400 },
  )
  expect(await counts()).toEqual({ events: 1, experiment_facts: 0 })
  const query = {
    name: "n",
    title: "Rows",
    params: {},
    chart: "number",
    ttlSeconds: 0,
    sql: "SELECT count(*) AS n FROM events",
  }
  const { result } = await call({ op: "preview", query, values: {} })
  expect(result).toMatchObject({ rows: [{ n: 1 }], projected: 1 })
})

const eventColumns = {
  uuid: "TEXT",
  source: "TEXT",
  user_id: "TEXT",
  event: "TEXT",
  timestamp: "INTEGER",
  properties: "TEXT",
  session_id: "TEXT",
}

it("updates existing lake rows and invalidates cached results on net-zero changes", async () => {
  const { call, counts } = runtime.fixture("lake")
  const source = { name: "events", kind: "lake-events", everyMinutes: 15 }
  const timestamp = Date.now()
  const lake = async (user_id: string) => {
    const { result } = await call({ op: "begin", source, manual: true })
    const row = {
      uuid: "event",
      source: "server",
      user_id,
      event: "Play",
      timestamp,
      properties: "{}",
      session_id: null,
    }
    return call({ op: "replace", source, token: result.token, columns: eventColumns, rows: [row, row] })
  }
  await lake("old")
  expect((await lake("old")).writes).toBe(0)
  await call({
    op: "save",
    expected: 0,
    query: {
      name: "members",
      title: "Members",
      params: {},
      chart: "table",
      ttlSeconds: 300,
      sql: "SELECT user_id FROM events",
    },
  })
  const read = { op: "run", name: "members", version: 1, values: {} }
  expect((await call(read)).result.rows).toEqual([{ user_id: "old" }])
  expect((await call(read)).result.cached).toBe(true)
  await lake("new")
  expect((await call(read)).result).toMatchObject({ cached: false, rows: [{ user_id: "new" }] })
  const links = { name: "identities", kind: "lake-identities", everyMinutes: 15 }
  const { result } = await call({ op: "begin", source: links, manual: true })
  await call({
    op: "replace",
    source: links,
    token: result.token,
    columns: { distinct_id: "TEXT", user_id: "TEXT" },
    rows: [{ distinct_id: "new", user_id: "account" }],
  })
  expect((await call(read)).result.rows).toEqual([{ user_id: "account" }])
  expect(await counts()).toEqual({ events: 1, experiment_facts: 0, identities: 1 })
})

it("finds retained lake aliases and updates mirrored source counts once on erasure", async () => {
  const { call, counts } = runtime.fixture("erasure")
  const mirror = async (name: string, kind: string, columns: object, rows: object[]) => {
    const source = { name, kind, everyMinutes: 15 }
    const { result } = await call({ op: "begin", source, manual: true })
    await call({ op: "replace", source, token: result.token, columns, rows })
    return source
  }
  const sources = [
    await mirror(
      "events",
      "lake-events",
      eventColumns,
      Array.from({ length: 501 }, (_, i) => ({
        uuid: String(i),
        source: "browser",
        user_id: "person-" + i,
        event: "$identify",
        timestamp: Date.now(),
        properties: JSON.stringify({ $anon_distinct_id: i ? "anon-" + i : "user" }),
        session_id: null,
      })),
    ),
    await mirror("identities", "lake-identities", { distinct_id: "TEXT", user_id: "TEXT" }, [
      { distinct_id: "anon", user_id: "user" },
      { distinct_id: "other", user_id: "person" },
    ]),
    await mirror("facts", "lake-facts", { subject: "TEXT" }, [{ subject: "user" }, { subject: "other" }]),
  ]
  expect(await counts()).toEqual({ events: 501, experiment_facts: 0, identities: 2, facts: 2 })
  expect((await call({ ...erase, sources })).reads).toBeLessThan(100)
  await call({ ...erase, sources })
  expect(await counts()).toEqual({ events: 500, experiment_facts: 0, identities: 1, facts: 1 })
})
