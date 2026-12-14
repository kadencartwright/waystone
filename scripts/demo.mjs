import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { studioDemo, studioEvents } from "../apps/flags/examples/studio.ts"
import { reduceShadow } from "./shadow.mjs"
import share from "../apps/flags/examples/share.json" with { type: "json" }
import { createClient, renderedFlags } from "../apps/flags/src/sdk.ts"
import { analyze } from "../apps/flags/src/core/stats.ts"

// Two local workerd deployments. The only substitute is the final Basin sink.
const directory = (path) => fileURLToPath(new URL(path, import.meta.url))
const original = process.cwd()
const admin = randomUUID(),
  project = {
    id: "pilot",
    key: randomUUID(),
    bridgeKey: randomUUID(),
    adminKey: randomUUID(),
    requireSignedIdentity: true,
  }
const serve = process.argv.includes("--serve")
let ingest, flags
try {
  process.chdir(directory("../apps/ingest"))
  const { local: collector, eventually } = await import("../apps/ingest/tests/local.ts")
  ingest = await collector([project])
  process.chdir(directory("../apps/flags"))
  const { local } = await import("../apps/flags/scripts/local.ts")
  flags = await local({
    admin,
    assets: serve,
    secret: randomUUID(),
    bridges: { pilot: { origin: "https://ingest.invalid", key: project.bridgeKey } },
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        assert.equal(new URL(req.url).origin, "https://ingest.invalid")
        return ingest.mf.dispatchFetch(req.url, {
          headers: Object.fromEntries(req.headers),
          method: req.method,
          body: await req.text(),
        })
      },
    },
  })
  const { origin } = await flags.ready
  async function manage(route, body, method = body ? "POST" : "GET") {
    const response = await fetch(origin + "/v1/pilot/" + route, {
      method,
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await response.json()
    assert(response.ok, route + " " + JSON.stringify(data))
    return data
  }
  const api = createClient({ origin, environment: "pilot", key: (await manage("key")).key })
  const users = Array.from({ length: 8 }, (_, i) => ({ id: "member-" + i }))
  await manage("audiences", {
    op: "create",
    key: "listeners",
    kind: "rolling",
    event: "Listen",
    minCount: 1,
    windowHours: 168,
  })
  const yesterday = Date.now() - 2 * 86400000
  for (const [i, ctx] of users.entries()) {
    await api.capture(ctx, {
      event: "Share Access Option Viewed",
      properties: { enabled: true },
      timestamp: yesterday,
      sample: true,
    })
    await api.capture(ctx, {
      event: "Episode Access Link Creation Resolved",
      properties: { outcome: i % 2 ? "created" : "failed" },
      timestamp: yesterday + 1000,
      sample: true,
    })
    await api.identify(ctx, { anonymousId: "device-" + ctx.id, set: { plan: "member_plus" } })
    await api.capture(ctx, { event: "Listen", sample: true })
  }
  // Targeting traits become eligible only after the identity journal acknowledges them.
  assert.deepEqual((await manage("exports", { op: "flush" })).lanes, [])
  const audience = await manage("audiences", {
    op: "create",
    key: "pilot",
    kind: "frozen",
    source: "listeners@1",
  })
  share.flags[0].rules[0].when = {
    all: [{ segment: "plus-members" }, { path: "attributes.audiences", op: "contains", value: audience.ref }],
  }
  const preview = await manage("audiences", { op: "preview", experiment: "share-v1", config: share })
  assert.equal(preview.eligible, users.length)
  assert.equal(preview.baselines.subjects, users.length)
  assert.equal(preview.baselines.means["link-created"], 0.5)
  console.log(
    "Preview:",
    preview.eligible,
    "eligible people in",
    audience.ref,
    "with a 50% historical success rate",
  )
  await manage("config", { config: share, version: 0, message: "Start a sharing experiment" }, "PUT")
  const { key, experiment, variants } = share.flags[0]
  const assignments = await Promise.all(
    users.map(async (ctx) => ({ ctx, decision: await api.evaluate(ctx) })),
  )
  const db = await flags.getD1Database("DB")
  assert.equal((await manage("experiments/share-v1")).pending, 0)
  for (const { ctx, decision } of assignments) {
    const rendered = renderedFlags(decision, [key])
    assert.equal(rendered.length, 1)
    const event = {
      event: "Share Access Option Viewed",
      properties: { enabled: true },
      rendered,
      uuid: randomUUID(),
    }
    const result = await api.capture(ctx, event)
    assert.deepEqual(result.enrolled, ["share-v1"])
    assert((await api.capture(ctx, event)).duplicate)
    const outcome = rendered[0].variant === "test" ? "created" : "failed"
    const recorded = await api.capture(ctx, {
      event: "Episode Access Link Creation Resolved",
      properties: { outcome },
    })
    assert.equal(recorded.credited.length, 1)
  }
  console.log("Experiment:", (await manage("experiments/share-v1")).pending, "pending units after retries")
  // Verify that a sink outage keeps facts retryable and does not stop evaluation.
  ingest.sink.offline = true
  const paused = await manage("exports", { op: "flush" })
  assert(paused.lanes.some((l) => l.lane === "facts" && l.pending > 0))
  assert.equal((await api.evaluate(users[0])).version, 1)
  ingest.sink.offline = false
  const final = await manage("exports", { op: "retry" })
  assert.deepEqual(final.lanes, [])
  await eventually(
    () => ingest.sink.events.length === users.length * 6 && ingest.sink.facts.length === users.length * 2 + 1,
  )
  assert(
    ingest.sink.identities.some((i) => i.distinct_id === "device-member-0" && i.person_id === "member-0"),
  )
  const { facts } = ingest.sink
  assert.equal(facts.filter((f) => f.kind === "release").length, 1)
  assert.equal(new Set(facts.map((f) => f.fact_id)).size, facts.length)
  // Advance only the synthetic reporting clock, after all events have landed.
  await db.prepare("UPDATE enrollments SET first_ms=first_ms-90000000 WHERE env='pilot'").run()
  const native = await manage("experiments/share-v1")
  const counts = variants.flatMap(({ key }) =>
    [experiment.primary, ...experiment.guardrails].map(({ key: metric }) => ({
      variant: key,
      metric,
      n: facts.filter((f) => f.kind === "exposure" && f.variant === key).length,
      conversions: facts.filter((f) => f.kind === "outcome" && f.variant === key && f.metric === metric)
        .length,
    })),
  )
  assert.deepEqual(analyze(experiment, variants, counts), native.report)
  assert.equal(native.report.total, users.length)
  const replay = reduceShadow({
    design: share,
    project: "pilot",
    events: ingest.sink.events,
    cutoff: Date.now() + 90_000_000,
    verified: true,
    native,
  })
  assert.deepEqual(replay.comparison.differences, [])
  assert.equal(replay.diagnostics.missingAssignment, users.length)
  const activity = await manage("journey", { id: users[0].id })
  assert.equal(activity.events.flatMap((row) => row.accepted).length, 2)
  console.log(
    "Recovered delivery:",
    ingest.sink.events.length,
    "events,",
    ingest.sink.identities.length,
    "identity rows,",
    facts.length,
    "facts",
  )
  console.log("D1, exported facts and the observed-variant replay agree on all arms, metrics and guardrails.")
  // Exercise the reporting path with the same SDK and capture journal. Materialize
  // a second source set for the historical listener views, including overlap.
  const now = Date.now()
  for (const { user_id, ...event } of studioEvents(now)) await api.capture({ id: user_id }, event)
  await manage("studio", { op: "refresh", name: "events" })
  for (const action of studioDemo(now)) await manage("studio", action)
  const tile = (dashboard, index) => manage("studio", { op: "tile", dashboard, index, version: 1 })
  const monthly = await tile("series_analytics", 0)
  assert.equal(monthly.rows[0].value, 5)
  for (const index of [1, 2, 3]) assert((await tile("series_analytics", index)).rows.length)
  for (const series of ["evening", "upcoming"]) {
    const results = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        manage("studio", {
          op: "tile",
          dashboard: "series_analytics",
          index,
          version: 1,
          variables: { series },
        }),
      ),
    )
    assert.equal(results[0].rows[0].value > 0, series === "evening")
    assert.equal(
      results[1].rows.some((r) => r.value > 0),
      series === "evening",
    )
    if (series === "upcoming") assert(results.every((r) => r.rows.every((row) => row.value === 0)))
  }
  const funnel = await tile("year_in_review", 1)
  assert.deepEqual(
    funnel.rows.map((r) => r.value),
    [8, 6, 4],
  )
  assert.equal((await tile("year_in_review", 2)).rows[0].value, 62.5)
  assert.equal((await tile("year_in_review", 4)).rows[0].value, 80)
  assert((await tile("year_in_review", 5)).rows.length)
  const followup = await tile("year_in_review", 6)
  assert.deepEqual(
    followup.rows.map((row) => [row.Mature_participants, row.Listened]),
    [
      [4, 4],
      [2, 1],
    ],
  )
  const checkout = (await tile("year_in_review", 7)).rows[0]
  assert.deepEqual(
    [checkout.Participants, checkout.Upgraded, checkout.Gift_checkouts, checkout.Gifts_purchased],
    [6, 1, 1, 3],
  )
  const conversions = await manage("studio", {
    op: "defineMetric",
    expected: 0,
    metric: {
      kind: "people",
      key: "recap_completed",
      title: "Year in Review completions over ten days",
      windowHours: 240,
      rule: {
        event: "Year in Review Completed",
        source: "either",
        where: { year: 2026, $host: "app.example.com" },
      },
    },
  })
  const completions = await manage("studio", {
    op: "run",
    name: "metric_recap_completed",
    version: conversions.revision,
    values: {},
  })
  assert.equal(completions.rows[0].value, 4)
  const evidence = await manage("studio", {
    op: "preview",
    query: {
      name: "arm_check",
      title: "Exposure by arm",
      sql: "SELECT variant, count(*) AS n FROM experiment_facts WHERE kind='exposure' GROUP BY variant",
      params: {},
      ttlSeconds: 0,
      chart: "bar",
    },
    values: {},
  })
  assert.equal(
    evidence.rows.reduce((sum, r) => sum + r.n, 0),
    native.report.total,
  )
  const frozen = await manage("studio", {
    op: "freeze",
    name: "recurring_listeners",
    version: 1,
    values: { series_id: "sunrise" },
    key: "recurring",
  })
  assert((await api.context(users[0])).attributes.audiences.includes(frozen.ref))
  assert(!(await api.context(users[2])).attributes.audiences.includes(frozen.ref))
  console.log(
    "Studio verified 4 Series Analytics cards, Year in Review funnel, listening, retention and checkout, and a query-backed audience.",
  )
  if (serve) {
    console.log(
      "\nOpen",
      origin + "/?env=pilot",
      "and sign in to environment pilot.\nTemporary admin token",
      admin,
    )
    console.log(
      "Explore the two dashboards in Studio or look up member-0 in Event catalog. Data is discarded on exit. Press Ctrl+C to stop.",
    )
    let active = false
    const timer = setInterval(async () => {
      if (active) return
      active = true
      try {
        await manage("exports", { op: "flush" })
        await manage("studio", { op: "refresh", name: "events" })
      } catch (error) {
        console.warn(error.message)
      } finally {
        active = false
      }
    }, 5000)
    await new Promise((resolve) => {
      process.once("SIGINT", resolve)
      process.once("SIGTERM", resolve)
    })
    clearInterval(timer)
  }
} finally {
  process.chdir(original)
  await Promise.all([flags?.dispose(), ingest?.dispose()])
}
