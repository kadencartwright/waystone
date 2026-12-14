import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { contextTools } from "../src/context.mjs"

const tools = new Map()
contextTools((tool, description, shape, handler) => {
  assert.ok(description)
  assert.ok(!tools.has(tool))
  tools.set(tool, { schema: z.strictObject(shape), handler })
})
const privateText = "SENSITIVE_PAYLOAD"
const unavailable = /^Error: Requested context is unavailable\.$/
async function read(tool, args, ctx) {
  const { handler, schema } = tools.get(tool)
  const data = await handler(schema.parse(args), ctx)
  const text = JSON.stringify(data)
  assert.ok(Buffer.byteLength(text) < 32768)
  assert.ok(!text.includes(privateText))
  return data
}

const primary = {
  key: "purchase",
  direction: "increase",
  threshold: 0.01,
  definition: { key: "buyers", revision: 3 },
}
const experiment = {
  id: "test-A",
  windowHours: 24,
  minPerArm: 20,
  primary,
  guardrails: [{ key: "errors", direction: "decrease", threshold: 0.02 }],
  measurement: {
    activation: privateText,
    latenessMinutes: 10,
    outcomes: { purchase: privateText },
  },
}
const config = {
  version: 8,
  config: {
    flags: [{ key: privateText, enabled: false, rules: [privateText], experiment }],
  },
}
const metric = {
  metric: "purchase",
  conversions: 0,
  rate: null,
  delta: null,
  lower: 0,
  upper: 1,
  deltaLower: 0,
  deltaUpper: 0,
  properties: privateText,
}
const report = {
  inference: "sequential",
  total: 0,
  alpha: 0.05,
  control: "original",
  srm: { pValue: 1, mismatch: false, token: privateText },
  arms: [
    {
      variant: "original",
      n: 0,
      expected: 0,
      decision: "control",
      metrics: [metric],
      reasons: [privateText],
    },
  ],
  activations: [
    {
      variant: "original",
      exposed: 10,
      activated: 3,
      waiting: 5,
      expired: 2,
      id: privateText,
    },
  ],
}

test("experiment_get separates current release status from authoritative maturity and guarded estimates", async () => {
  const calls = []
  const data = await read(
    "experiment_get",
    { id: experiment.id },
    {
      get: async (path) => {
        calls.push(path)
        return path === "config" ? config : { experiment, report, pending: 8 }
      },
    },
  )
  assert.deepEqual(calls, ["experiments/test-A", "config"])
  assert.deepEqual(data.currentRelease, {
    version: 8,
    attached: true,
    enabled: false,
  })
  assert.equal(data.clockStartsAt, "activation")
  assert.equal(data.guardrails[0].key, "errors")
  assert.equal(data.mature, 0)
  assert.equal(data.pending, 8)
  assert.equal(data.arms[0].activation.expired, 2)
  assert.equal(data.arms[0].metrics[0].rate, null)
})

test("large experiment results page whole arms without silently dropping metrics", async () => {
  const arms = Array.from({ length: 32 }, (_, i) => ({
    ...report.arms[0],
    variant: "group_" + i,
    metrics: Array(17).fill(metric),
  }))
  let offset = 0
  const seen = []
  do {
    const result = await read(
      "experiment_get",
      { id: experiment.id, offset },
      {
        get: async (path) =>
          path === "config" ? config : { experiment, report: { ...report, arms }, pending: 8 },
      },
    )
    for (const a of result.arms) {
      seen.push(a.variant)
      assert.equal(a.metrics.length, 17)
    }
    offset = result.nextOffset
  } while (offset !== null)
  assert.deepEqual(
    seen,
    arms.map((a) => a.variant),
  )
})

test("flag_history compares a baseline behind each page, suppresses unrelated changes and redacts messages and publishers", async () => {
  const history = [5, 4, 3, 2, 1].map((version) => ({
    version,
    createdAt: new Date(version).toISOString(),
    publisher: privateText,
    message: privateText,
  }))
  let active = 0,
    max = 0
  const ctx = {
    get: async (path) => {
      if (path === "history") return { history }
      const version = Number(path.split("/")[1])
      active++
      max = Math.max(max, active)
      await Promise.resolve()
      active--
      const flags = [{ key: "other", enabled: version % 2 === 0 }]
      if (version !== 5)
        flags.push({
          key: "launch",
          enabled: version < 4,
          rules: [privateText],
          variants: [{ value: version === 1 ? false : privateText }],
        })
      return { version, config: { flags } }
    },
  }
  const first = await read("flag_history", { key: "launch", limit: 3 }, ctx)
  assert.deepEqual(
    first.changes.map((x) => x.change),
    ["removed", "disabled"],
  )
  assert.equal(first.nextBeforeVersion, 3)
  const last = await read("flag_history", { key: "launch", beforeVersion: first.nextBeforeVersion }, ctx)
  assert.deepEqual(
    last.changes.map((x) => x.change),
    ["modified", "created"],
  )
  assert.equal(last.nextBeforeVersion, null)
  assert.equal(max, 2)
})

