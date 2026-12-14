import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import { sampleConfig, sampleContext } from "@waystone/core/sample"
import { createClient, variablesFor } from "@waystone/server"
import type { Config } from "@waystone/core/types"

const admin = "admin-".repeat(8)
const origin = "https://flags.example"
let mf: Awaited<ReturnType<typeof local>>
beforeAll(async () => {
  mf = await local({ admin, secret: "s".repeat(64) })
})
afterAll(async () => {
  await mf?.dispose()
})

function call(path: string, token = admin, body?: unknown) {
  return mf.dispatchFetch(origin + "/v1/" + path, {
    method: body === undefined ? "GET" : path.endsWith("/config") ? "PUT" : "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
async function key(name: string) {
  return ((await (await call(name + "/key")).json()) as { key: string }).key
}
async function release(name: string, version: number, config: Config = sampleConfig) {
  return call(name + "/config", admin, { version, message: "Revision " + (version + 1), config })
}
async function client(name: string) {
  return createClient({
    environment: name,
    key: await key(name),
    origin,
    fetch: async (url, init) => {
      const response = await mf.dispatchFetch(String(url), {
        method: init?.method,
        headers: init?.headers as Record<string, string>,
        body: init?.body as string,
      })
      return new Response((await response.text()) || null, {
        status: response.status,
        headers: Object.fromEntries(response.headers),
      })
    },
  })
}

describe("Worker and D1", () => {
  it("separates the control plane, environments and SDK scope", async () => {
    const sdk = await key("prod")
    expect((await call("prod/config", "x")).status).toBe(401)
    expect((await call("prod/key", sdk)).status).toBe(401)
    expect((await call("prod/config", sdk, {})).status).toBe(401)
    expect((await call("stage/snapshot", sdk)).status).toBe(401)
    expect((await call("prod/evaluate", admin, {})).status).toBe(401)
    expect((await call("prod/experiments/search-layout-v1", sdk)).status).toBe(401)
    expect((await call("prod/snapshot", sdk)).headers.get("cache-control")).toContain("no-store")
    expect(await (await call("prod/config")).json()).toEqual({
      version: 0,
      config: { flags: [], segments: {} },
    })
    expect((await release("prod", 0)).status).toBe(200)
    expect(await (await call("stage/config")).json()).toMatchObject({ version: 0 })
  })

  it("rejects malformed inputs, oversized bodies and invalid targeting without changing a release", async () => {
    const sdk = await key("input")
    expect((await call("input/evaluate", sdk, { context: { id: 42 } })).status).toBe(400)
    expect((await call("input/evaluate", sdk, { keys: 1, context: sampleContext })).status).toBe(400)
    expect((await call("input/evaluate", sdk, { context: { id: "a".repeat(65536) } })).status).toBe(413)
    const invalid = structuredClone(sampleConfig)
    invalid.flags[0].rules[0].when = { segment: "unknown" }
    expect((await release("input", 0, invalid)).status).toBe(400)
    expect((await call("input/config", admin, { config: sampleConfig, version: 0 })).status).toBe(400)
    expect(await (await call("input/history")).json()).toEqual({ history: [] })
    expect(
      (
        await mf.dispatchFetch(origin + "/v1/input/config", {
          method: "PUT",
          body: "{}",
          headers: { Authorization: "Bearer " + admin },
        })
      ).status,
    ).toBe(415)
  })

  it("enforces Draft 2020-12 in the Worker and private SDK without publishing invalid variants", async () => {
    const config = structuredClone(sampleConfig)
    const offer = config.flags[3]
    offer.variables![3].schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: { tone: { type: "string", pattern: "^(blue|green)$" } },
      properties: { tone: { $ref: "#/$defs/tone" } },
      unevaluatedProperties: false,
    }
    expect((await release("contracts", 0, config)).status).toBe(200)
    const sdk = await client("contracts")
    expect(await sdk.refresh()).toBe(1)
    const value = offer.variants[1].value as Record<string, unknown>
    value["badge-style"] = { tone: "bad" }
    const rejection = await release("contracts", 1, config)
    expect(rejection.status).toBe(400)
    expect(await rejection.text()).toContain("checkout-offer.week.badge-style")
    expect(await sdk.refresh()).toBe(1)
    expect(sdk.variableValue(sampleContext, "badge-style", {})).toEqual({ tone: "blue" })
  })

  it("publishes atomically, rejects concurrent edits and supports rollback as a new release", async () => {
    const changed = structuredClone(sampleConfig)
    changed.flags[0].enabled = false
    const race = await Promise.all([release("race", 0), release("race", 0, changed)])
    expect(race.map((r) => r.status).sort()).toEqual([200, 409])
    const first = (await (await call("race/history/1")).json()) as { config: Config }
    expect((await release("race", 1, { flags: [], segments: {} })).status).toBe(200)
    expect((await release("race", 2, first.config)).status).toBe(200)
    expect(await (await call("race/config")).json()).toEqual({ config: first.config, version: 3 })
    expect(await (await call("race/history")).json()).toMatchObject({
      history: [{ version: 3, message: "Revision 3" }, { version: 2 }, { version: 1 }],
    })
    expect((await call("race/history/4")).status).toBe(404)
  })

  it("locks weights, thresholds and transitive eligibility even through deletion and restoration", async () => {
    const config = structuredClone(sampleConfig)
    const flag = config.flags[1]
    flag.rules[0].when = { flag: "menu-shortcuts", variant: "visible" }
    expect((await release("lock", 0, config)).status).toBe(200)
    flag.description = "Reworded"
    flag.enabled = false
    expect((await release("lock", 1, config)).status).toBe(200)
    flag.experiment!.primary.threshold = 0.2
    expect((await release("lock", 2, config)).status).toBe(409)
    flag.experiment!.primary.threshold = 0.01
    flag.variants[0].weight += 1
    flag.variants[1].weight -= 1
    expect((await release("lock", 2, config)).status).toBe(409)
    flag.variants[0].weight -= 1
    flag.variants[1].weight += 1
    expect((await release("lock", 2, { flags: [], segments: {} })).status).toBe(200)
    config.segments["pro-teams"] = { all: [] }
    expect((await release("lock", 3, config)).status).toBe(409)
    flag.experiment!.id = "new-trial"
    expect((await release("lock", 3, config)).status).toBe(200)
  })

  it("returns identical local and remote decisions and refreshes private snapshots", async () => {
    const sdk = await client("parity")
    expect(() => sdk.local(sampleContext)).toThrow("refresh")
    expect(await sdk.refresh()).toBe(0)
    expect(await sdk.refresh()).toBe(0)
    expect((await release("parity", 0)).status).toBe(200)
    expect(await sdk.refresh()).toBe(1)
    expect(await sdk.refresh()).toBe(1)
    const options = { keys: ["search-layout", "unknown"], explain: true }
    const remote = await sdk.evaluate(sampleContext, options)
    expect(Object.keys(remote.decisions)).toEqual(["search-layout"])
    expect(sdk.local(sampleContext, options)).toEqual(remote)
    const payload = sdk.local(sampleContext).decisions["search-layout"].value as { rows: number }
    payload.rows = 100
    expect(sdk.local(sampleContext, options)).toEqual(remote)
    expect(
      await sdk.expose("command-menu", sampleContext, sdk.local(sampleContext).decisions["command-menu"]),
    ).toBe(false)
  })

  it("serves one typed bundle over HTTP and locally, with audience-specific and forced splits", async () => {
    const sdk = await client("offers")
    expect((await release("offers", 0)).status).toBe(200)
    await sdk.refresh()
    const staff = { id: "tester", attributes: { staff: true } }
    for (const [context, variant, expected] of [
      [staff, "month", 30],
      [sampleContext, "week", 7],
    ] as const) {
      const keys = ["checkout-offer"]
      const result = await sdk.evaluate(context, { keys, explain: true })
      expect(result).toEqual(sdk.local(context, { keys, explain: true }))
      const reader = variablesFor(result)
      expect(reader.variable("trial-days", 0)).toMatchObject({ variant, value: expected, isDefaulted: false })
      expect(reader.variableValue("show-badge", false)).toBe(true)
      expect(reader.allVariables()).toEqual(result.decisions["checkout-offer"].value)
      expect(reader.allVariables()).toEqual(sdk.allVariables(context))
      expect(reader.variableValue("trial-days", "fallback")).toBe("fallback")
    }
    const excluded = await sdk.evaluate(staff, { keys: ["command-menu"] })
    expect(variablesFor(excluded).variableValue("trial-days", 42)).toBe(42)
    const off = structuredClone(sampleConfig)
    off.flags[3].enabled = false
    expect((await release("offers", 1, off)).status).toBe(200)
    const raw = await sdk.evaluate(staff, { fresh: true })
    expect(raw.decisions["checkout-offer"].variant).toBe("standard")
    expect(variablesFor(raw).variableValue("checkout-label", "From code")).toBe("From code")
  })

  it("locks a three-arm experiment's typed cells and allows cosmetic label edits", async () => {
    const config = structuredClone(sampleConfig)
    const flag = config.flags[3]
    flag.rules = [{ name: "All", when: { all: [] } }]
    flag.experiment = {
      ...config.flags[1].experiment!,
      id: "trial-length",
      control: "standard",
      layer: undefined,
    }
    expect((await release("typed-trial", 0, config)).status).toBe(200)
    const sdk = await client("typed-trial")
    const seen = new Set<string>()
    for (let i = 0; i < 50 && seen.size < 3; i++) {
      const context = { id: "visitor-" + i }
      const result = await sdk.evaluate(context, { keys: [flag.key] })
      const decision = result.decisions[flag.key]
      expect(variablesFor(result).variable("checkout-label", "missing").variant).toBe(decision.variant)
      if (!seen.has(decision.variant)) expect(await sdk.expose(flag.key, context, decision)).toBe(true)
      seen.add(decision.variant)
    }
    expect(seen.size).toBe(3)
    expect(await (await call("typed-trial/experiments/trial-length")).json()).toMatchObject({ pending: 3 })
    flag.variables!.reverse()
    flag.variants[0].name = "New label"
    expect((await release("typed-trial", 1, config)).status).toBe(200)
    const originalValue = flag.variants[0].value
    flag.variants[0].value = flag.variants[1].value
    expect((await release("typed-trial", 2, config)).status).toBe(409)
    flag.variants[0].value = originalValue
    flag.rules[0].weights = { standard: 5000, week: 2500, month: 2500 }
    expect((await release("typed-trial", 2, config)).status).toBe(400)
  })

  it("counts once, resists forged arms, excludes incomplete windows and ignores late events", async () => {
    expect((await release("trial", 0)).status).toBe(200)
    const sdk = await client("trial")
    const decision = (await sdk.evaluate(sampleContext)).decisions["search-layout"]
    const id = decision.experiment!
    const outcome = () => sdk.track(id, "task-completed", decision.unit!)
    const report = async () => (await call("trial/experiments/" + id)).json()
    expect(await outcome()).toBe(false)
    await expect(
      sdk.expose("search-layout", sampleContext, { ...decision, variant: "forged" }),
    ).rejects.toMatchObject({ status: 409 })
    const exposures = await Promise.all(
      [1, 2, 3].map(() => sdk.expose("search-layout", sampleContext, decision)),
    )
    expect(exposures.filter(Boolean)).toHaveLength(1)
    expect((await Promise.all([outcome(), outcome()])).filter(Boolean)).toHaveLength(1)
    await expect(sdk.track(id, "fake", decision.unit!)).rejects.toMatchObject({ status: 400 })
    expect(await report()).toMatchObject({ pending: 1, report: { total: 0 } })
    const db = await mf.getD1Database("DB")
    const row = await db.prepare("SELECT * FROM enrollments WHERE env = 'trial'").first()
    expect(JSON.stringify(row)).not.toContain(sampleContext.id)
    // Advance the enrollment, without bypassing production logic for ingestion or reporting.
    await db.prepare("UPDATE enrollments SET enrolled = enrolled - 86400 WHERE env = 'trial'").run()
    expect(await sdk.track(id, "search-error", decision.unit!)).toBe(false)
    expect((await release("trial", 1, { flags: [], segments: {} })).status).toBe(200)
    expect(await report()).toMatchObject({
      pending: 0,
      report: {
        total: 1,
        arms: [
          { variant: "control", n: 0 },
          {
            variant: "compact",
            n: 1,
            metrics: [
              { conversions: 1, rate: 1 },
              { conversions: 0, rate: 0 },
            ],
          },
        ],
      },
    })
    await expect(sdk.expose("search-layout", sampleContext, decision)).rejects.toMatchObject({ status: 409 })
  })

  it("uses a group as one experimental unit across members and metrics", async () => {
    const config = structuredClone(sampleConfig)
    config.flags[1].group = "workspace"
    await release("groups", 0, config)
    const sdk = await client("groups")
    for (const id of ["first", "second"]) {
      const ctx = { ...sampleContext, id }
      const d = (await sdk.evaluate(ctx)).decisions["search-layout"]
      expect(d.unit).toBe("studio-18")
      expect(await sdk.expose("search-layout", ctx, d)).toBe(id === "first")
      expect(await sdk.track(d.experiment!, "search-error", d.unit!)).toBe(id === "first")
      expect(await sdk.track(d.experiment!, "task-completed", id)).toBe(false)
    }
    expect(await (await call("groups/experiments/search-layout-v1")).json()).toMatchObject({ pending: 1 })
  })
})
