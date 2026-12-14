import { ErrorCode, OpenFeature } from "@openfeature/server-sdk"
import { Effect, Fiber, Redacted } from "effect"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { sampleConfig, sampleContext } from "@waystone/core/sample"
import { Flagstone, make, makeQueryClient, variablesFor } from "@waystone/server/effect"
import { FlagstoneProvider } from "@waystone/server/openfeature"
import type { ClientOptions } from "@waystone/server"
import { local } from "../scripts/local.ts"

const admin = "sdks-spec-admin".repeat(4)
const context = { targetingKey: sampleContext.id, ...sampleContext.attributes, groups: sampleContext.groups! }
let runtime: Awaited<ReturnType<typeof local>>
let options: ClientOptions
beforeAll(async () => {
  runtime = await local({ admin, secret: "sdks-spec-secret".repeat(4) })
  const { origin } = await runtime.ready
  const base = origin + "/v1/sdk/"
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const config = structuredClone(sampleConfig)
  config.flags.find((f) => f.key === "checkout-offer")!.browser = true
  config.flags.find((f) => f.key === "search-layout")!.experiment!.guardrails = [
    { key: "revenue", direction: "increase", threshold: 1, aggregation: "sum", currency: "USD", max: 1000 },
  ]
  const publish = await fetch(base + "config", {
    method: "PUT",
    headers,
    body: JSON.stringify({ version: 0, config, message: "SDK integration" }),
  })
  expect(publish.status).toBe(200)
  const { key } = (await (await fetch(base + "key", { headers })).json()) as { key: string }
  options = { origin, key, environment: "sdk" }
})

afterAll(async () => {
  await OpenFeature.clearProviders()
  await runtime?.dispose()
})

describe("Effect server SDK", () => {
  it("provides a typed service and shares one snapshot, with explicit measurement and browser session minting", async () => {
    const layer = Flagstone.layer({ ...options, key: Redacted.make(options.key) })
    const program = Effect.gen(function* () {
      const flags = yield* Flagstone
      const first = yield* flags.variable(sampleContext, "trial-days", 1)
      expect(first.reason).toBe("unavailable")
      expect(yield* flags.refresh()).toBe(1)
      const remote = yield* flags.evaluate(sampleContext, { fresh: true })
      expect(yield* flags.local(sampleContext)).toEqual(remote)
      expect(variablesFor(remote).allVariables()).toEqual(yield* flags.allVariables(sampleContext))
      const days: number = yield* flags.variableValue(sampleContext, "trial-days", 1)
      expect(days).toBe(7)
      const search = remote.decisions["search-layout"]
      expect(yield* flags.expose("search-layout", sampleContext, search)).toBe(true)
      expect(yield* flags.track(search.experiment!, "task-completed", search.unit!)).toBe(true)
      const order = { value: 19.99, eventId: "order-123" }
      expect(yield* flags.track(search.experiment!, "revenue", search.unit!, order)).toBe(true)
      expect(yield* flags.track(search.experiment!, "revenue", search.unit!, order)).toBe(false)
      const session = yield* flags.browserSession(sampleContext, {
        origin: "https://app.example",
        keys: ["checkout-offer"],
        ttlSeconds: 60,
      })
      expect(session.token).toMatch(/^fb1\./)
      expect(session.expiresAt).toBeGreaterThan(Date.now())
    })
    await Effect.runPromise(program.pipe(Effect.provide(layer)))
  })

  it("uses the typed failure channel for configuration, local reads and request status", async () => {
    const issue = await Effect.runPromise(
      make({ ...options, origin: "http://insecure.test" }).pipe(Effect.flip),
    )
    expect(issue._tag).toBe("FlagstoneConfigError")
    const flags = await Effect.runPromise(make({ ...options, environment: "wrong" }))
    const missing = await Effect.runPromise(flags.local(sampleContext).pipe(Effect.flip))
    expect(missing._tag).toBe("FlagstoneLocalError")
    const denied = await Effect.runPromise(
      flags
        .evaluate(sampleContext)
        .pipe(
          Effect.catchTag("FlagstoneRequestError", ({ operation, status }) =>
            Effect.succeed({ operation, status }),
          ),
        ),
    )
    expect(denied).toEqual({ operation: "evaluate", status: 401 })
  })

  it("initializes the managed snapshot and cancels its refresh when the scope closes", async () => {
    let observed!: () => void
    const refreshing = new Promise<void>((resolve) => {
      observed = resolve
    })
    let interrupted = false
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (fetcher.mock.calls.length === 1) return Response.json({ version: 1, config: sampleConfig })
      return await new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => {
          interrupted = true
          reject(new Error("cancelled"))
        })
        observed()
      })
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const flags = yield* Flagstone
        expect((yield* flags.local(sampleContext)).version).toBe(1)
        yield* Effect.promise(() => refreshing)
      }).pipe(Effect.provide(Flagstone.layer({ ...options, fetch: fetcher, refreshIntervalMs: 5 }))),
    )
    expect(interrupted).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("is lazy and aborts in-flight fetch when an evaluating fiber is interrupted", async () => {
    let observed!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>((resolve) => {
      observed = resolve
    })
    const fetcher = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!
          signal.addEventListener("abort", () => reject(new Error("cancelled")))
          observed(signal)
        }),
    )
    const flags = await Effect.runPromise(make({ ...options, fetch: fetcher }))
    const evaluation = flags.evaluate(sampleContext)
    expect(fetcher).not.toHaveBeenCalled()
    const fiber = Effect.runFork(evaluation)
    const signal = await started
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(signal.aborted).toBe(true)
  })
})

