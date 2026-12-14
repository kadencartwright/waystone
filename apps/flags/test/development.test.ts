import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { sampleConfig, sampleContext } from "@waystone/core/sample"
import { createClient, renderedFlags, variablesFor } from "@waystone/server"
import { createBrowserClient } from "@waystone/browser"
import { FlagstoneProvider } from "@waystone/server/openfeature"
import { make } from "@waystone/server/effect"

const alice = { ...sampleContext, id: "alice" }
const bob = { ...sampleContext, id: "bob" }

function fixture() {
  const config = structuredClone(sampleConfig)
  config.flags[0].enabled = false
  config.flags[3].rules = []
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ config, version: 12 }))
  const variants = { "command-menu": "on", "checkout-offer": "month" }
  return {
    origin: "https://flags.example",
    environment: "development",
    key: "fs_test",
    developmentOverrides: { subject: "alice", variants },
    fetch,
  }
}

describe("personal development overrides", () => {
  it("scopes a whole variant and prerequisites to one client and one developer, even in the same group", async () => {
    const options = fixture()
    const dev = createClient(options)
    const other = createClient({ ...options, developmentOverrides: undefined })
    options.developmentOverrides.subject = "bob"
    options.developmentOverrides.variants["checkout-offer"] = "week"
    await dev.refresh()
    await other.refresh()
    expect(dev.local(alice, { keys: ["menu-shortcuts"] }).decisions["menu-shortcuts"].variant).toBe("visible")
    expect(dev.local(bob).decisions["menu-shortcuts"].variant).toBe("hidden")
    expect(other.local(alice).decisions["menu-shortcuts"].variant).toBe("hidden")
    const result = dev.local(alice, { explain: true })
    expect(result.decisions["checkout-offer"]).toMatchObject({
      reason: "override",
      variant: "month",
      rule: "Personal override",
    })
    expect(dev.variableValue(alice, "trial-days", 99)).toBe(30)
    expect(dev.allVariables(alice)).toEqual(variablesFor(result).allVariables())
    expect(dev.variableValue(bob, "trial-days", 99)).toBe(99)
    expect(other.variableValue(alice, "trial-days", 99)).toBe(99)
    const style = dev.variableValue(alice, "badge-style", {})
    style.tone = "orange"
    expect(dev.variableValue(alice, "badge-style", {})).toEqual({ tone: "green" })
  })

  it("evaluates locally without granting a public origin or producing telemetry or experiment evidence", async () => {
    const options = fixture()
    const dev = createClient(options)
    const result = await dev.evaluate(alice)
    expect(result.development).toBe(true)
    expect(result.decisions["search-layout"].rule).toBe("North America")
    expect(result.decisions["search-layout"]).not.toHaveProperty("experiment")
    expect(result.decisions["search-layout"]).not.toHaveProperty("unit")
    expect(renderedFlags(result, Object.keys(result.decisions))).toEqual([])
    const foreign = { ...result.decisions["search-layout"], experiment: "search-layout-v1" }
    expect(await dev.expose("search-layout", alice, foreign)).toBe(false)
    expect(await dev.track("search-layout-v1", "task-completed", alice.id)).toBe(false)
    await expect(dev.capture(alice, { event: "purchase" })).rejects.toThrow("read-only")
    await expect(dev.identify(alice)).rejects.toThrow("read-only")
    await expect(
      dev.browserSession(alice, { origin: options.origin, keys: ["search-layout"] }),
    ).rejects.toThrow("read-only")
    expect(options.fetch).toHaveBeenCalledOnce()
    expect(options.fetch.mock.calls[0][0]).toBe("https://flags.example/v1/development/snapshot")
    expect(options.fetch.mock.calls[0][1]?.body).toBeUndefined()
  })

  it("checks the target environment and validates every selection against each new snapshot", async () => {
    const options = fixture()
    for (const environment of ["prod", "production", "dev-prod", "staging"]) {
      expect(() => createClient({ ...options, environment })).toThrow("environment")
    }
    expect(options.fetch).not.toHaveBeenCalled()
    const dev = createClient({
      ...options,
      developmentOverrides: {
        subject: "alice",
        variants: { "search-layout": "compact" },
      },
    })
    const result = await dev.evaluate(alice)
    expect(result.decisions["search-layout"]).toMatchObject({ reason: "override", variant: "compact" })
    expect(result.decisions["search-layout"]).not.toHaveProperty("experiment")
    const next = structuredClone(sampleConfig)
    next.flags[1].variants[1].key = "grid"
    options.fetch.mockResolvedValueOnce(Response.json({ version: 13, config: next }))
    await expect(dev.evaluate(alice, { fresh: true })).rejects.toThrow("Unknown flag or variant")
    const invalid = createClient({
      ...options,
      developmentOverrides: {
        subject: "bob",
        variants: { missing: "no" },
      },
    })
    await expect(invalid.refresh()).rejects.toThrow("missing")
  })

  it("prevents silent browser renewal into a measured session", async () => {
    const expiresAt = Date.now() + 4000
    const session = vi.fn().mockResolvedValue({ token: "fb1.ordinary", expiresAt })
    session.mockResolvedValueOnce({ token: "fb1.preview", expiresAt, development: true })
    const send = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ version: 1, decisions: {}, expiresAt, development: true }),
    )
    const client = createBrowserClient({
      origin: "https://flags.example",
      environment: "local",
      session,
      fetch: send,
    })
    await client.start()
    expect(client.snapshot()?.development).toBe(true)
    await expect(client.refresh()).rejects.toMatchObject({ status: 409 })
    await expect(client.refresh()).rejects.toMatchObject({ status: 409 })
    expect(send).toHaveBeenCalledOnce()
    expect(client.snapshot()).toBeUndefined()
    expect(await client.capture({ event: "checkout" })).toBe(false)
    client.close()
  })

  it("works through the Effect layer and OpenFeature provider", async () => {
    const options = fixture()
    const sdk = await Effect.runPromise(make(options))
    expect((await Effect.runPromise(sdk.evaluate(alice))).development).toBe(true)
    expect(await Effect.runPromise(sdk.variableValue(alice, "trial-days", 99))).toBe(30)
    const provider = new FlagstoneProvider(options)
    const result = await provider.resolveNumberEvaluation("variable:trial-days", 99, {
      targetingKey: "alice",
    })
    expect(result).toMatchObject({
      reason: "STATIC",
      variant: "month",
      value: 30,
      flagMetadata: { development: true, overridden: true },
    })
  })
})
