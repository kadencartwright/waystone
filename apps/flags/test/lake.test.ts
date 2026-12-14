import * as Effect from "effect/Effect"
import { basinLayer, type BasinSql } from "../src/worker/basinSql.ts"
import { readFileSync } from "node:fs"
import { local } from "../scripts/local.ts"
import { scheduledDatasets } from "../src/worker/listenerRun.ts"
import { table } from "@waystone/protocol/testing/lake"
import { eventFields, identityFields } from "@waystone/protocol/contract"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { Lake, lakes, type LakeRecord, type Page } from "../src/worker/lake.ts"
import type { QuerySpec } from "@waystone/core/studio"

const source = {
  kind: "cursor",
  everyMinutes: 15,
  key: "id",
  url: "https://upstream.invalid/page",
  columns: { id: "TEXT", user_id: "TEXT", amount: "INTEGER" },
}
const spec: QuerySpec = {
  name: "sales",
  title: "Total",
  chart: "table",
  ttlSeconds: 60,
  engine: "basin",
  sql: "SELECT COUNT(DISTINCT user_id) AS value FROM orders WHERE amount>=:minimum",
  params: { minimum: "number" },
}
const registry = {
  warehouse: "a".repeat(32) + "_bucket",
  token: "sensitive",
  datasets: {
    orders: source,
    buyers: {
      kind: "model",
      inputs: ["orders"],
      everyMinutes: 15,
      key: "user_id",
      columns: { user_id: "TEXT" },
      sql: "SELECT DISTINCT user_id FROM orders WHERE amount>0",
    },
  },
  reports: {
    sales: { ...spec, inputs: ["orders"] },
    purchased: { sql: "SELECT user_id FROM buyers", inputs: ["buyers"], params: {} },
  },
}
const env = "live"
const config = lakes(JSON.stringify({ live: registry })).get(env)!
const databases: DatabaseSync[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const db of databases.splice(0)) db.close()
})

// Run emitted SQL against an independent table. Only the Basin JSON functions
// are adapted. Stream visibility is controlled independently of send success.
function fixture(pull: (url: URL) => Page, index?: DurableObjectNamespace) {
  const kv = new Map<string, unknown>()
  const state = {
    get: <T>(k: string) => structuredClone(kv.get(k)) as T | undefined,
    put: (k: string, v: unknown) => {
      kv.set(k, structuredClone(v))
    },
    delete: (k: string) => kv.delete(k),
  }
  const db = new DatabaseSync(":memory:")
  databases.push(db)
  db.exec(
    "ATTACH DATABASE ':memory:' AS waymark; CREATE TABLE waymark.datasets(project_id,dataset,generation,ordinal,row_key,payload_json,deleted)",
  )
  for (const suffix of ["str", "int", "float"])
    db.function("json_get_" + suffix, (json, key) => JSON.parse(String(json))[String(key)])
  const insert = db.prepare("INSERT INTO waymark.datasets VALUES(?,?,?,?,?,?,?)")
  const staged: LakeRecord[] = []
  function commit() {
    for (const r of staged.splice(0))
      insert.run(
        r.project_id,
        r.dataset,
        r.generation,
        r.ordinal,
        r.row_key,
        r.payload_json,
        Number(r.deleted),
      )
  }
  let fail = false
  const stream = {
    send: async (records: LakeRecord[]) => {
      staged.push(...records)
      if (fail) throw Error("Lost acknowledgement")
    },
  }
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === "upstream.invalid" || url.hostname === "exports.invalid")
      return Response.json(pull(url))
    const sql = JSON.parse(String(init.body)).query
    return Response.json({ success: true, result: { rows: db.prepare(sql).all() } })
  })
  const run = <A>(program: Effect.Effect<A, Error, BasinSql>) =>
    Effect.runPromise(program.pipe(Effect.provide(basinLayer())))
  const open = () => {
    const lake = new Lake(state as unknown as SyncKvStorage, { DATASETS: stream, LISTENER_INDEX: index })
    return {
      step: (...args: Parameters<Lake["step"]>) => run(lake.step(...args)),
      query: (...args: Parameters<Lake["query"]>) => run(lake.query(...args)),
      info: lake.info.bind(lake),
      pin: lake.pin.bind(lake),
      invalidate: lake.invalidate.bind(lake),
    }
  }
  const query = (lake: ReturnType<typeof open>) =>
    lake.query(env, config, spec, 1, { minimum: 1 }, lake.pin(config, spec), false)
  return {
    db,
    open,
    query,
    commit,
    staged,
    fail: (value: boolean) => {
      fail = value
    },
  }
}
const order = (id: string, amount = 2) => ({ id, user_id: id, amount })

