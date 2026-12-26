import * as Effect from "effect/Effect"
import { afterEach, expect, it, vi } from "vitest"
import { BasinSql, basinLayer } from "../src/worker/basinSql.ts"
import { Lake, type State } from "../src/worker/lake.ts"
import { pullSourceEffect } from "../src/worker/sources.ts"

const account = "f".repeat(32)
const connection = { warehouse: account + "_eu_my-bucket", token: "private-token" }
const raw = JSON.stringify({
  pilot: { users: { ...connection, kind: "iceberg", table: "waymark.users", columns: { n: "INTEGER" } } },
})
const response = () => Response.json({ success: true, result: { rows: [{ n: 3 }] } })
const pull = (binding: Fetcher) =>
  Effect.runPromise(pullSourceEffect(raw, "pilot", "users").pipe(Effect.provide(basinLayer(binding))))
const query = Effect.gen(function* () {
  const client = yield* BasinSql
  return yield* client.query(connection, "SELECT 1")
})
afterEach(() => vi.unstubAllGlobals())

it("sends interactive queries and bounded source pulls through the same bound Basin API", async () => {
  const network = vi.fn()
  vi.stubGlobal("fetch", network)
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => response())
  const binding = { fetch } as unknown as Fetcher
  const lake = new Lake({} as State, {})
  const result = await Effect.runPromise(
    lake
      .query(
        "pilot",
        { ...connection, datasets: {}, reports: {} },
        {
          engine: "iceberg",
          name: "counts",
          title: "Counts",
          chart: "table",
          params: {},
          ttlSeconds: 0,
          sql: "SELECT count(*) AS n FROM events",
        },
        0,
        {},
        undefined,
        true,
      )
      .pipe(Effect.provide(basinLayer(binding))),
  )
  expect(result.rows).toEqual([{ n: 3 }])
  expect((await pull(binding)).rows).toEqual(result.rows)
  expect(network).not.toHaveBeenCalled()
  // A report on events first checks the repeats cutoff and denial snapshot.
  expect(fetch).toHaveBeenCalledTimes(4)
  for (const [url, init] of fetch.mock.calls) {
    expect(url.href).toBe(
      `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/eu_my-bucket`,
    )
    expect(init).toMatchObject({ method: "POST", redirect: "manual" })
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + connection.token)
    const body = JSON.parse(String(init.body))
    expect(body.warehouse).toBe(connection.warehouse)
    expect(body.query).toContain("'pilot'")
  }
})

it("never falls through a failing binding or publishes a truncated snapshot", async () => {
  const network = vi.fn()
  vi.stubGlobal("fetch", network)
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("secret", { status: 503 }))
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(Response.json({ success: true, result: { rows: [], truncated: true } }))
    .mockResolvedValueOnce(new Response("secret", { status: 503, headers: { "Retry-After": "60" } }))
  const binding = { fetch } as unknown as Fetcher
  expect((await pull(binding)).rows).toEqual([{ n: 3 }])
  await expect(pull(binding)).rejects.toThrow("does not match its schema")
  await expect(pull(binding)).rejects.toThrow(/^Source returned HTTP 503$/)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(network).not.toHaveBeenCalled()
})

it("cancels the response body at the byte limit and reports a typed, sanitized failure", async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1))
    },
    cancel,
  })
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body)),
  )
  const error = await Effect.runPromise(query.pipe(Effect.provide(basinLayer()), Effect.flip))
  expect(error).toMatchObject({ _tag: "WarehouseReadError", reason: "oversized" })
  expect(JSON.stringify(error)).not.toContain(connection.token)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(body.locked).toBe(false)
})

it("interrupts in-flight transport without retrying on the public network", async () => {
  const fetch = vi.fn((_url: URL, init: RequestInit) => {
    if (init.signal?.aborted) throw Error("Already interrupted")
    return new Promise<Response>(() => {})
  })
  const ctrl = new AbortController()
  const program = query.pipe(Effect.provide(basinLayer({ fetch } as unknown as Fetcher)))
  const exit = Effect.runPromiseExit(program, { signal: ctrl.signal })
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  const signal = fetch.mock.calls[0][1].signal!
  ctrl.abort()
  expect((await exit)._tag).toBe("Failure")
  expect(signal.aborted).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it("interrupts a stalled body read and releases the reader", async () => {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({ cancel })
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body)),
  )
  const ctrl = new AbortController()
  const exit = Effect.runPromiseExit(query.pipe(Effect.provide(basinLayer())), { signal: ctrl.signal })
  await vi.waitFor(() => expect(body.locked).toBe(true))
  ctrl.abort()
  expect((await exit)._tag).toBe("Failure")
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(body.locked).toBe(false)
})

it("rejects the silent 500-row Basin cap even without a truncation flag", async () => {
  const fetch = async () => Response.json({ success: true, result: { rows: Array(500).fill({ n: 1 }) } })
  const error = await Effect.runPromise(
    query.pipe(Effect.provide(basinLayer({ fetch } as unknown as Fetcher)), Effect.flip),
  )
  expect(error.reason).toBe("incomplete")
})
