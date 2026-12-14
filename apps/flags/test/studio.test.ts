import { afterAll, beforeAll, expect, it } from "vitest"
import { Response } from "miniflare"
import { local } from "../scripts/local.ts"
import { mac } from "../src/worker/common.ts"
import { createClient, createQueryClient, renderedFlags } from "@waystone/server"
import type { QuerySpec, Values, Result } from "@waystone/core/studio"
import type { Config } from "@waystone/core/types"
import pilot from "@waystone/core/examples/share.json"

const admin = crypto.randomUUID()
let origin: string
let mf: Awaited<ReturnType<typeof local>>
let pulls = 0
beforeAll(async () => {
  mf = await local({
    admin,
    secret: crypto.randomUUID(),
    sources: JSON.stringify({
      links: {
        identities: { kind: "lake-identities", warehouse: "a".repeat(32) + "_my-bucket", token: "test" },
      },
      scheduled: {
        accounts: { kind: "json", url: "https://warehouse.invalid/accounts", columns: { user_id: "TEXT" } },
      },
    }),
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        if (req.method === "POST")
          return Response.json({
            success: true,
            result: {
              rows: [
                { distinct_id: "anon", user_id: "linked", kind: "link", properties: "{}", ingest_version: 5 },
              ],
            },
          })
        pulls++
        return Response.json([{ user_id: "a" }])
      },
    },
  })
  origin = (await mf.ready).origin
})
afterAll(async () => mf?.dispose())
async function call(env: string, route: string, body?: unknown, status = 200, token = admin) {
  const response = await fetch(origin + "/v1/" + env + "/" + route, {
    method: body === undefined ? "GET" : ["members", "config"].includes(route) ? "PUT" : "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
  })
  const data = (await response.json()) as any
  expect(response.status, JSON.stringify(data)).toBe(status)
  return data
}
const studio = (env: string, body?: unknown, status = 200, token = admin) =>
  call(env, "studio", body, status, token)
const query = (sql: string, name = "numbers"): QuerySpec => ({
  name,
  title: "My report",
  ttlSeconds: 300,
  chart: "table",
  params: {},
  sql,
})
const run = (env: string, name: string, values: Values = {}, version = 1): Promise<Result> =>
  studio(env, { op: "run", name, values, version })
const source = (n: number) => ({ op: "import", name: "raw", columns: { n: "INTEGER" }, rows: [{ n }] })
const model = (factor: number, expected = 0) => ({
  op: "model",
  name: "totals",
  sql: "SELECT n*" + factor + " AS total FROM raw",
  expected,
  everyMinutes: 5,
})
const preview = (sql: string) => ({ op: "preview", query: query(sql), values: {} })

it("keeps queries bound to their model versions through replacement, cache expiry and failed materialization", async () => {
  const env = "versions"
  const save = { op: "save", query: query("SELECT total FROM totals"), expected: 0 }
  await studio(env, source(2))
  await studio(env, model(3))
  await studio(env, save)
  expect(await run(env, "numbers")).toMatchObject({ cached: false, rows: [{ total: 6 }] })
  expect((await run(env, "numbers")).cached).toBe(true)
  await studio(env, { ...model(3, 1), sql: "SELECT * FROM missing" }, 400)
  await studio(env, model(4, 1))
  await studio(env, model(10, 1), 409)
  await studio(env, save, 409)
  await studio(env, { ...save, expected: 1 })
  await studio(env, source(5))
  await studio(env, { op: "refresh", name: "totals" })
  expect((await run(env, "numbers")).rows).toEqual([{ total: 6 }])
  expect((await run(env, "numbers", {}, 2)).rows).toEqual([{ total: 20 }])
  await studio(env, { ...source(1), columns: { x: "TEXT" }, rows: [{ x: "no" }] }, 409)
  expect((await studio(env, preview("SELECT n FROM raw"))).rows).toEqual([{ n: 5 }])
  await studio("another", preview("SELECT * FROM raw"), 400)
  await studio(
    env,
    { op: "model", name: "bad", sql: "select 1 as value from bad", expected: 0, everyMinutes: 5 },
    400,
  )
})

