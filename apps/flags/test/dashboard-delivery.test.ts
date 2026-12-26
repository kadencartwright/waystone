import * as Effect from "effect/Effect"
import { afterAll, beforeAll, expect, it } from "vitest"
import { Response } from "miniflare"
import { local } from "../scripts/local.ts"
import {
  evaluateAlert,
  nextOccurrence,
  parseSubscription,
  subscribable,
  type AlertRule,
  type Subscription,
} from "@waystone/core/dashboardDelivery"
import type { Result } from "@waystone/core/studio"
import { signature } from "../src/worker/hooks.ts"

const rule: AlertRule = { column: "value", reduction: "last", comparison: "above", threshold: 10 }
const empty = { history: [], firing: false }
const sample = (...numbers: number[]): Result => ({
  columns: ["value"],
  rows: numbers.map((value) => ({ value })),
  truncated: false,
  cached: false,
  executedAt: 0,
  dataAt: 0,
})
const spec: Subscription = {
  dashboard: "overview",
  version: 1,
  tiles: [0],
  destination: "weekly",
  frequency: "day",
  start: Date.UTC(2024, 0, 31, 12) / 1000,
}

it("keeps UTC cadence through missed runs, leap days and short months", () => {
  expect(nextOccurrence(spec, spec.start + 86400 * 4 + 2)).toBe(spec.start + 86400 * 5)
  const monthly = { ...spec, frequency: "month" } as const
  const feb = nextOccurrence(monthly, spec.start)
  expect(feb).toBe(Date.UTC(2024, 1, 29, 12) / 1000)
  expect(nextOccurrence(monthly, feb)).toBe(Date.UTC(2024, 2, 31, 12) / 1000)
  expect(nextOccurrence(monthly, Date.UTC(2024, 11, 31, 12) / 1000)).toBe(Date.UTC(2025, 0, 31, 12) / 1000)
})
it("rejects unsupported schedules, alert rules, non-query and remote tiles", () => {
  for (const change of [
    { start: 5 },
    { frequency: "__proto__" },
    { dashboard: "a-b" },
    { tiles: [] },
    { tiles: [1, 1] },
    { alert: rule, tiles: [1, 3] },
    { alert: { ...rule, column: "" } },
    { alert: { ...rule, comparison: "up", threshold: 0 } },
    { alert: { ...rule, reduction: "toString" } },
  ])
    expect(() => parseSubscription({ ...spec, ...change }, spec.start)).toThrow()
  const tile = { name: "sales", version: 1, values: {}, chart: "number" } as const
  expect(subscribable(tile)).toBe(true)
  expect(subscribable({ ...tile, environment: "private" })).toBe(false)
  expect(subscribable({ ...tile, kind: "text" })).toBe(false)
})
it("alerts once per crossing, rearms and compares relative change with a nonzero prior sample", () => {
  const hit = evaluateAlert(rule, sample(11), empty)
  expect(hit.notify).toBe(true)
  const sustained = evaluateAlert(rule, sample(12), hit.state)
  expect(sustained.notify).toBe(false)
  const reset = evaluateAlert(rule, sample(10), sustained.state)
  expect(evaluateAlert(rule, sample(11), reset.state).notify).toBe(true)
  expect(evaluateAlert({ ...rule, comparison: "up" }, sample(11), reset.state).notify).toBe(true)
  expect(evaluateAlert({ ...rule, comparison: "down" }, sample(9), reset.state).notify).toBe(true)
  expect(
    evaluateAlert({ ...rule, comparison: "up" }, sample(11), { history: [0], firing: false }).warmingUp,
  ).toBe(true)
  expect(
    evaluateAlert({ ...rule, comparison: "below", reduction: "mean" }, sample(1, 4, 7), empty),
  ).toMatchObject({ notify: true, value: 4 })
})
it("builds an anomaly baseline only from complete numeric samples", () => {
  const anomaly = { ...rule, comparison: "anomaly", threshold: 3 } as const
  const state = { history: [1, 2, 3, 2], firing: false }
  const baseline = evaluateAlert(anomaly, sample(2), state)
  expect(baseline.warmingUp).toBe(true)
  expect(evaluateAlert(anomaly, sample(30), baseline.state)).toMatchObject({ notify: true, baseline: 2 })
  for (const result of [
    sample(),
    { ...sample(12), stale: true },
    { ...sample(12), truncated: true },
    { ...sample(12), rows: [{ value: null }] },
    { ...sample(12), rows: [{ value: "12" }] },
  ])
    expect(() => evaluateAlert(rule, result, state)).toThrow()
  expect(state.history).toEqual([1, 2, 3, 2])
})