describe("Effect named queries", () => {
  const settings = {
    origin: "https://analytics.example",
    environment: "pilot",
    key: Redacted.make("wq_" + "a".repeat(64)),
    name: "play_count",
    params: { event: "text", days: "number" },
    version: 4,
  } as const
  const values = { event: "Play", days: 14 }
  const result = {
    columns: ["count"],
    rows: [{ count: 18 }],
    version: 4,
    dataAt: 100,
    executedAt: 110,
    cached: false,
    truncated: false,
  }

  it("preserves the pinned revision, typed parameters and decoded rows", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(result))
    const query = await Effect.runPromise(
      makeQueryClient({
        ...settings,
        fetch: fetcher,
        decode: (row) => Number(row.count),
      }),
    )
    const program = query(values, { refresh: true })
    expect(fetcher).not.toHaveBeenCalled()
    const output = await Effect.runPromise(program)
    const counts: number[] = output.rows
    expect(counts).toEqual([18])
    expect(output.version).toBe(4)
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe("https://analytics.example/v1/pilot/queries/play_count")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + Redacted.value(settings.key))
    expect(JSON.parse(String(init?.body))).toEqual({ version: 4, values, refresh: true })
  })

  it("interrupts an active query through its AbortSignal", async () => {
    const fetcher = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")))
        }),
    )
    const query = await Effect.runPromise(makeQueryClient({ ...settings, fetch: fetcher }))
    const fiber = Effect.runFork(query(values))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const signal = fetcher.mock.calls[0][1]?.signal
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(signal?.aborted).toBe(true)
  })

  it("uses the SDK validators and masks configuration, transport and decoder diagnostics", async () => {
    const badConfig = await Effect.runPromise(
      makeQueryClient({ ...settings, key: "private" }).pipe(Effect.flip),
    )
    expect(badConfig._tag).toBe("QueryConfigError")
    expect(badConfig.message).not.toContain("private")
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("private transport"))
      .mockResolvedValueOnce(Response.json(result))
    const query = await Effect.runPromise(
      makeQueryClient({
        ...settings,
        fetch: fetcher,
        decode: () => {
          throw new Error("private row")
        },
      }),
    )
    for (const input of [{ ...values, days: Number.NaN }, values, values]) {
      const error = await Effect.runPromise(query(input).pipe(Effect.flip))
      expect(error._tag).toBe("QueryRequestError")
      expect(error.message).not.toContain("private")
    }
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})

describe("OpenFeature server provider", () => {
  it("resolves flags and typed variables through the official SDK without one request per key", async () => {
    const fetcher = vi.fn<typeof fetch>((url, init) => fetch(url, init))
    const provider = new FlagstoneProvider({ ...options, fetch: fetcher })
    await OpenFeature.setProviderAndWait("flagstone-spec", provider)
    const client = OpenFeature.getClient("flagstone-spec")
    const details = await client.getObjectDetails("search-layout", {}, context)
    expect(details).toMatchObject({
      value: { layout: "grid", rows: 12 },
      variant: "compact",
      reason: "SPLIT",
      flagMetadata: { version: 1, flag: "search-layout", experiment: "search-layout-v1" },
    })
    expect(await client.getBooleanValue("command-menu", false, { ...context, staff: true })).toBe(true)
    expect(await client.getNumberValue("variable:trial-days", 0, context)).toBe(7)
    expect(await client.getStringValue("variable:checkout-label", "fallback", context)).toBe("Try a week")
    expect(await client.getBooleanValue("variable:show-badge", false, context)).toBe(true)
    expect(await client.getObjectValue("variable:badge-style", {}, context)).toEqual({ tone: "blue" })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(await client.getNumberDetails("variable:checkout-label", 42, context)).toMatchObject({
      value: 42,
      reason: "ERROR",
      errorCode: ErrorCode.TYPE_MISMATCH,
    })
    expect((await client.getBooleanDetails("missing", false, context)).errorCode).toBe(
      ErrorCode.FLAG_NOT_FOUND,
    )
    expect((await client.getBooleanDetails("toString", false, context)).errorCode).toBe(
      ErrorCode.FLAG_NOT_FOUND,
    )
    expect((await client.getBooleanDetails("command-menu", false, {})).errorCode).toBe(
      ErrorCode.TARGETING_KEY_MISSING,
    )
    expect(
      (await client.getBooleanDetails("command-menu", false, { targetingKey: "u", groups: "invalid" }))
        .errorCode,
    ).toBe(ErrorCode.INVALID_CONTEXT)
  })

  it("keeps code defaults for disabled variables and revalidates snapshots after five seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10000)
    try {
      const disabled = structuredClone(sampleConfig)
      disabled.flags.find((f) => f.key === "checkout-offer")!.enabled = false
      const fetcher = vi.fn<typeof fetch>(async (): Promise<Response> =>
        Response.json({
          version: fetcher.mock.calls.length,
          config: fetcher.mock.calls.length === 1 ? disabled : sampleConfig,
        }),
      )
      const provider = new FlagstoneProvider({ ...options, fetch: fetcher })
      await Promise.all([provider.initialize(), provider.initialize()])
      expect(await provider.resolveNumberEvaluation("variable:trial-days", 99, context)).toMatchObject({
        value: 99,
        reason: "DISABLED",
      })
      expect(fetcher).toHaveBeenCalledOnce()
      clock.mockReturnValue(15001)
      expect(await provider.resolveNumberEvaluation("variable:trial-days", 99, context)).toMatchObject({
        value: 7,
        reason: "SPLIT",
      })
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })
})