it("serves only the selected version with bound inputs and supports SDK decoding and key rotation", async () => {
  const env = "api"
  const spec = {
    ...query("SELECT :n * 2 AS amount, :label AS label, :active AS active, ':n' AS literal"),
    params: { n: "number", label: "text", active: "boolean" },
  }
  const values = { n: 2, label: "day's end", active: true }
  await studio(env, { op: "save", query: spec, expected: 0 })
  const ref = { name: spec.name, version: 1 }
  const { key } = await studio(env, { op: "key", ...ref })
  const client = createQueryClient({
    origin,
    environment: env,
    key,
    ...ref,
    params: { n: "number", label: "text", active: "boolean" },
    decode: (row) => {
      expect(row.literal).toBe(":n")
      expect(row.active).toBe(1)
      return Number(row.amount)
    },
  })
  expect((await client(values)).rows).toEqual([4])
  expect((await client({ ...values, n: 8 })).rows).toEqual([16])
  expect((await client(values)).cached).toBe(true)
  await call(env, "queries/numbers", { version: 1, values: { ...values, n: "2" } }, 400, key)
  await call(env, "queries/numbers", { version: 1, values: { ...values, other: 2 } }, 400, key)
  await call(env, "queries/numbers", { version: 2, values }, 401, key)
  await call(env, "queries/another", { version: 1, values }, 401, key)
  await call("another", "queries/numbers", { version: 1, values }, 401, key)
  await studio(env, undefined, 401, key)
  await studio(env, { op: "revoke", ...ref })
  await expect(client(values)).rejects.toThrow("401")
  expect((await studio(env, { op: "key", ...ref })).key).not.toBe(key)
})

it("pins dashboard output and parameters for team viewers without exposing the query or granting raw access", async () => {
  const env = "sharing"
  const { token } = await call(env, "members", { name: "Reader", role: "viewer" }, 201)
  const spec = { ...query("SELECT :secret = 'yes' AS value"), params: { secret: "text" } }
  await studio(env, { op: "save", query: spec, expected: 0 })
  const tile = { name: "numbers", version: 1, values: { secret: "yes" }, chart: "number" }
  const board = {
    op: "dashboard",
    expected: 0,
    dashboard: { name: "dashboard", title: "Dashboard", tiles: [tile] },
  }
  await studio(env, board)
  await studio(env, board, 409)
  await studio(env, { op: "save", expected: 1, query: query("SELECT 99 AS value") })
  const catalog = await studio(env, undefined, 200, token)
  expect(catalog).toMatchObject({
    admin: false,
    queries: [],
    tables: [],
    sources: [],
    dashboards: [{ tiles: [{ version: 1, values: {} }] }],
  })
  expect(JSON.stringify(catalog)).not.toContain("secret")
  const read = { op: "tile", dashboard: "dashboard", version: 1, index: 0 }
  expect((await studio(env, { ...read, values: { secret: "no" } }, 200, token)).rows).toEqual([{ value: 1 }])
  for (const t of [
    preview("SELECT 1"),
    board,
    { op: "run", ...tile },
    { op: "key", ...tile },
    { op: "project", entries: [] },
  ]) {
    await studio(env, t, 403, token)
  }
  await studio(env, { ...board, expected: 1 })
  await studio(env, read, 409, token)
})

