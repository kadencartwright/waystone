import * as Effect from "effect/Effect"
import { afterEach, expect, it, vi } from "vitest"
import { Ingestion, ingestionLayer } from "../src/worker/ingestion.ts"

const bridge = { origin: "https://collector.example", key: "b".repeat(45), erasureKey: "e".repeat(45) }
const events = { batch: [{ event: "visit" }] }
const deliver = Effect.gen(function* () {
  const ingest = yield* Ingestion
  yield* ingest.post(bridge, "pilot", events)
  yield* ingest.post(bridge, "pilot", { facts: [{ experiment: "welcome" }] })
  yield* ingest.post(bridge, "pilot", { id: "visitor", allowEvents: false, revision: 1 })
  yield* ingest.post(bridge, "pilot", { id: "visitor", op: "purge" })
})
afterEach(() => vi.unstubAllGlobals())

it("sends the same authenticated requests via a Worker binding and HTTPS", async () => {
  const network = vi.fn<typeof fetch>(async () => Response.json({}))
  const local = vi.fn<Fetcher["fetch"]>(async () => Response.json({}))
  vi.stubGlobal("fetch", network)
  await Effect.runPromise(deliver.pipe(Effect.provide(ingestionLayer({ fetch: local }))))
  expect(network).not.toHaveBeenCalled()
  await Effect.runPromise(deliver.pipe(Effect.provide(ingestionLayer())))
  for (const transport of [local, network]) {
    expect(transport).toHaveBeenCalledTimes(4)
    for (const [index, operation] of ["batch", "facts", "consent", "erasure"].entries()) {
      const request = transport.mock.calls[index][0] as Request
      expect(request.url).toBe(bridge.origin + "/internal/pilot/" + operation)
      expect(request.method).toBe("POST")
      expect(request.redirect).toBe("manual")
      expect(request.headers.get("Authorization")).toBe(
        "Bearer " + (index < 2 ? bridge.key : bridge.erasureKey),
      )
      expect(await request.json()).toEqual(
        [
          events,
          { facts: [{ experiment: "welcome" }] },
          { id: "visitor", allowEvents: false, revision: 1 },
          { id: "visitor", op: "purge" },
        ][index],
      )
    }
  }
})

it("does not replay a failed binding call over HTTPS or expose its error", async () => {
  const network = vi.fn()
  const local = vi.fn<Fetcher["fetch"]>(async () => {
    throw new Error(bridge.key)
  })
  vi.stubGlobal("fetch", network)
  const failure = await Effect.runPromise(
    deliver.pipe(Effect.provide(ingestionLayer({ fetch: local })), Effect.flip),
  )
  expect(failure).toMatchObject({ _tag: "IngestionFailure", status: 0 })
  expect(JSON.stringify(failure)).not.toContain(bridge.key)
  expect(local).toHaveBeenCalledTimes(1)
  expect(network).not.toHaveBeenCalled()
})

it("refuses to send the pilot to a live endpoint when either binding is missing", async () => {
  const { localWarehouse, localCollector } = await import("../src/worker/localTargets.ts")
  const { BasinSql, basinLayer } = await import("../src/worker/basinSql.ts")
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  const failures = await Effect.runPromise(
    Effect.gen(function* () {
      const ingest = yield* Ingestion
      const sql = yield* BasinSql
      return yield* Effect.all([
        Effect.flip(ingest.post({ ...bridge, origin: localCollector }, "pilot", events)),
        Effect.flip(sql.query({ warehouse: localWarehouse, token: "local" }, "SELECT 1")),
      ])
    }).pipe(Effect.provide(ingestionLayer()), Effect.provide(basinLayer())),
  )
  expect(failures.map((e) => e._tag)).toEqual(["IngestionFailure", "WarehouseReadError"])
  expect(fetch).not.toHaveBeenCalled()
})
