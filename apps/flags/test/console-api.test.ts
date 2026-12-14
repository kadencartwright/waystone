import { Effect, Fiber } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { request } from "../src/console/api"

const session = { env: "staging", token: "example" }

describe("console requests", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("starts lazily and sends the authenticated Studio request exactly once", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ rows: [] }))
    vi.stubGlobal("fetch", fetch)
    const body = { op: "preview" }
    const preview = request(session, "studio", body, "POST")
    expect(fetch).not.toHaveBeenCalled()
    await expect(Effect.runPromise(preview)).resolves.toEqual({ rows: [] })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/v1/staging/studio",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        redirect: "error",
        headers: { Authorization: "Bearer example", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    )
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

  it("interrupts a pending body read and never publishes a stale result", async () => {
    let reading!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>((resolve) => {
      reading = resolve
    })
    vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => ({
      ok: true,
      json: () =>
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