it("bounds read-only SQL, rejects private operations and never freezes a partial membership", async () => {
  const env = "bounded"
  await studio(env, source(1))
  for (const sql of [
    "DELETE FROM raw",
    "SELECT 1; SELECT 2",
    "SELECT 1 -- comment",
    "SELECT * FROM releases",
    "SELECT * FROM sqlite_master",
    "SELECT * FROM 'ws_events'",
    "SELECT * FROM 'raw'",
    "SELECT * FROM ws_m_1_totals",
    "SELECT ?",
    "PRAGMA table_info(raw)",
    "SELECT :missing",
  ])
    await studio(env, preview(sql), 400)
  await studio(env, { op: "project", entries: [] }, 400)
  await studio(env, { op: "catalog", admin: true }, 400)
  await studio(env, {
    op: "save",
    expected: 0,
    query: query(
      "WITH RECURSIVE users(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM users WHERE n<1001) SELECT CAST(n AS TEXT) AS user_id FROM users",
    ),
  })
  expect((await run(env, "numbers")).truncated).toBe(true)
  await studio(env, { op: "freeze", name: "numbers", key: "incomplete", version: 1, values: {} }, 400)
  expect((await call(env, "audiences")).audiences).toEqual([])
  expect((await studio(env, preview("SELECT * FROM raw"))).rows).toEqual([{ n: 1 }])
})

it("invalidates cached report identities when a late identity link arrives", async () => {
  const env = "links"
  const { key } = await call(env, "key")
  const client = createClient({ origin, environment: env, key })
  await client.capture({ id: "anon" }, { event: "Listen" })
  await studio(env, { op: "refresh", name: "events" })
  await studio(env, { op: "save", expected: 0, query: query("SELECT user_id FROM events") })
  expect((await run(env, "numbers")).rows).toEqual([{ user_id: "anon" }])
  expect((await run(env, "numbers")).cached).toBe(true)
  await studio(env, { op: "refresh", name: "identities" })
  expect(await run(env, "numbers")).toMatchObject({ cached: false, rows: [{ user_id: "linked" }] })
})

it("drains captures and scheduled sources, ignores old rows and keeps direct reads current", async () => {
  const env = "scheduled"
  const db = await mf.getD1Database("DB")
  const { key } = await call(env, "key")
  const client = createClient({ origin, environment: env, key })
  const body = { uuid: "fixed", event: "listen", properties: { $session_id: "s" } }
  await client.capture({ id: "alice" }, body)
  await client.capture({ id: "alice" }, body)
  await client.capture({ id: "alice" }, { event: "ancient", timestamp: Date.now() - 95 * 86400000 })
  const pending = await db
    .prepare("SELECT payload FROM studio_queue WHERE env=? ORDER BY id LIMIT 1")
    .bind(env)
    .first("payload")
  const worker = await mf.getWorker()
  expect((await worker.scheduled({ cron: "* * * * *" })).outcome).toBe("ok")
  expect((await studio(env, preview("SELECT * FROM accounts"))).rows).toEqual([{ user_id: "a" }])
  expect((await studio(env, preview("SELECT user_id,session_id,event FROM events"))).rows).toEqual([
    { user_id: "alice", session_id: "s", event: "listen" },
  ])
  await db.prepare("INSERT INTO studio_queue(env,payload) VALUES(?,?)").bind(env, pending).run()
  await worker.scheduled({ cron: "* * * * *" })
  expect((await studio(env, preview("SELECT count(*) AS n FROM events"))).rows).toEqual([{ n: 1 }])
  expect(pulls).toBe(1)
  expect(await db.prepare("SELECT COUNT(*) FROM studio_queue WHERE env=?").bind(env).first("COUNT(*)")).toBe(
    0,
  )
})

