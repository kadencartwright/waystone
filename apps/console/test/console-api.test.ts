import { Effect, Fiber, Redacted, Schema } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { sampleConfig } from "@waystone/core/sample"
import { Snapshot, transport } from "../src/api"
import { StudioCatalogSchema } from "../src/studio-schema"
import { FetchHttpClient, HttpClient } from "effect/http"
const request = (...args: Parameters<ReturnType<typeof transport>["request"]>) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    return yield* transport(client, Redacted.make("example"), "https://console.invalid").request(...args)
  }).pipe(Effect.provide(FetchHttpClient.layer))

const session = { env: "staging", scope: "session" }

describe("console requests", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("validates nested targeting rules without rejecting draft flags", () => {
    const valid = Schema.is(Snapshot)
    expect(valid({ version: 1, config: sampleConfig })).toBe(true)
    const flag = sampleConfig.flags[0]
    const config = { flags: [{ ...flag, key: "" }], segments: {} }
    expect(valid({ version: 1, config })).toBe(true)
    expect(valid({ version: 1, config: { ...config, segments: { all: { not: { any: [null] } } } } })).toBe(
      false,
    )
    expect(valid({ version: 1, config: { ...config, flags: [{ ...flag, variants: [{}] }] } })).toBe(false)
  })

  it("rejects malformed versioned reports before rendering the catalog", () => {
    const valid = Schema.is(StudioCatalogSchema)
    const catalog = { admin: true, tables: [], dashboards: [], sources: [], metrics: [] }
    const saved = {
      name: "test",
      title: "Report",
      version: 1,
      createdAt: 1,
      sql: "select 1",
      params: {},
      chart: "table",
      ttlSeconds: 60,
    }
    expect(valid({ ...catalog, queries: [saved] })).toBe(true)
    expect(valid({ ...catalog, queries: [{ ...saved, params: { count: "integer" } }] })).toBe(false)
    expect(
      valid({ ...catalog, queries: [{ ...saved, insight: { kind: "trend", days: 1, events: ["play"] } }] }),
    ).toBe(false)
  })

  it("starts lazily and sends the authenticated Studio request exactly once", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ rows: [] }))
    vi.stubGlobal("fetch", fetch)
    const body = { op: "preview" }
    const preview = request(session, "studio", body, "POST")
    expect(fetch).not.toHaveBeenCalled()
    await expect(Effect.runPromise(preview)).resolves.toEqual({ rows: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toBe("https://console.invalid/v1/staging/studio")
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" })
    const headers = new Headers(init.headers)
    expect(headers.get("authorization")).toBe("Bearer example")
    expect(headers.get("content-type")).toContain("application/json")
    expect(new TextDecoder().decode(init.body)).toBe(JSON.stringify(body))
  })

  it("preserves HTTP errors and hides malformed responses and raw transport failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: "Revision has changed." }, { status: 409 }))
        .mockResolvedValueOnce(new Response("unexpected internal details"))
        .mockRejectedValueOnce(new Error("internal details")),
    )
    const load = request(session, "config")
    await expect(Effect.runPromise(load)).rejects.toMatchObject({
      _tag: "RequestError",
      status: 409,
      message: "Revision has changed.",
    })
    await expect(Effect.runPromise(load)).rejects.toMatchObject({
      _tag: "RequestError",
      message: "Unexpected response from the server.",
    })
    await expect(Effect.runPromise(load)).rejects.toMatchObject({
      _tag: "RequestError",
      message: "Unable to reach the server. Check your connection and retry.",
    })
  })

  it("checks response schemas before publishing state and never echoes invalid fields", async () => {
    const invalid = { key: 42, detail: "sensitive" }
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(Response.json(invalid)).mockResolvedValueOnce(Response.json(invalid)),
    )
    const program = Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const { read, run } = transport(client, Redacted.make("example"), "https://console.invalid")
      const Key = Schema.Struct({ key: Schema.NonEmptyString })
      for (const response of [
        read(Key)(session, "key"),
        run(Key)(session, { op: "key", name: "members", version: 1 }),
      ]) {
        const error = yield* Effect.flip(response)
        expect(error._tag).toBe("RequestError")
        expect(error.message).toBe("Unexpected response from the server.")
      }
    })
    await Effect.runPromise(program.pipe(Effect.provide(FetchHttpClient.layer)))
  })

  it("interrupts a pending body read and never publishes a stale result", async () => {
    let reading!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>((resolve) => {
      reading = resolve
    })
    vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => ({
      status: 200,
      headers: new Headers(),
      arrayBuffer: () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          reading(signal)
        }),
    }))
    const publish = vi.fn()
    const fiber = Effect.runFork(
      request(session, "config").pipe(Effect.match({ onSuccess: publish, onFailure: publish })),
    )
    const signal = await started
    expect(signal.aborted).toBe(false)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(signal.aborted).toBe(true)
    expect(publish).not.toHaveBeenCalled()
  })
})
