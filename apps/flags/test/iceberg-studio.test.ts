import { Response } from "miniflare"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import type { QuerySpec, Result, StudioCatalog } from "@waystone/core/studio"

const owner: string = crypto.randomUUID()
const token = crypto.randomUUID()
const account = "a".repeat(32)
const warehouse = account + "_history"
const config = { warehouse, token, datasets: {}, reports: {} }
// Questions about which events repeat and active denials are kept apart from reports.
const marks: string[] = []
const denialProbes: string[] = []
let mockDenials: Record<string, Record<string, unknown>[]> = {}
const mark = 1_700_000_000_000
const sent: { url: string; authorized: boolean; warehouse: string; query: string }[] = []
let origin: string
let runtime: Awaited<ReturnType<typeof local>>

beforeAll(async () => {
  runtime = await local({
    admin: owner,
    secret: crypto.randomUUID(),
    lake: JSON.stringify({ live: config, team: config, offline: config, pending: config, warm: config }),
    outboundService: {
      type: "fetcher",
      handler: async (request) => {
        const { query, warehouse } = (await request.json()) as { query: string; warehouse: string }
        if (query.includes("MAX(through_ms)")) {
          marks.push(query)
          if (query.includes("'offline'")) return new Response("no such table", { status: 400 })
          const through = query.includes("'live'") ? mark : null
          return Response.json({ success: true, result: { rows: [{ through }] } })
        }
        if (query.includes("FROM waymark.denials") && query.includes("LIMIT 65")) {
          denialProbes.push(query)
          if (query.includes("'offline'")) return new Response("no such table", { status: 400 })
          const match = /project_id='([^']+)'/.exec(query)
          const rows = (match && mockDenials[match[1]]) || []
          return Response.json({ success: true, result: { rows } })
        }
        sent.push({
          url: request.url,
          authorized: request.headers.get("authorization") === "Bearer " + token,
          warehouse,
          query,
        })
        if (query.includes("'offline'")) return new Response("private diagnostics " + token, { status: 503 })
        const label = query.includes("'O''Brien'") ? "O'Brien" : "Play"
        return Response.json({ success: true, result: { rows: [{ label, value: 12031 }] } })
      },
    },
  })
  origin = (await runtime.ready).origin
})
beforeEach(() => {
  sent.length = 0
  marks.length = 0
  denialProbes.length = 0
  mockDenials = {}
})
afterAll(async () => runtime?.dispose())