it("resumes after a restart beyond 10,000 rows and waits for the last Iceberg ordinal", async () => {
  let requests = 0
  const f = fixture((url) => {
    requests++
    const page = Number(url.searchParams.get("cursor") ?? 0)
    if (page) expect(url.searchParams.get("snapshot")).toBe("cutoff")
    return {
      snapshot: "cutoff",
      next: page < 16 ? String(page + 1) : null,
      rows: Array.from({ length: 700 }, (_, i) => order(String(page * 700 + i))),
    }
  })
  const lake = f.open()
  expect(await lake.step(env, config, "orders")).toBe("staging")
  f.commit()
  const reopened = f.open()
  expect(await reopened.step(env, config, "orders")).toBe("verifying")
  const tail = f.staged.pop()!
  f.commit()
  await expect(f.query(reopened)).rejects.toThrow("Awaiting")
  expect(await reopened.step(env, config, "orders")).toBe("verifying")
  f.staged.push(tail)
  f.commit()
  expect(await reopened.step(env, config, "orders")).toBe("ready")
  expect(requests).toBe(17)
  expect((await f.query(reopened)).rows).toEqual([{ value: 11900 }])
  const interactive: QuerySpec = { ...spec, engine: "iceberg", name: "custom" }
  const pin = reopened.pin(config, interactive)
  expect((await reopened.query(env, config, interactive, 1, { minimum: 1 }, pin, false)).rows).toEqual([
    { value: 11900 },
  ])
  const moved = { ...config, warehouse: "b".repeat(32) + "_bucket" }
  await expect(reopened.query(env, moved, interactive, 1, { minimum: 1 }, pin, false)).rejects.toThrow(
    "definition changed",
  )
  expect((await f.query(reopened)).cached).toBe(true)
  expect(await reopened.step(env, config, "buyers")).toBe("verifying")
  f.commit()
  expect(await reopened.step(env, config, "buyers")).toBe("ready")
  const q: QuerySpec = { ...spec, name: "purchased", params: {}, sql: registry.reports.purchased.sql }
  expect((await reopened.query(env, config, q, 1, {}, reopened.pin(config, q), false)).truncated).toBe(true)
})

it("replays an identical page after lost acknowledgement, reconciles tombstones and preserves last good data", async () => {
  let calls = 0
  const f = fixture((url) => {
    if (++calls === 1) return { snapshot: "one", rows: [order("one"), order("two")] }
    expect(url.searchParams.get("since")).toBe("one")
    return {
      snapshot: "two",
      delta: true,
      base: "one",
      rows: [order("one", 0), order("three")],
      deleted: ["two"],
    }
  })
  const lake = f.open()
  await lake.step(env, config, "orders")
  f.commit()
  await lake.step(env, config, "orders")
  expect((await f.query(lake)).rows).toEqual([{ value: 2 }])
  f.fail(true)
  await expect(lake.step(env, config, "orders", true)).rejects.toThrow("Last verified")
  expect(await f.query(lake)).toMatchObject({ cached: true, stale: true, rows: [{ value: 2 }] })
  const reopened = f.open()
  f.fail(false)
  expect(await reopened.step(env, config, "orders")).toBe("verifying")
  expect(f.staged.slice(0, 3)).toEqual(f.staged.slice(3))
  f.commit()
  expect(await reopened.step(env, config, "orders")).toBe("ready")
  expect(calls).toBe(2)
  expect(await f.query(reopened)).toMatchObject({ stale: false, rows: [{ value: 1 }] })
})

it("rejects changed snapshots, unapproved SQL, malformed pages and cyclic models", async () => {
  const f = fixture((url) =>
    url.searchParams.has("cursor")
      ? { snapshot: "changed", rows: [order("b")] }
      : { snapshot: "initial", rows: [order("a")], next: "two" },
  )
  const lake = f.open()
  await expect(lake.step(env, config, "orders")).rejects.toThrow("Inconsistent")
  expect(() => lake.pin(config, { ...spec, sql: "SELECT * FROM waymark.datasets" })).toThrow("approved")
  expect(() =>
    lakes(JSON.stringify({ live: { ...registry, datasets: { buyers: registry.datasets.buyers } } })),
  ).toThrow("registry")
  await expect(f.query(lake)).rejects.toThrow("Awaiting")
  const bad = fixture(() => ({ snapshot: "bad", rows: [{ id: "a" }] }))
  await expect(bad.open().step(env, config, "orders")).rejects.toThrow("schema")
  expect(bad.staged).toHaveLength(0)
})