it("reuses a metric and audience in an actual experiment with immutable eligibility and attribution", async () => {
  const env = "release"
  const { key } = await call(env, "key")
  const client = createClient({ origin, environment: env, key })
  const spec = {
    title: "Shared",
    name: "shares",
    params: {},
    chart: "line",
    ttlSeconds: 60,
    insight: { kind: "trend", days: 7, events: ["Shared"] },
  }
  await studio(env, { op: "save", expected: 0, query: spec })
  const { ref, rule } = await studio(env, { op: "metric", name: "shares", version: 1 })
  const config = structuredClone(pilot) as Config
  const flag = config.flags[0]
  config.events![ref] = rule
  flag.experiment!.measurement!.outcomes["link-created"] = ref
  await studio(env, {
    op: "import",
    name: "members",
    columns: { user_id: "TEXT" },
    rows: [{ user_id: "alice" }],
  })
  await studio(env, { op: "save", expected: 0, query: query("SELECT user_id FROM members") })
  const audience = await studio(
    env,
    { op: "freeze", name: "numbers", version: 1, key: "eligible", values: {} },
    201,
  )
  flag.rules[0].when = { path: "attributes.audiences", op: "contains", value: audience.ref }
  await call(env, "config", { version: 0, config, message: "Launch" })
  await studio(env, {
    op: "import",
    name: "members",
    columns: { user_id: "TEXT" },
    rows: [{ user_id: "bob" }],
  })
  await studio(env, {
    op: "save",
    expected: 1,
    query: { ...spec, insight: { ...spec.insight, events: ["Unrelated"] } },
  })
  const participant = { id: "alice" }
  const rendered = renderedFlags(await client.evaluate(participant), [flag.key])
  expect(rendered).toHaveLength(1)
  expect(renderedFlags(await client.evaluate({ id: "bob" }), [flag.key])).toHaveLength(0)
  await client.capture(participant, {
    event: "Share Access Option Viewed",
    properties: { enabled: true },
    rendered,
  })
  expect((await client.capture(participant, { event: "Unrelated" })).credited).toEqual([])
  expect((await client.capture(participant, { event: "Shared" })).credited).toEqual(["share-v1/link-created"])
  await studio(env, { op: "refresh", name: "events" })
  const results = await studio(env, preview("SELECT kind,metric FROM experiment_facts ORDER BY kind"))
  expect(results.rows).toEqual([
    { kind: "exposure", metric: "" },
    { kind: "outcome", metric: "link-created" },
    { kind: "release", metric: "" },
  ])
})

it("marks queued reports and dependent models stale until their own inputs have caught up", async () => {
  const env = "progress"
  const { key } = await call(env, "key")
  const client = createClient({ origin, environment: env, key })
  const capture = (id: string) => client.capture({ id }, { event: "Purchase" })
  const sync = () => studio(env, { op: "refresh", name: "events" })
  await capture("one")
  await sync()
  await studio(env, {
    op: "model",
    name: "buyers",
    expected: 0,
    everyMinutes: 15,
    sql: "SELECT DISTINCT user_id FROM events WHERE event='Purchase'",
  })
  for (const name of ["buyers", "events"]) {
    await studio(env, { op: "save", query: query("SELECT user_id FROM " + name, name), expected: 0 })
    expect((await run(env, name)).stale).toBe(false)
  }
  await capture("two")
  const freeze = { op: "freeze", name: "buyers", key: "paid", version: 1, values: {} }
  for (const name of ["buyers", "events"]) {
    expect(await run(env, name)).toMatchObject({ stale: true, cached: true })
    await studio(env, { ...freeze, name }, 409)
  }
  await sync()
  expect((await run(env, "events")).stale).toBe(false)
  await studio(env, freeze, 409)
  await studio(env, { op: "refresh", name: "buyers" })
  await studio(env, freeze, 201)
  expect((await call(env, "audiences")).audiences[0].members).toBe(2)
})

it("refuses to report successful refresh when a 2,401st row is still queued", async () => {
  const env = "behind"
  const db = await mf.getD1Database("DB")
  const row = JSON.stringify({
    event: "sale",
    properties: {},
    uuid: "a",
    source: "server",
    distinct_id: "one",
    timestamp: Date.now(),
  })
  await db
    .prepare(
      `INSERT INTO studio_queue(env,payload)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2401)
    SELECT ?,? FROM n`,
    )
    .bind(env, row)
    .run()
  const refresh = { op: "refresh", name: "events" }
  await studio(env, refresh, 409)
  expect((await studio(env, preview("SELECT user_id FROM events"))).stale).toBe(true)
  await studio(env, refresh)
  expect((await studio(env, preview("SELECT user_id FROM events"))).stale).toBe(false)
})