const admin = crypto.randomUUID()
const secret = crypto.randomUUID()
const sends: { url: string; id: string | null; stamp: string | null; sig: string | null; body: string }[] = []
let origin: string
let mf: Awaited<ReturnType<typeof local>>
let fail = false
beforeAll(async () => {
  mf = await local({
    admin,
    secret: crypto.randomUUID(),
    webhookHosts: "relay.invalid,hooks.slack.com",
    delivery: JSON.stringify({
      safety: { weekly: { kind: "webhook", url: "https://relay.invalid/safe", secret } },
      news: {
        weekly: { kind: "email", url: "https://relay.invalid/inbox", secret },
        alerts: { kind: "slack", url: "https://hooks.slack.com/services/a/b/never-send" },
        blocked: { kind: "webhook", url: "https://blocked.invalid", secret },
        insecure: { kind: "webhook", url: "http://relay.invalid/", secret },
        injected: { kind: "webhook", url: "https://relay.invalid?redirect=evil", secret },
        fake: { kind: "slack", url: "https://relay.invalid/services/xyz" },
      },
    }),
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        sends.push({
          url: req.url,
          id: req.headers.get("Waystone-Id"),
          stamp: req.headers.get("Waystone-Timestamp"),
          sig: req.headers.get("Waystone-Signature"),
          body: await req.text(),
        })
        return new Response("private upstream response", { status: fail ? 503 : 200 })
      },
    },
  })
  origin = (await mf.ready).origin
})
afterAll(async () => mf?.dispose())
async function call(path: string, body?: unknown, status = 200, token = admin, env = "news") {
  const method = body === undefined ? "GET" : path.startsWith("members") ? "PUT" : "POST"
  const response = await fetch(origin + "/v1/" + env + "/" + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
  })
  const result = (await response.json()) as any
  expect(response.status, JSON.stringify(result)).toBe(status)
  return result
}
const run = async () => {
  const worker = await mf.getWorker()
  expect((await worker.scheduled({ cron: "* * * * *" })).outcome).toBe("ok")
}
const due = async (id: string) => {
  const db = await mf.getD1Database("DB")
  await db.prepare("UPDATE dashboard_subscriptions SET due=0 WHERE id=?").bind(id).run()
}
const create = { ...spec, start: undefined, action: "create" }
const tile = { name: "sales", version: 1, values: {}, chart: "number" }
const dashboard = { name: "overview", title: "Orders <@U123>", tiles: [tile] }
const source = (value: number) =>
  call("studio", { op: "import", name: "raw", columns: { value: "INTEGER" }, rows: [{ value }] })