it("normalizes Series Analytics exports without losing clocks or merging revisions", async () => {
  const { listenerRow } = await import("../src/worker/listenerSources.ts")
  const sql = listenerRow("sql-server-listens", {
    id: 42,
    user_id: "u",
    cms_id: "e",
    created_utc: "2026-10-10 00:00:00",
    progress_percentage: 80,
  })
  expect(sql).toEqual(
    listenerRow("mixpanel-history", {
      insertId: "42",
      userId: "u",
      devoId: "e",
      eventDate: "2026-10-10T00:00:00Z",
      percentage: 80,
    }),
  )
  const row = {
    Id: 42,
    UserId: null,
    CmsId: "e",
    CreatedUtc: "2026-10-10T00:00:00Z",
    ProgressPercentage: 60,
    CreatedUtcExact: "2026-10-10T00:00:00.000009Z",
    ExtractionSequence: "9007199254740993",
    BatchId: "b",
  }
  const latest = listenerRow("r2-observations", row)
  expect(latest.extraction_sequence).toBe("9007199254740993")
  expect(
    listenerRow("r2-observations", { ...row, ExtractionSequence: "9007199254740992" }).observation_id,
  ).not.toBe(latest.observation_id)
  expect(() => listenerRow("r2-observations", { ...row, ExtractionSequence: 2 ** 54 })).toThrow("lossless")
  expect(listenerRow("sanity-content", { _id: "e", title: "Sunrise", series: [{ _ref: "s" }] })).toEqual({
    content_id: "e",
    title: "Sunrise",
    series: '[{"_ref":"s"}]',
  })
})

it("requires a contiguous delta chain and revokes cached generations on erasure or catalog change", async () => {
  let base = "missing"
  const f = fixture((url) =>
    url.searchParams.has("since")
      ? { delta: true, base, snapshot: "new", rows: [] }
      : { snapshot: "first", rows: [order("a")] },
  )
  const lake = f.open()
  await lake.step(env, config, "orders")
  f.commit()
  expect(await lake.step(env, config, "orders")).toBe("ready")
  await f.query(lake)
  await expect(lake.step(env, config, "orders", true)).rejects.toThrow("Inconsistent")
  base = "first"
  expect(await lake.step(env, config, "orders", true)).toBe("ready")
  const changed = { ...config, warehouse: config.warehouse + "b" }
  expect(lake.pin(changed, spec)).not.toBe(lake.pin(config, spec))
  await expect(
    lake.query(env, changed, spec, 1, { minimum: 1 }, lake.pin(changed, spec), false),
  ).rejects.toThrow("compatible")
  lake.invalidate(config)
  await expect(f.query(lake)).rejects.toThrow("Awaiting")
})

it("keeps old keys through 40 incremental model refreshes and falls back after a source reset", async () => {
  let revision = 0
  const f = fixture((url) => {
    const base = url.searchParams.get("since")
    if (!revision) return { snapshot: "0", rows: [order("keep"), order("reject"), order("change")] }
    if (revision === 41) {
      expect(base).toBeNull()
      return { snapshot: "41", rows: [order("replacement")] }
    }
    expect(base).toBe(String(revision - 1))
    return {
      delta: true,
      base: String(revision - 1),
      snapshot: String(revision),
      rows: [order(revision === 1 ? "reject" : "change", revision - 1)],
    }
  })
  const report: QuerySpec = {
    ...spec,
    name: "paid",
    sql: "SELECT id, amount FROM positive ORDER BY id",
    params: {},
  }
  const config = lakes(
    JSON.stringify({
      live: {
        ...registry,
        datasets: {
          orders: source,
          positive: {
            kind: "model",
            inputs: ["orders"],
            incremental: "keyed",
            sql: "SELECT * FROM orders WHERE amount>0",
            key: source.key,
            columns: source.columns,
            pageSize: 1,
            everyMinutes: 15,
          },
        },
        reports: { paid: { ...report, inputs: ["positive"] } },
      },
    }),
  ).get(env)!
  const lake = f.open()
  const read = async () =>
    (await lake.query(env, config, report, 1, {}, lake.pin(config, report), false)).rows
  const finish = async (name: string) => {
    f.commit()
    expect(await f.open().step(env, config, name)).toBe("ready")
  }
  for (; revision <= 41; revision++) {
    expect(await lake.step(env, config, "orders", true, revision === 41)).toBe("verifying")
    await finish("orders")
    expect(await lake.step(env, config, "positive", true)).toBe("verifying")
    if (revision > 0) {
      expect(f.staged).toHaveLength(1)
      expect(f.staged[0].deleted).toBe(revision === 1)
    }
    if (revision === 1) expect((await read()).map((r) => r.id)).toContain("reject")
    await finish("positive")
    if (revision === 40)
      expect(await read()).toEqual([
        { id: "change", amount: 39 },
        { id: "keep", amount: 2 },
      ])
  }
  expect(await read()).toEqual([{ id: "replacement", amount: 2 }])
})

