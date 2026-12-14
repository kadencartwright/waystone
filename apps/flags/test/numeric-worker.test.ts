import { afterAll, beforeAll, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import { createClient, evaluate } from "@waystone/server"
import type { Config, Experiment } from "@waystone/core/types"

const admin = "numeric-admin-".repeat(4)
let mf: Awaited<ReturnType<typeof local>>
let origin: string
beforeAll(async () => {
  mf = await local({ admin, secret: "m".repeat(64) })
  origin = (await mf.ready).origin
})
afterAll(async () => {
  await mf?.dispose()
})

const test: Experiment = {
  id: "checkout-v1",
  control: "base",
  minPerArm: 100,
  windowHours: 24,
  primary: {
    key: "revenue",
    aggregation: "sum",
    currency: "USD",
    direction: "increase",
    threshold: 2,
    min: -10,
    max: 100,
  },
  guardrails: [
    { key: "latency", aggregation: "average", direction: "decrease", threshold: 10, max: 500 },
    { key: "failure", direction: "decrease", threshold: 0.01 },
  ],
}

async function launch(environment: string, experiment: Experiment) {
  const config: Config = {
    segments: {},
    flags: [
      {
        key: "checkout",
        enabled: true,
        fallback: "base",
        variants: [
          { key: "base", weight: 5000, value: false },
          { key: "alt", weight: 5000, value: true },
        ],
        rules: [{ name: "All", when: { all: [] } }],
        experiment,
      },
    ],
  }
  const base = origin + "/v1/" + environment + "/"
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  async function publish(version: number, flags = config.flags) {
    return fetch(base + "config", {
      headers,
      method: "PUT",
      body: JSON.stringify({ version, config: { ...config, flags }, message: "Test" }),
    })
  }
  expect((await publish(0)).status).toBe(200)
  const { key } = (await (await fetch(base + "key", { headers })).json()) as { key: string }
  const sdk = createClient({ origin, environment, key })
  async function report() {
    const response = await fetch(base + "experiments/" + experiment.id, { headers })
    expect(response.status).toBe(200)
    return response.json()
  }
  const db = await mf.getD1Database("DB")
  const mature = () =>
    db.prepare("UPDATE enrollments SET enrolled = enrolled - 86400 WHERE env = ?").bind(environment).run()
  const enroll = async (id: string) => {
    const decision = (await sdk.evaluate({ id })).decisions.checkout
    expect(await sdk.expose("checkout", { id }, decision)).toBe(true)
  }
  return { publish, sdk, report, mature, db, enroll, config }
}

it("aggregates after attribution, deduplicates retries, includes zeros and preserves binary guardrails", async () => {
  const { sdk, report, mature, db, enroll, publish, config } = await launch("numeric", test)
  const users = Array.from({ length: 100 }, (_, i) => "account-" + i)
  const arm = (id: string) => evaluate(config, { id }).checkout.variant
  const [a, b, c] = users.filter((id) => arm(id) === "base")
  const d = users.find((id) => arm(id) === "alt")!
  const track = (id: string, metric: string, value: number, eventId: string) =>
    sdk.track(test.id, metric, id, { value, eventId })
  const sale = () => track(a, "revenue", 80.5, "purchase-1")
  expect(await sale()).toBe(false)
  for (const id of [a, b, c, d]) await enroll(id)
  expect((await Promise.all([sale(), sale(), sale()])).filter(Boolean)).toHaveLength(1)
  expect(await track(a, "revenue", 90, "purchase-1")).toBe(false)
  expect(await track(a, "revenue", 42.75, "purchase-2")).toBe(true)
  expect(await track(a, "revenue", -10, "refund")).toBe(true)
  // Same client ID can be used once per unit per metric.
  expect(await track(b, "revenue", -28, "purchase-1")).toBe(true)
  expect(await track(a, "latency", 100, "purchase-1")).toBe(true)
  expect(await track(a, "latency", 300, "purchase-2")).toBe(true)
  expect(await track(b, "latency", 1000, "purchase-1")).toBe(true)
  expect(await sdk.track(test.id, "failure", a)).toBe(true)
  expect(await track(d, "revenue", 50.25, "purchase-1")).toBe(true)
  expect(await report()).toMatchObject({ pending: 4, report: { total: 0 } })
  const stored = await db.prepare("SELECT * FROM numeric_events WHERE env='numeric'").all()
  expect(stored.results).toHaveLength(8)
  expect(JSON.stringify(stored.results)).not.toMatch(/purchase-1|account-/)
  expect((await publish(1, [])).status).toBe(200)
  // A late, in-window event can still be attributed after ending the experiment.
  expect(await track(d, "revenue", -40.25, "refund")).toBe(true)
  await mature()
  expect(await track(a, "revenue", 60, "purchase-3")).toBe(false)
  expect(await report()).toMatchObject({
    pending: 0,
    report: {
      total: 4,
      arms: [
        {
          variant: "base",
          n: 3,
          metrics: [
            { aggregation: "sum", sum: 90, mean: 30, events: 4, clipped: 2 },
            { aggregation: "average", sum: 700, mean: 700 / 3, events: 3, clipped: 1 },
            { rate: 1 / 3, conversions: 1 },
          ],
        },
        {
          variant: "alt",
          n: 1,
          metrics: [
            { aggregation: "sum", sum: 10, mean: 10, events: 2, clipped: 0, delta: -20 },
            { aggregation: "average", sum: 0, mean: 0, events: 0, clipped: 0 },
            { rate: 0, conversions: 0 },
          ],
        },
      ],
    },
  })
})

it("requires a bounded numeric payload and event ID, refuses values on binary metrics and locks designs", async () => {
  const { sdk, config, publish } = await launch("malformed", structuredClone(test))
  for (const data of [
    {},
    { value: 1 },
    { eventId: "x" },
    { value: 1, eventId: " " },
    { value: 2e12, eventId: "x" },
    { value: Infinity, eventId: "x" },
    { value: 2, eventId: "t".repeat(257) },
  ]) {
    await expect(sdk.track(test.id, "revenue", "id", data)).rejects.toMatchObject({ status: 400 })
  }
  await expect(sdk.track(test.id, "failure", "id", { value: 1, eventId: "x" })).rejects.toMatchObject({
    status: 400,
  })
  const metric = config.flags[0].experiment!.primary
  if (metric.aggregation === "sum") metric.max = 200
  expect((await publish(1)).status).toBe(409)
})

it("supports all seventeen numeric slots in one consistent D1 statement", async () => {
  const experiment = {
    ...test,
    guardrails: Array.from({ length: 16 }, (_, i) => ({ ...test.primary, key: "metric-" + i })),
  }
  const { sdk, mature, report, enroll, config } = await launch("wide", experiment)
  const id = Array.from({ length: 100 }, (_, i) => "test-" + i).find(
    (id) => evaluate(config, { id }).checkout.variant === "base",
  )!
  await enroll(id)
  expect(await sdk.track(test.id, "metric-15", id, { value: 7, eventId: "id" })).toBe(true)
  await mature()
  const data = (await report()) as { report: { arms: { metrics: unknown[] }[] } }
  expect(data.report.arms[0].metrics).toHaveLength(17)
  expect(data.report.arms[0].metrics[16]).toMatchObject({ mean: 7, events: 1 })
})
