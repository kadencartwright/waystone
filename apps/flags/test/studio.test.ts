import { afterAll, beforeAll, expect, it } from "vitest"
import { Response } from "miniflare"
import { local } from "../scripts/local.ts"
import { createClient, createQueryClient, renderedFlags } from "../src/sdk.ts"
import type { QuerySpec, Values, Result } from "../src/core/studio.ts"
import type { Config } from "../src/core/types.ts"
import pilot from "../examples/share.json"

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