async function call<T = Result>(env: string, body?: unknown, status = 200, bearer = owner, path = "studio") {
  const response = await fetch(origin + "/v1/" + env + "/" + path, {
    method: !body ? "GET" : path === "members" ? "PUT" : "POST",
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  expect(text).not.toContain(token)
  expect(text).not.toContain(warehouse)
  expect(response.status, text).toBe(status)
  return JSON.parse(text) as T
}

// This is the SQL supplied by the editor for a new query.
const query: QuerySpec = {
  name: "counts",
  title: "Event counts",
  chart: "table",
  engine: "iceberg",
  ttlSeconds: 300,
  params: {},
  sql: "SELECT event AS label, count(*) AS value\nFROM events\nGROUP BY event\nORDER BY value DESC",
}
const filtered: QuerySpec = {
  ...query,
  params: { action: "text" },
  sql: query.sql.replace("FROM events", "FROM events WHERE event = :action"),
}
const values = { action: "O'Brien" }
const preview = { op: "preview", query, values: {} }

it("queries the full configured project through Basin without a dataset, report or snapshot", async () => {
  const catalog = await call<StudioCatalog>("live")
  expect(catalog.iceberg?.map((t) => t.name)).toEqual(["events", "identities", "facts"])
  expect(catalog.lakeReports).toEqual([])
  expect(await call("live", preview)).toMatchObject({
    rows: [{ label: "Play", value: 12031 }],
    dataAt: 0,
    cached: false,
    truncated: false,
  })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({
    url: "https://api.sql.cloudflarestorage.com/api/v1/accounts/" + account + "/basin-sql/query/history",
    authorized: true,
    warehouse,
  })
  const sql = sent[0].query
  expect(sql).toContain("waymark.events")
  // Count-only query with no denials skips links, identities and denials.
  expect(sql).not.toContain("waymark.links")
  expect(sql).not.toContain("waymark.identities")
  expect(sql).not.toContain("waymark.denials")
  expect(marks).toEqual([
    "SELECT MAX(through_ms) AS through FROM waymark.repeats WHERE project_id='live' AND kind='mark'",
  ])
  expect(denialProbes).toHaveLength(1)
  expect(sql).toContain(`__ingest_ts <= to_timestamp_millis(${mark})`)
  expect(sql).not.toContain("person_properties_json")
  expect(sql).not.toMatch(/waymark\.(?:facts|datasets)|occurred_at_ms\s*(?:<|>)/)
  expect(sql.match(/\bLIMIT\s+\d+/gi)).toEqual(["LIMIT 1001"])
  expect(sql).toMatch(/GROUP BY "event" ORDER BY "value" DESC/)
})

it("rejects missing connections, unknown engines and invalid parameters before transport", async () => {
  expect((await call<StudioCatalog>("unconfigured")).iceberg).toBeUndefined()
  for (const op of ["preview", "save"]) {
    const action = { op, query, values: {}, expected: 0 }
    await call("unconfigured", action, 503)
    await call("live", { ...action, query: { ...query, engine: "typo" } }, 400)
    await call("live", { ...action, query: { ...query, engine: "basin" } }, 403)
  }
  await call("live", { ...preview, query: filtered, values: { action: 42 } }, 400)
  expect(sent).toHaveLength(0)
})

it("persists the Iceberg engine, caches by bound value and keeps endpoint keys pinned to a version", async () => {
  const ref = { name: "counts", version: 1 }
  await call("live", { op: "save", expected: 0, query: filtered })
  expect((await call<StudioCatalog>("live")).queries).toContainEqual(
    expect.objectContaining({
      ...ref,
      engine: "iceberg",
      sql: filtered.sql,
      params: filtered.params,
    }),
  )
  const read = { op: "run", ...ref, values }
  const rows = [{ label: "O'Brien", value: 12031 }]
  expect(await call("live", read)).toMatchObject({ rows, cached: false, version: 1 })
  expect(sent[0].query).toContain("'O''Brien'")
  expect(sent[0].query).not.toContain(":action")
  expect(await call("live", read)).toMatchObject({ rows, cached: true })
  expect(sent).toHaveLength(1)
  expect(await call("live", { ...read, values: { action: "Play" } })).toMatchObject({
    rows: [{ label: "Play", value: 12031 }],
    cached: false,
  })
  expect(sent).toHaveLength(2)
  const { key } = await call<{ key: string }>("live", { op: "key", ...ref })
  await call("live", { op: "save", expected: 1, query })
  const endpoint = "queries/counts"
  const request = { version: 1, values, refresh: true }
  expect(await call("live", request, 200, key, endpoint)).toMatchObject({ rows, cached: false, version: 1 })
  expect(sent[2].query).toEqual(sent[0].query)
  await call("live", { ...request, version: 2 }, 401, key, endpoint)
  await call("team", request, 401, key, endpoint)
  await call("live", { op: "revoke", ...ref })
  await call("live", request, 401, key, endpoint)
  expect(sent).toHaveLength(3)
})

it("only grants a viewer the pinned dashboard result, keeping SQL and bound values private", async () => {
  const { token: viewer } = await call<{ token: string }>(
    "team",
    { name: "Reader", role: "viewer" },
    201,
    owner,
    "members",
  )
  const save = { op: "save", expected: 0, query: filtered }
  const tile = { name: filtered.name, version: 1, values, chart: "table" }
  await call("team", save)
  await call("team", {
    op: "dashboard",
    expected: 0,
    dashboard: { name: "usage", title: "Usage", tiles: [tile] },
  })
  const catalog = await call<StudioCatalog>("team", undefined, 200, viewer)
  expect(catalog.iceberg).toBeUndefined()
  expect(catalog.queries).toEqual([])
  expect(catalog.dashboards[0].tiles[0].values).toEqual({})
  expect(JSON.stringify(catalog)).not.toContain(values.action)
  for (const task of [preview, save, { op: "run", ...tile }, { op: "key", ...tile }])
    await call("team", task, 403, viewer)
  expect(sent).toHaveLength(0)
  const read = { op: "tile", dashboard: "usage", version: 1, index: 0, values: { action: "Play" } }
  expect((await call("team", read, 200, viewer)).rows).toEqual([{ label: "O'Brien", value: 12031 }])
  expect(sent[0].query).toContain("'team'")
  expect(sent[0].query).toContain("'O''Brien'")
})

it("reports a failed upstream read without falling back to the local events projection", async () => {
  const localPreview = { ...preview, query: { ...query, engine: undefined } }
  expect((await call("offline", localPreview)).rows).toEqual([])
  expect(sent).toHaveLength(0)
  const result = await call<{ error: string }>("offline", preview, 502)
  expect(result.error).not.toContain("private diagnostics")
  expect(sent).toHaveLength(1)
  // The report itself was still tried, failing closed to full dedupe and denials.
  expect(marks).toHaveLength(1)
  expect(denialProbes).toHaveLength(1)
  expect(sent[0].query).not.toContain("waymark.repeats")
  expect(sent[0].query).toContain("waymark.denials")
})

it("asks how far the list goes once, and only for reports on events", async () => {
  const fresh = (sql: string) => ({ ...preview, query: { ...query, sql } })
  await call("pending", fresh("SELECT count(*) AS n FROM identities"))
  expect(marks).toHaveLength(0)
  for (let i = 0; i < 2; i++) await call("pending", fresh("SELECT count(*) AS n FROM events"))
  expect(marks).toHaveLength(1)
  expect(sent).toHaveLength(3)
  // Nothing is listed yet, so every event is compared.
  expect(sent[2].query).not.toContain("waymark.repeats")
})

it("blocks both cached and fresh Iceberg reads during a pending historical erasure", async () => {
  await call("pending", { op: "save", expected: 0, query })
  const read = { op: "run", name: query.name, version: 1, values: {} }
  expect((await call("pending", read)).cached).toBe(false)
  expect((await call("pending", read)).cached).toBe(true)
  const db = await runtime.getD1Database("DB")
  await db.prepare("INSERT INTO erasures(env,subject,scope) VALUES('pending','legacy','historical')").run()
  await call("pending", read, 409)
  await call("pending", preview, 409)
  expect(sent).toHaveLength(1)
})

it("keeps the members and count for a SQL metric on Iceberg", async () => {
  const metric = {
    kind: "sql",
    engine: "iceberg",
    key: "purchasers",
    title: "Purchasers",
    sql: "SELECT user_id FROM events WHERE event='Purchase'",
  }
  const task = { op: "defineMetric", expected: 0, metric }
  await call("unconfigured", task, 503)
  await call("live", { ...task, metric: { ...metric, report: "both" } }, 400)
  await call("live", { ...task, metric: { ...metric, engine: "typo" } }, 400)
  await call("live", task)
  const { queries, cohorts } = await call<StudioCatalog>("live")
  for (const name of ["metric_purchasers", "members_purchasers"]) {
    expect(queries.find((q) => q.name === name)?.engine).toBe("iceberg")
    await call("live", { op: "run", name, version: 1, values: {} })
  }
  expect(cohorts).not.toContain("members_purchasers@1")
  expect(sent).toHaveLength(2)
  for (const { query } of sent) {
    expect(query).toContain("waymark.events")
    expect(query).toContain("waymark.links")
    expect(query).toContain("'Purchase'")
  }
})

it("inlines small denial snapshots, clears cache on opt-out, and pre-warms pinned dashboards", async () => {
  // Small denial snapshot is inlined into SQL without scanning waymark.denials.
  mockDenials.warm = [{ distinct_id: "erased-1", reason: "erasure", at_ms: 100, until_ms: null }]
  const shortQuery: QuerySpec = { ...query, name: "pinned_counts", ttlSeconds: 1 }
  await call("warm", { op: "save", expected: 0, query: shortQuery })
  await call("warm", {
    op: "dashboard",
    expected: 0,
    dashboard: {
      name: "exec",
      title: "Executive",
      pinned: true,
      tiles: [{ name: shortQuery.name, version: 1, values: {}, chart: "table" }],
    },
  })
  // Scheduled warm fills the persistent SQLite cache before any viewer opens the board.
  const stub = await runtime.getDurableObjectNamespace("STUDIO")
  const response = await stub
    .get(stub.idFromName("warm"))
    .fetch("https://studio.invalid/", {
      method: "POST",
      headers: { "x-waystone-project": "warm", "Content-Type": "application/json" },
      body: JSON.stringify({ op: "warmLake" }),
    })
  expect(await response.json()).toEqual({ warmed: 1 })
  expect(sent).toHaveLength(1)
  expect(sent[0].query).toContain("'erased-1'")
  expect(sent[0].query).not.toContain("waymark.denials")
  expect(sent[0].query).toContain("waymark.links")

  // Opening the tile hits the warmed persistent cache with zero Basin SQL calls.
  const tileRead = { op: "tile", dashboard: "exec", version: 1, index: 0 }
  expect(await call("warm", tileRead)).toMatchObject({
    rows: [{ label: "Play", value: 12031 }],
    cached: true,
    stale: false,
  })
  expect(sent).toHaveLength(1)

  // After TTL expires (within SWR window), the tile returns stale immediately.
  await new Promise((resolve) => setTimeout(resolve, 1100))
  expect(await call("warm", tileRead)).toMatchObject({
    rows: [{ label: "Play", value: 12031 }],
    cached: true,
    stale: true,
  })
  expect(sent).toHaveLength(1)

  // Consent opt-out clears cached ingestion results immediately.
  const { key: sdkKey } = await call<{ key: string }>("warm", undefined, 200, owner, "key")
  await call("warm", { id: "user-opt-out", allowEvents: false }, 200, sdkKey, "consent")
  expect(await call("warm", { op: "run", name: shortQuery.name, version: 1, values: {} })).toMatchObject({
    cached: false,
  })
  expect(sent).toHaveLength(2)
})
