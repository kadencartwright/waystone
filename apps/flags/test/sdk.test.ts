import { afterEach, expect, it, vi } from "vitest"
import { createClient } from "@waystone/server"
import { sampleConfig, sampleContext } from "@waystone/core/sample"

const settings = { origin: "https://flags.example", key: "fs_test", environment: "prod" }
afterEach(() => vi.restoreAllMocks())

it("keeps the latest snapshot and freshness when requests finish out of order", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
  let resolveFirst!: (r: Response) => void
  const first = new Promise<Response>((resolve) => {
    resolveFirst = resolve
  })
  let count = 0
  const sdk = createClient({
    ...settings,
    fetch: async () => (++count === 1 ? first : Response.json({ config: sampleConfig, version: 1 })),
  })
  const stale = sdk.refresh()
  clock.mockReturnValue(5000)
  await sdk.refresh()
  resolveFirst(Response.json({ config: sampleConfig, version: 1 }))
  await stale
  expect(sdk.local(sampleContext, { maxAgeMs: 1000 }).version).toBe(1)
  clock.mockReturnValue(6500)
  expect(() => sdk.local(sampleContext, { maxAgeMs: 1000 })).toThrow("expired")
})

it("keeps secrets off insecure transports and refuses to follow redirects", async () => {
  expect(() => createClient({ ...settings, origin: "http://flags.example" })).toThrow("HTTPS")
  expect(() => createClient({ ...settings, key: "admin" })).toThrow("SDK key")
  const client = createClient({
    ...settings,
    fetch: async (_url, init) => {
      expect(init?.redirect).toBe("error")
      return Response.json({ error: "Denied" }, { status: 401 })
    },
  })
  await expect(client.evaluate(sampleContext)).rejects.toMatchObject({ status: 401, message: "Denied" })
})

it("uses code defaults for absent or expired snapshots, missing keys and type mismatches", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(3000)
  const send = vi.fn(async () => Response.json({ version: 1, config: sampleConfig }))
  const sdk = createClient({ ...settings, fetch: send })
  expect(sdk.variable(sampleContext, "trial-days", 99)).toEqual({
    key: "trial-days",
    value: 99,
    reason: "unavailable",
    isDefaulted: true,
  })
  expect(sdk.allVariables(sampleContext)).toEqual({})
  await sdk.refresh()
  expect(sdk.variableValue(sampleContext, "trial-days", 99)).toBe(7)
  expect(sdk.variable(sampleContext, "trial-days", "none")).toMatchObject({
    value: "none",
    isDefaulted: true,
    reason: "type-mismatch",
    flagKey: "checkout-offer",
    variant: "week",
  })
  expect(sdk.variableValue(sampleContext, "unknown", false)).toBe(false)
  // Legacy JSON payload properties never become variables implicitly.
  expect(sdk.variableValue(sampleContext, "layout", "unset")).toBe("unset")
  const style = sdk.variableValue(sampleContext, "badge-style", {})
  style.tone = "amber"
  expect(sdk.allVariables(sampleContext)).toEqual({
    "checkout-label": "Try a week",
    "trial-days": 7,
    "show-badge": true,
    "badge-style": { tone: "blue" },
  })
  clock.mockReturnValue(33001)
  expect(sdk.variableValue(sampleContext, "trial-days", 99)).toBe(99)
  expect(send).toHaveBeenCalledOnce()
})

it("switches ownership on refresh and uses defaults for unmatched flags even with a raw fallback", async () => {
  const first = structuredClone(sampleConfig)
  const source = first.flags[3]
  source.rules = []
  const next = structuredClone(first)
  next.flags[3].key = "new-owner"
  next.flags[3].rules = [{ name: "Use baseline", when: { all: [] }, variant: "standard" }]
  let version = 0
  const sdk = createClient({
    ...settings,
    fetch: async () => Response.json({ version: ++version, config: version === 1 ? first : next }),
  })
  await sdk.refresh()
  expect(sdk.local(sampleContext).decisions["checkout-offer"].variant).toBe("standard")
  expect(sdk.variable(sampleContext, "trial-days", 42)).toMatchObject({
    value: 42,
    isDefaulted: true,
    reason: "not-served",
  })
  await sdk.refresh()
  expect(sdk.variable(sampleContext, "trial-days", 42)).toMatchObject({
    value: 0,
    flagKey: "new-owner",
    isDefaulted: false,
    reason: "assigned",
  })
  expect(sdk.variableValue(sampleContext, "show-badge", true)).toBe(false)
})
