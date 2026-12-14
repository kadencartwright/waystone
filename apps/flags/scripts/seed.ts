import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Config, Console, Data, Effect, Redacted, Schedule } from "effect"
import share from "@waystone/core/examples/share.json" with { type: "json" }
import { studioDemo, studioEvents } from "../examples/studio.ts"
import type { StudioCatalog, StudioWrite } from "@waystone/core/studio"
import { make, renderedFlags } from "@waystone/server/effect"

class SeedError extends Data.TaggedError("SeedError")<{ message: string; status?: number }> {}

const seed = Effect.gen(function* () {
  const address = yield* Config.String("WAYSTONE_LOCAL_URL")
  const admin = yield* Config.Redacted("FLAGSTONE_LOCAL_ADMIN")
  const url = URL.parse(address)
  if (
    !url ||
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return yield* new SeedError({ message: "Seeding requires a loopback Worker origin" })
  const { origin } = url
  const manage = <T = unknown>(path: string, body?: unknown, method = body ? "POST" : "GET") =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(origin + "/v1/pilot/" + path, {
          method,
          signal,
          redirect: "error",
          headers: { Authorization: "Bearer " + Redacted.value(admin), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
        if (!response.ok)
          throw new SeedError({ message: method + " " + path + " failed", status: response.status })
        return (await response.json()) as T
      },
      catch: (error) =>
        error instanceof SeedError ? error : new SeedError({ message: "Local Worker unavailable" }),
    }).pipe(Effect.timeout("10 seconds"))

  // Readiness can lag the URL assignment. Retry only the initial read.
  const { version } = yield* manage<{ version: number }>("config").pipe(
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 12 }),
  )
  if (version !== 0) return
  const { catalog, activity, audiences } = yield* Effect.all(
    {
      catalog: manage<StudioCatalog>("studio"),
      activity: manage<{ sampled: number }>("activity"),
      audiences: manage<{ audiences: unknown[] }>("audiences"),
    },
    { concurrency: "unbounded" },
  )
  if (
    activity.sampled ||
    audiences.audiences.length ||
    catalog.queries.length ||
    catalog.dashboards.length ||
    catalog.metrics.length ||
    catalog.tables.some((t) => t.kind !== "events" || t.rows !== 0)
  )
    return

  // The version check also prevents two simultaneous launches from both writing samples.
  const { key } = yield* manage<{ key: string }>("key")
  const sdk = yield* make({ origin, environment: "pilot", key })
  const claimed = yield* manage(
    "config",
    {
      version: 0,
      message: "Pilot sharing experiment",
      config: { ...share, analytics: { sampleRate: 10000, retentionDays: 30 } },
    },
    "PUT",
  ).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error._tag === "SeedError" && error.status === 409,
      () => Effect.succeed(false),
    ),
  )
  if (!claimed) return
  yield* manage("audiences", {
    op: "create",
    key: "sharers",
    kind: "rolling",
    event: "Episode Access Link Creation Resolved",
    minCount: 1,
    windowHours: 168,
  })

  const now = Date.now()
  const events = studioEvents(now)
  yield* Effect.forEach(events, ({ user_id, ...event }) => sdk.capture({ id: user_id }, event), {
    concurrency: 4,
    discard: true,
  })
  yield* Effect.forEach(
    new Set(events.map((e) => e.user_id)),
    (id) =>
      Effect.gen(function* () {
        const context = { id, attributes: { plan: "member_plus" } }
        const rendered = renderedFlags(yield* sdk.evaluate(context), [share.flags[0].key])
        yield* sdk.capture(context, {
          event: "Share Access Option Viewed",
          properties: { enabled: true },
          rendered,
          sample: true,
        })
        yield* sdk.capture(context, {
          event: "Episode Access Link Creation Resolved",
          properties: { outcome: rendered[0]?.variant === "test" ? "created" : "failed" },
        })
      }),
    { concurrency: 4, discard: true },
  )
  const { lanes } = yield* manage<{ lanes: unknown[] }>("exports", { op: "flush" })
  if (lanes.length)
    yield* Console.warn("Some pilot exports are pending. Check Lake delivery in the Event catalog.")
  yield* manage("studio", { op: "refresh", name: "events" })
  for (const action of studioDemo(now)) yield* manage("studio", action)
  if (catalog.iceberg?.some((table) => table.name === "events"))
    yield* manage("studio", {
      op: "save",
      expected: 0,
      query: {
        name: "event_counts",
        title: "Event counts · Iceberg",
        engine: "iceberg",
        chart: "bar",
        params: {},
        ttlSeconds: 60,
        sql: "SELECT event AS label, count(*) AS value FROM events GROUP BY event ORDER BY value DESC",
      },
    } satisfies StudioWrite)
  yield* Console.log("Pilot ready. Sign in with the local admin token at " + origin + "/?env=pilot")
})

NodeRuntime.runMain(seed)