it("pins metric revisions across reports, eligibility and governed measurement", async () => {
  const env = "definitions"
  const metric = {
    key: "successful",
    kind: "people",
    title: "Links created",
    windowHours: 24,
    rule: pilot.events["link-created-v1"],
  }
  const define = { op: "defineMetric", metric, expected: 0 }
  const published = await studio(env, define)
  expect(published.revision).toBe(1)
  await studio(env, define, 409)
  await studio(env, {
    ...define,
    expected: 1,
    metric: { ...metric, rule: pilot.events["creation-failed-v1"] },
  })
  const { key } = await call(env, "key")
  const client = createClient({ origin, environment: env, key })
  for (const outcome of ["created", "failed", "other"])
    await client.capture({ id: outcome }, { event: metric.rule.event, properties: { outcome } })
  await studio(env, { op: "refresh", name: "events" })
  expect((await run(env, "members_successful")).rows).toEqual([{ user_id: "created" }])
  expect((await run(env, "members_successful", {}, 2)).rows).toEqual([{ user_id: "failed" }])
  expect((await run(env, "metric_successful")).rows).toEqual([{ value: 1 }])
  await studio(env, { op: "save", expected: 2, query: query("SELECT 1", "metric_successful") }, 409)
  await studio(
    env,
    { op: "freeze", name: "members_successful", version: 1, values: {}, key: "creators" },
    201,
  )
  const config = structuredClone(pilot) as Config
  const study = config.flags[0].experiment!
  const publish = () => ({ config, version: 0, message: "Pinned" })
  study.primary.definition = { key: metric.key, revision: 2 }
  await call(env, "config", publish(), 409)
  study.primary.definition.revision = 1
  study.windowHours = 12
  await call(env, "config", publish(), 409)
  study.windowHours = 24
  await call(env, "config", publish())
})

it("keeps a joined SQL metric pinned to its underlying model revision", async () => {
  const env = "metricjoins"
  await studio(env, source(2))
  await studio(env, model(3))
  const metric = {
    key: "listeners",
    kind: "sql",
    title: "Listeners",
    sql: "SELECT 'member' AS user_id FROM raw JOIN totals ON total=3*n",
  }
  await studio(env, { op: "defineMetric", metric, expected: 0 })
  await studio(env, model(10, 1))
  await studio(env, { op: "defineMetric", metric, expected: 1 })
  expect((await run(env, "metric_listeners")).rows).toEqual([{ value: 1 }])
  expect((await run(env, "metric_listeners", {}, 2)).rows).toEqual([{ value: 0 }])
})

