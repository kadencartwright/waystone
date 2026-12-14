import { ConfigProvider, Effect, Exit, FileSystem } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import {
  managementLayer,
  properties,
  readDeclaration,
  syncRelease,
  syncReleaseEffect,
} from "@waystone/infra/management"

const origin = "http://127.0.0.1:41234"
const token = "deployment-credential"
const release = properties(origin, {
  environment: "pilot",
  version: 0,
  message: "Pilot",
  config: { flags: [], segments: {} },
})
const settings = (target: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      FLAGSTONE_ORIGIN: target,
      FLAGSTONE_TOKEN: token,
      FLAGSTONE_RELEASE: "input.json",
    }),
  )

afterEach(() => vi.unstubAllGlobals())

it("validates the local target before opening a declaration and keeps malformed JSON private", async () => {
  const read = vi.fn(() => Effect.succeed("private content"))
  const load = (target: string) =>
    Effect.runPromise(
      readDeclaration(true, "FLAGSTONE_RELEASE").pipe(
        Effect.provide(settings(target)),
        Effect.provide(FileSystem.layerNoop({ readFileString: read })),
        Effect.flip,
      ),
    )
  expect((await load("https://remote.example")).message).toContain("loopback")
  expect(read).not.toHaveBeenCalled()
  const failure = await load(origin)
  expect(failure._tag).toBe("ConfigError")
  expect(failure.message).toContain("Invalid JSON")
  expect(failure.message).not.toContain("private content")
  expect(read).toHaveBeenCalledWith("input.json")
})

it("refuses a mismatched origin before sending a management credential", async () => {
  const send = vi.fn()
  vi.stubGlobal("fetch", send)
  const error = await Effect.runPromise(
    syncReleaseEffect(release).pipe(
      Effect.provide(managementLayer),
      Effect.provide(settings("https://remote.example")),
      Effect.flip,
    ),
  )
  expect(error).toMatchObject({
    _tag: "WaystoneRequestError",
    message: "The target must match FLAGSTONE_ORIGIN",
  })
  expect(send).not.toHaveBeenCalled()
})

it("aborts in-flight HTTP when Alchemy interrupts a reconcile", async () => {
  const send = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init!.signal!
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
  )
  vi.stubGlobal("fetch", send)
  const controller = new AbortController()
  const result = Effect.runPromiseExit(
    syncReleaseEffect(release).pipe(Effect.provide(managementLayer), Effect.provide(settings(origin))),
    { signal: controller.signal },
  )
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  const request = send.mock.calls[0][1]?.signal
  controller.abort()
  expect(Exit.hasInterrupts(await result)).toBe(true)
  expect(request?.aborted).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
})

it("keeps the Promise adapter read-only during a drift check and sanitizes HTTP failures", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 0, config: { flags: [], segments: {} } }))
    .mockResolvedValueOnce(Response.json({ error: token }, { status: 403 }))
  vi.stubGlobal("fetch", send)
  expect(await syncRelease(release, token, undefined, true)).toBeUndefined()
  await expect(syncRelease(release, token)).rejects.toMatchObject({
    status: 403,
    message: "Flagstone 403 request failed",
  })
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"])
})