const example = () => JSON.parse(readFileSync("examples/listener-lake.json", "utf8")).staging

it("schedules one matched group, rejecting incomplete sources and mismatched cadences", () => {
  const registry = example()
  expect(scheduledDatasets(lakes(JSON.stringify({ live: registry })).get(env)!)).toEqual(["listens"])
  registry.datasets.content.everyMinutes = 30
  expect(() => lakes(JSON.stringify({ live: registry }))).toThrow()
  registry.datasets.content.everyMinutes = 15
  registry.datasets.history.profile = "sql-server-listens"
  expect(() => lakes(JSON.stringify({ live: registry }))).toThrow()
})

it("publishes verified listener deltas across a restart, a no-op, partition replacement and a reset", async () => {
  const runtime = await local({ admin: "operator", secret: "secret" })
  try {
    const index = (await runtime.getDurableObjectNamespace(
      "LISTENER_INDEX",
    )) as unknown as DurableObjectNamespace
    const registry = example()
    for (const n of ["blended", "listeners"]) registry.datasets[n].compactAfterRows = 1
    const cfg = lakes(JSON.stringify({ live: registry })).get(env)!
    const now = Date.now()
    const first = { id: "one", user_id: "u", cms_id: "x", created_utc: now, progress_percentage: 40 }
    const old = { ...first, id: "two", created_utc: now - 45 * 86400000 }
    let tick = 1,
      pulls = 0
    const f = fixture((url) => {
      pulls++
      const base = url.searchParams.get("since")
      if (tick === 1 || tick === 5) expect(base).toBeNull()
      else expect(base).toBe(String(tick - 1))
      const page = { snapshot: String(tick), ...(base ? { base, delta: true } : {}) }
      if (url.pathname === "/listens") {
        if (tick === 1) return { ...page, rows: [first, old] }
        if (tick === 3) return { ...page, rows: [{ ...first, user_id: "v" }] }
        if (tick === 4) return { ...page, rows: [], deleted: ["one"] }
      }
      return { ...page, rows: [] }
    }, index)
    let lake = f.open()
    const query = async (name: string) => {
      const report: QuerySpec = {
        name: "listed",
        title: "Listed",
        chart: "table",
        engine: "basin",
        params: {},
        sql: "SELECT listen_id,user_id FROM " + name + " ORDER BY listen_id",
        ttlSeconds: 3600,
      }
      cfg.reports.listed = { ...report, inputs: [name] }
      return lake.query(env, cfg, report, 1, {}, lake.pin(cfg, report), false)
    }
    const advance = async (manual = true, reset = false) => {
      let status = await lake.step(env, cfg, "listeners", manual, reset)
      for (let i = 0; i < 10 && status === "staging"; i++) status = await lake.step(env, cfg, "content")
      return status
    }
    expect(await advance()).toBe("verifying")
    expect(lake.info(cfg).every((d) => !d.updatedAt)).toBe(true)
    f.commit()
    expect(await advance()).toBe("ready")
    expect((await query("listeners")).rows).toEqual([{ listen_id: "one", user_id: "u" }])
    expect((await query("blended")).rows).toHaveLength(2)
    expect(await advance(false)).toBe("ready")
    expect(pulls).toBe(4)
    tick++
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 15 * 60_000 + 1000)
    expect(await advance(false)).toBe("ready")
    expect(pulls).toBe(8)
    expect(f.staged).toHaveLength(0)
    expect(await query("listeners")).toMatchObject({ cached: true, stale: false, dataAt: Date.now() })
    clock.mockRestore()
    tick++
    f.fail(true)
    await expect(advance()).rejects.toThrow(/paused/)
    expect(lake.info(cfg).every((d) => d.status === "failed")).toBe(true)
    f.fail(false)
    lake = f.open()
    expect(await advance()).toBe("verifying")
    expect(f.staged[0]).toEqual(f.staged[1])
    expect(
      f.staged
        .filter((r) => r.dataset === "listeners")
        .map((r) => r.deleted)
        .sort(),
    ).toEqual([false, true])
    expect(await query("listeners")).toMatchObject({ stale: true, rows: [{ user_id: "u" }] })
    f.commit()
    expect(await advance()).toBe("ready")
    expect(await query("listeners")).toMatchObject({ stale: false, cached: false, rows: [{ user_id: "v" }] })
    tick++
    expect(await advance()).toBe("verifying")
    f.commit()
    expect(await advance()).toBe("ready")
    expect(lake.info(cfg).find((d) => d.name === "listeners")).toMatchObject({
      compacted: 1,
      mode: "incremental",
    })
    expect((await query("listeners")).rows).toEqual([])
    expect((await query("blended")).rows).toEqual([{ listen_id: "two", user_id: "u" }])
    tick++
    expect(await advance(true, true)).toBe("ready")
    expect((await query("blended")).rows).toEqual([])
    expect(lake.info(cfg).every((d) => d.mode === "full")).toBe(true)
  } finally {
    vi.restoreAllMocks()
    await runtime.dispose()
  }
}, 30000)