test("metric_get requires its exact revision, excludes private boards and respects visual-only cohort bindings", async () => {
  const board = {
    name: "allowed",
    version: 5,
    filters: { cohort: "members_buyers@3" },
    tiles: [
      { name: "metric_buyers", version: 3 },
      { name: "metric_buyers", version: 2 },
      { name: "trend", version: 4 },
      { name: "trend", version: 4, ignoreFilters: true },
    ],
  }
  const catalog = {
    metrics: [
      {
        key: "buyers",
        revision: 3,
        kind: "people",
        rule: {
          event: privateText,
          source: "server",
          where: { email: privateText },
        },
        windowHours: 24,
        createdAt: 10,
      },
      {
        key: "buyers",
        revision: 4,
        kind: "sql",
        sql: privateText,
        createdAt: 11,
      },
    ],
    queries: [{ name: "trend", version: 4, insight: {} }],
    dashboards: [
      board,
      { ...board, name: privateText },
      {
        ...board,
        name: "mixed",
        tiles: [...board.tiles, { name: "trend", version: 4, environment: privateText }],
      },
    ],
    members: [{ id: privateText }],
  }
  const ctx = {
    catalog: async () => catalog,
    get: async () => config,
    allowBoard: (name) => name === "allowed" || name === "mixed",
  }
  const result = await read("metric_get", { key: "buyers", revision: 3 }, ctx)
  assert.equal(result.filtered, true)
  assert.deepEqual(result.countQuery, { name: "metric_buyers", version: 3 })
  assert.deepEqual(result.uses, [
    { dashboard: "allowed", version: 5, index: 0, count: true, cohort: false },
    { dashboard: "allowed", version: 5, index: 2, count: false, cohort: true },
    { experiment: "test-A", role: "primary" },
  ])
  const sql = await read("metric_get", { key: "buyers", revision: 4 }, ctx)
  assert.equal(sql.eligibleForExperimentCredit, false)
  assert.deepEqual(sql.uses, [])
  await assert.rejects(read("metric_get", { key: "buyers", revision: 5 }, ctx), unavailable)
})

test("warehouse_status distinguishes absent telemetry from zero and exposes failed checks without raw errors", async () => {
  const ctx = {
    catalog: async () => ({
      tables: [
        {
          name: "sales",
          kind: "model",
          version: 3,
          rows: 0,
          updatedAt: 1,
          everyMinutes: 10,
          pins: { upstream: 2 },
          sql: privateText,
          error: privateText,
        },
      ],
      sources: [{ name: "pending", kind: "csv", everyMinutes: 30, token: privateText }],
      lake: [
        {
          name: "sales",
          kind: "model",
          mode: "incremental",
          everyMinutes: 5,
          status: "verifying",
          rowsStaged: 9,
        },
      ],
    }),
  }
  const first = await read("warehouse_status", { limit: 1 }, ctx)
  assert.equal(first.projectionLagMs, null)
  assert.equal(first.bytesScanned, null)
  assert.equal(first.datasets[0].rows, null)
  const rest = await read("warehouse_status", { offset: first.nextOffset }, ctx)
  assert.equal(rest.datasets.length, 2)
  const model = rest.datasets.find((row) => row.engine === "local")
  assert.equal(model.rows, 0)
  assert.equal(model.failed, true)
  assert.equal(model.overdue, true)
  assert.deepEqual(model.upstreamModels, [{ name: "upstream", version: 2 }])
  assert.equal(rest.datasets.find((row) => row.engine === "iceberg").status, "verifying")
  await assert.rejects(read("warehouse_status", { name: "unknown" }, ctx), unavailable)
})

test("invalid paths, unapproved arguments, malformed responses and transport errors are never reflected", async () => {
  let calls = 0
  const fail = async () => {
    calls++
    throw Error(privateText)
  }
  const ctx = { catalog: fail, get: fail }
  for (const [tool, args] of [
    ["experiment_get", { id: "../key" }],
    ["warehouse_status", { url: privateText }],
    ["flag_history", { key: "a", limit: 99 }],
    ["metric_get", { key: "a" }],
  ])
    await assert.rejects(tools.get(tool).handler(args, ctx), unavailable)
  assert.equal(calls, 0)
  await assert.rejects(read("warehouse_status", {}, ctx), unavailable)
  await assert.rejects(
    read(
      "experiment_get",
      { id: "test-A" },
      {
        get: async () => ({
          experiment,
          report: { ...report, total: privateText },
          pending: 1,
        }),
      },
    ),
    unavailable,
  )
})