it("runs schedules through Worker cron, signs stable retries, limits access and suppresses stale owners and revisions", async () => {
  await source(22)
  await call("studio", {
    op: "save",
    expected: 0,
    query: {
      name: "sales",
      title: "Sales",
      params: {},
      chart: "number",
      ttlSeconds: 0,
      sql: "SELECT value, 'private-row' AS user_id FROM raw",
    },
  })
  await call("studio", { op: "dashboard", expected: 0, dashboard })
  const viewer = await call("members", { name: "Reader", role: "viewer" }, 201)
  await call("subscriptions", undefined, 403, viewer.token)
  await call("subscriptions", create, 403, viewer.token)
  expect((await call("subscriptions", undefined, 200, admin, "other")).destinations).toEqual([])
  expect((await call("subscriptions")).destinations).toEqual([
    { name: "weekly", kind: "email" },
    { name: "alerts", kind: "slack" },
  ])
  await call("subscriptions", { ...create, destination: "blocked" }, 400)
  await call("subscriptions", { ...create, tiles: [1] }, 409)
  await call("subscriptions", { ...create, version: 2 }, 409)
  const { id } = await call("subscriptions", create)
  await call("subscriptions", { action: "pause", id }, 404, admin, "other")
  fail = true
  await Promise.all([run(), run()])
  expect(sends).toHaveLength(1)
  const sent = sends[0]
  expect(sent.sig).toBe("v1=" + (await Effect.runPromise(signature(secret, sent.stamp + "." + sent.body))))
  expect(JSON.parse(sent.body)).toMatchObject({
    id: sent.id,
    type: "dashboard.summary",
    text: expect.stringContaining("value = 22"),
  })
  expect(sent.body).not.toMatch(/private-row|user_id|SELECT/)
  const state = await call("subscriptions")
  expect(state.subscriptions[0].status).toContain("retrying")
  expect(JSON.stringify(state)).not.toMatch(/relay.invalid|hooks.slack.com|upstream|never-send/)
  expect(JSON.stringify(state)).not.toContain(secret)
  await source(33)
  fail = false
  await due(id)
  await run()
  expect(sends[1]).toMatchObject({ id: sent.id, body: sent.body })
  await run()
  expect(sends).toHaveLength(2)
  await call("subscriptions", { action: "pause", id })
  await run()
  expect(sends).toHaveLength(2)
  await call("subscriptions", { action: "resume", id })
  await run()
  expect(sends[2].body).toContain("value = 33")
  expect(sends[2].id).not.toBe(sent.id)
  await call("subscriptions", { action: "remove", id })
  expect((await call("subscriptions")).subscriptions).toEqual([])

  const alert = await call("subscriptions", { ...create, destination: "alerts", alert: rule })
  await run()
  expect(sends[3].url).toMatch(/^https:\/\/hooks.slack.com/)
  expect(JSON.parse(sends[3].body)).toMatchObject({
    mrkdwn: false,
    text: expect.stringContaining("&lt;@U123&gt;"),
  })
  await due(alert.id)
  await run()
  expect(sends).toHaveLength(4)
  await source(8)
  await due(alert.id)
  await run()
  expect((await call("subscriptions")).subscriptions[0]).toMatchObject({ lastValue: 8, status: "In range" })
  await source(12)
  await due(alert.id)
  await run()
  expect(sends).toHaveLength(5)
  const author = await call("members", { name: "Admin", role: "admin" }, 201)
  await call("subscriptions", create, 200, author.token)
  await call("members/" + author.id, { revoke: true })
  await run()
  expect((await call("subscriptions")).subscriptions[0]).toMatchObject({
    paused: true,
    status: "Creator access revoked",
  })
  await call("studio", { op: "dashboard", dashboard, expected: 1 })
  await due(alert.id)
  await run()
  expect((await call("subscriptions")).subscriptions[1]).toMatchObject({
    paused: true,
    status: "Dashboard changed",
  })
  await call("subscriptions", { action: "resume", id: alert.id }, 409)
  expect(sends).toHaveLength(5)
  const db = await mf.getD1Database("DB")
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'dashboard.subscription.%'")
      .first("n"),
  ).toBeGreaterThan(3)
})