it("keeps project-scoped Iceberg reports and syncs available through operational account cleanup", async () => {
  let sent = false
  let pages = 0
  let received = 1
  const secret = crypto.randomUUID()
  const query = {
    name: "revenue",
    title: "Revenue",
    engine: "basin",
    chart: "number",
    params: { plan: "text" },
    ttlSeconds: 60,
    sql: "SELECT SUM(total) AS value FROM orders WHERE plan=:plan",
  }
  const roster = "SELECT id AS user_id FROM orders"
  const lake = JSON.stringify({
    live: {
      warehouse: "a".repeat(32) + "_test-bucket",
      token: "private",
      datasets: {
        orders: {
          kind: "cursor",
          url: "https://upstream.invalid/",
          columns: { id: "TEXT", plan: "TEXT", total: "REAL" },
          key: "id",
          everyMinutes: 15,
        },
      },
      reports: {
        revenue: { ...query, inputs: ["orders"] },
        roster: { sql: roster, params: {}, inputs: ["orders"] },
      },
    },
  })
  const runtime = await local({
    admin,
    secret,
    lake,
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        if (req.method === "GET") {
          pages++
          return Response.json({ snapshot: String(pages), rows: [{ id: "a", plan: "plus", total: 12 }] })
        }
        const { query } = (await req.json()) as { query: string }
        expect(query).toContain("project_id='live'")
        if (query.includes("COUNT(DISTINCT ordinal)"))
          return Response.json({ success: true, result: { rows: [{ received }] } })
        if (query.includes(roster))
          return Response.json({
            success: true,
            result: { rows: query.includes("count(*)") ? [{ value: 1 }] : [{ user_id: "a" }] },
          })
        expect(query).toContain("plan='O''Brien'")
        sent = true
        return Response.json({ success: true, result: { rows: [{ value: 12 }] } })
      },
    },
  })
  try {
    const endpoint = (await runtime.ready).origin + "/v1/live/"
    const post = async (body?: unknown, status = 200, route = "studio") => {
      const response = await fetch(endpoint + route, {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const result = await response.json()
      expect(response.status, JSON.stringify(result)).toBe(status)
      return result as any
    }
    expect(JSON.stringify(await post())).not.toContain("private")
    await post(
      { op: "save", expected: 0, query: { ...query, sql: "SELECT * FROM waymark.events WHERE plan=:plan" } },
      403,
    )
    await post({ op: "save", expected: 0, query })
    const read = { op: "run", name: "revenue", version: 1, values: { plan: "O'Brien" } }
    await post(read, 409)
    expect(await post({ op: "syncLake", name: "orders" })).toEqual({ status: "ready" })
    expect((await post(read)).rows).toEqual([{ value: 12 }])
    expect(sent).toBe(true)
    const metric = { kind: "sql", key: "buyers", title: "Buyers", sql: roster, report: "roster" }
    await post(
      { op: "defineMetric", metric: { ...metric, sql: "SELECT * FROM waymark.datasets" }, expected: 0 },
      403,
    )
    await post({ op: "defineMetric", metric, expected: 0 })
    expect((await post({ op: "run", name: "metric_buyers", version: 1, values: {} })).rows).toEqual([
      { value: 1 },
    ])
    await post({ op: "freeze", name: "members_buyers", version: 1, values: {}, key: "paid" }, 201)
    await post({
      op: "dashboard",
      expected: 0,
      dashboard: { name: "sales", title: "Sales", tiles: [{ ...read, chart: "number" }] },
    })
    expect((await post({ op: "tile", dashboard: "sales", version: 1, index: 0 })).cached).toBe(true)

    const db = await runtime.getD1Database("DB")
    const members = () => db.prepare("SELECT count(*) AS n FROM audience_members WHERE env='live'").first("n")
    expect(await members()).toBe(1)
    received = 0
    const sync = { op: "syncLake", name: "orders" }
    expect(await post(sync)).toEqual({ status: "verifying" })
    await post({ op: "erase", id: "a", confirmed: true }, 200, "privacy")
    expect(await members()).toBe(0)
    expect(await post(read)).toMatchObject({ cached: true, stale: true, rows: [{ value: 12 }] })
    received = 1
    expect(await post(sync)).toEqual({ status: "ready" })
    expect(pages).toBe(2)

    // Retained historical rows can still be reported, but cannot restore targeting.
    const buyers = { name: "members_buyers", version: 1, values: {} }
    expect((await post({ op: "run", ...buyers })).rows).toEqual([{ user_id: "a" }])
    await post({ op: "freeze", ...buyers, key: "after" }, 201)
    expect(await members()).toBe(0)

    // An outstanding pre-upgrade request still blocks until manual confirmation.
    const legacy = { op: "erase", id: "previous", confirmed: true }
    await db
      .prepare("INSERT INTO erasures(env,subject) VALUES('live',?)")
      .bind(mac(secret, ["analytics-v1", "live", legacy.id]))
      .run()
    await post(read, 409)
    await post(sync, 409)
    await post({ ...legacy, scope: "operational" }, 409, "privacy")
    const pending = await post(legacy, 202, "privacy")
    expect(pending.erasure).toMatchObject({ scope: "historical", reconciled: null })
    await post(sync, 409)
    const final = await post({ ...legacy, op: "reconcile" }, 200, "privacy")
    expect(final.erasure.reconciled).toBeTruthy()
    await post(read, 409)
    expect(await post(sync)).toEqual({ status: "ready" })
    expect((await post(read)).rows).toEqual([{ value: 12 }])
  } finally {
    await runtime.dispose()
  }
})
