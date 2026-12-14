import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { Lake, lakes, type LakeRecord, type Page } from "../src/worker/lake.ts"
import type { QuerySpec } from "../src/core/studio.ts"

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
function fixture(pull: (url: URL) => Page) {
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
    if (url.hostname === "upstream.invalid") return Response.json(pull(url))
    const sql = JSON.parse(String(init.body)).query
    return Response.json({ success: true, result: { rows: db.prepare(sql).all() } })
  })
  const open = () => new Lake(state as unknown as SyncKvStorage, { DATASETS: stream })
  const query = (lake: Lake) =>
    lake.query(env, config, spec, 1, { minimum: 1 }, lake.pin(config, spec), false)
  return {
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