it("joins committed history to the verified dataset in the same project, including inside CTEs", async () => {
  const f = fixture(() => ({ snapshot: "1", rows: [order("buyer")] }))
  const lake = f.open()
  await lake.step(env, config, "orders")
  f.commit()
  await lake.step(env, config, "orders")
  const write = table(f.db, "events", eventFields)
  table(f.db, "identities", identityFields)
  const row = {
    project_id: env,
    source: "sdk",
    subject: "s",
    uuid: "a",
    event: "Viewed",
    distinct_id: "buyer",
    person_id: "buyer",
    is_identified: true,
    session_id: "",
    device_id: "",
    occurred_at_ms: 1,
    received_at_ms: 2,
    ingest_version: 1,
    properties_json: "{}",
    identity_status: "identified",
  }
  write(row)
  write({ ...row, project_id: "foreign", uuid: "b" })
  write({ ...row, ingest_version: 2 })
  f.db.exec(
    "INSERT INTO waymark.datasets SELECT 'foreign',dataset,generation,ordinal+1,row_key,payload_json,1 FROM waymark.datasets",
  )
  const q: QuerySpec = {
    ...spec,
    engine: "iceberg",
    params: { event: "text", minimum: "number" },
    sql: `
    WITH eligible AS (SELECT user_id FROM "events" WHERE event = :event)
    SELECT e.user_id, SUM(o.amount) AS total FROM eligible e JOIN orders o ON o.user_id=e.user_id
    GROUP BY e.user_id HAVING COUNT(*) >= :minimum ORDER BY total DESC`,
  }
  const query = (event: string) =>
    lake.query(env, config, q, 1, { event, minimum: 1 }, lake.pin(config, q), false)
  expect(await query("Viewed")).toMatchObject({
    rows: [{ user_id: "buyer", total: 2 }],
    dataAt: 0,
    stale: false,
  })
  expect((await query("x' OR true --")).rows).toEqual([])
  await expect(query("bad\\value")).rejects.toThrow("Backslashes")
  const changed = {
    ...config,
    datasets: { ...config.datasets, orders: { ...config.datasets.orders, everyMinutes: 30 } },
  }
  await expect(
    lake.query(env, changed, q, 1, { event: "Viewed", minimum: 1 }, lake.pin(config, q), false),
  ).rejects.toThrow("definition changed")
  const pending: QuerySpec = { ...q, params: {}, sql: "SELECT * FROM buyers" }
  await expect(lake.query(env, config, pending, 0, {}, undefined, true)).rejects.toThrow("Awaiting")
})