it("stops before sending unsupported filters, changed destinations or invalid numeric alerts", async () => {
  const count = sends.length
  const safe = (path: string, body?: unknown, status = 200) => call(path, body, status, admin, "safety")
  await safe("studio", {
    op: "save",
    expected: 0,
    query: {
      name: "sales",
      title: "Sales",
      params: {},
      chart: "number",
      ttlSeconds: 0,
      sql: "SELECT 8 AS value",
    },
  })
  await safe("studio", {
    op: "dashboard",
    expected: 0,
    dashboard: { ...dashboard, filters: { days: 7 }, tiles: [tile, { kind: "text", text: "Note" }] },
  })
  await safe("subscriptions", { ...create, tiles: [1] }, 409)
  await safe("subscriptions", create)
  await run()
  expect((await safe("subscriptions")).subscriptions[0]).toMatchObject({
    paused: true,
    status: "Unsupported dashboard filters",
  })
  await safe("studio", { op: "dashboard", expected: 1, dashboard })
  const swapped = await safe("subscriptions", { ...create, version: 2 })
  const db = await mf.getD1Database("DB")
  await db
    .prepare("UPDATE dashboard_subscriptions SET fingerprint='changed' WHERE id=?")
    .bind(swapped.id)
    .run()
  await run()
  expect((await safe("subscriptions")).subscriptions[0]).toMatchObject({
    paused: true,
    status: "Destination changed",
  })
  const invalid = await safe("subscriptions", { ...create, version: 2, alert: { ...rule, column: "absent" } })
  for (let i = 0; i < 6; i++) {
    await due(invalid.id)
    await run()
  }
  expect((await safe("subscriptions")).subscriptions[0]).toMatchObject({
    paused: true,
    status: "Incomplete or unavailable data · retries exhausted",
  })
  expect(sends).toHaveLength(count)
})

it("samples a complete projection while new captures keep arriving and still rejects a real backlog", async () => {
  const db = await mf.getD1Database("DB")
  const safe = (path: string, body?: unknown) => call(path, body, 200, admin, "safety")
  await safe("studio", {
    op: "save",
    expected: 0,
    query: {
      name: "activity",
      title: "Activity",
      params: {},
      chart: "number",
      ttlSeconds: 0,
      sql: "SELECT count(*) AS value FROM events",
    },
  })
  await safe("studio", {
    op: "dashboard",
    expected: 0,
    dashboard: { name: "counts", title: "Activity", tiles: [{ ...tile, name: "activity" }] },
  })
  const { id } = await safe("subscriptions", { ...create, dashboard: "counts", alert: rule })
  const { key } = await safe("key")
  await call("capture", { context: { id: "one" }, event: "purchase", uuid: "first" }, 200, key, "safety")
  // Force the precise timing of a capture between acknowledgement and the
  // subsequent sample. No sleeps or probabilistic traffic generator required.
  await db
    .prepare(
      `CREATE TRIGGER next_capture AFTER DELETE ON studio_queue WHEN OLD.env='safety'
    BEGIN
      INSERT INTO studio_queue(env,payload)
      VALUES (OLD.env,json_set(coalesce((SELECT payload FROM exports WHERE id=OLD.export_id),OLD.payload),'$.uuid',CAST(OLD.id AS TEXT)));
    END`,
    )
    .run()
  const subscription = async () =>
    (await safe("subscriptions")).subscriptions.find((s: { id: string }) => s.id === id)
  try {
    for (let i = 1; i <= 6; i++) {
      await due(id)
      await run()
      expect(await subscription()).toMatchObject({ paused: false, status: "In range", lastValue: i })
      expect(await db.prepare("SELECT count(*) AS n FROM studio_queue WHERE env='safety'").first("n")).toBe(1)
    }
    expect((await safe("studio", { op: "run", name: "activity", version: 1, values: {} })).stale).toBe(true)
  } finally {
    await db.prepare("DROP TRIGGER next_capture").run()
  }
  await db
    .prepare(
      `INSERT INTO studio_queue(env,payload)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2400)
    SELECT env,payload FROM studio_queue,n WHERE env='safety'`,
    )
    .run()
  await due(id)
  await run()
  expect(await subscription()).toMatchObject({
    paused: false,
    status: "Incomplete or unavailable data · retrying",
    lastValue: 6,
  })
  await due(id)
  await run()
  expect(await subscription()).toMatchObject({ paused: false, status: "In range", lastValue: 7 })
})
