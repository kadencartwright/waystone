import { afterAll, beforeAll, expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import { local } from "../scripts/local.ts"
import type { Config, Context } from "@waystone/core/types"
import type { Env } from "../src/worker/common.ts"
import { audiences, checkAudiences, enrich, observe, purgeAudiences } from "../src/worker/audiences.ts"

const hour = 3_600_000
const owner = "owner".repeat(8)
const secret = "secret".repeat(8)
let runtime: Awaited<ReturnType<typeof local>>
let env: Env
beforeAll(async () => {
  runtime = await local({ admin: owner, secret })
  env = {
    DB: (await runtime.getD1Database("DB")) as unknown as D1Database,
    ADMIN_TOKEN: owner,
    UNIT_SECRET: secret,
  }
})
afterAll(async () => {
  await runtime?.dispose()
})

function call(name: string, body?: unknown, role: "owner" | "viewer" = "owner") {
  const request = new Request("https://flags.test/v1/" + name + "/audiences", {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  return Effect.runPromise(
    audiences(request, env, name, { id: role, name: role, role }).pipe(
      Effect.catchTag("Fault", (f) =>
        Effect.succeed(Response.json({ error: f.message }, { status: f.status })),
      ),
    ),
  )
}
const run = Effect.runPromise
function hit(
  name: string,
  context: Context,
  event: string,
  uuid: string,
  timestamp = Date.now(),
  properties: Record<string, unknown> = {},
  sample = false,
) {
  return run(observe(env, name, context, { uuid, event, timestamp, properties }, sample))
}
const gate = (ref: string) => ({ path: "attributes.audiences", op: "contains" as const, value: ref })
const draft = (ref: string): Config => ({
  segments: { active: gate(ref) },
  flags: [
    {
      key: "layout",
      enabled: true,
      fallback: "a",
      variants: [
        { key: "a", weight: 5000, value: false },
        { key: "b", weight: 5000, value: true },
      ],
      rules: [{ name: "selected", when: { segment: "active" } }],
    },
  ],
})
const experiment = {
  id: "layout-1",
  control: "a",
  windowHours: 1,
  minPerArm: 20,
  primary: { key: "order", direction: "increase" as const, threshold: 0.01 },
}
const buyer = { id: "private-buyer-913" }
const other = { id: "other-user-314" }

it("atomically imports immutable, scoped versions without disclosing member identifiers", async () => {
  const input = { op: "create", kind: "static", key: "beta", members: [buyer.id, buyer.id] }
  expect((await call("static", input, "viewer")).status).toBe(403)
  expect((await call("static", { ...input, ttlDays: 0 })).status).toBe(400)
  expect((await call("static", { ...input, members: [" "] })).status).toBe(400)
  expect(await (await call("static", input)).json()).toEqual({ ref: "beta@1", version: 1 })
  expect(await (await call("static", { ...input, members: [other.id] })).json()).toEqual({
    ref: "beta@2",
    version: 2,
  })
  expect((await run(enrich(env, "static", buyer))).attributes?.audiences).toEqual(["beta@1"])
  expect((await run(enrich(env, "static", other))).attributes?.audiences).toEqual(["beta@2"])
  expect(
    (await run(enrich(env, "second", { ...buyer, attributes: { audiences: ["beta@1"] } }))).attributes
      ?.audiences,
  ).toEqual([])
  const report = await (await call("static", undefined, "viewer")).text()
  expect(JSON.parse(report).audiences).toHaveLength(2)
  expect(JSON.parse(report).audiences[0]).toMatchObject({ members: 1, ready: true })
  expect(report).not.toContain(buyer.id)
  const rows = await env.DB.prepare("SELECT * FROM audience_members WHERE env='static'").all<{
    subject: string
  }>()
  expect(rows.results).toHaveLength(2)
  expect(rows.results[0].subject).toMatch(/^[0-9a-f]{64}$/)
  await expect(
    env.DB.prepare("UPDATE audiences SET kind='rolling' WHERE env='static'").run(),
  ).rejects.toThrow(/immutable audience/)
  expect((await call("second", { op: "create", kind: "frozen", key: "copy", source: "beta@1" })).status).toBe(
    409,
  )
})

it("expires rolling membership on the Nth latest event, resists retries and preserves frozen membership", async () => {
  const t = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(t)
  try {
    const create = {
      op: "create",
      kind: "rolling",
      key: "readers",
      event: "read",
      windowHours: 1,
      minCount: 2,
      ttlDays: 1,
    }
    expect((await call("rolling", create)).status).toBe(201)
    const current = async () => (await run(enrich(env, "rolling", buyer))).attributes?.audiences
    await hit("rolling", buyer, "read", "before", t - 1)
    await hit("rolling", buyer, "read", "first", t)
    await hit("rolling", buyer, "read", "first", t)
    await hit("rolling", other, "read", "other", t)
    expect(await current()).toEqual([])
    clock.mockReturnValue(t + 600)
    await hit("rolling", buyer, "read", "third", t + 600)
    await hit("rolling", buyer, "read", "second", t + 200)
    expect(await current()).toEqual(["readers@1"])
    expect(
      (
        await call("rolling", {
          op: "create",
          kind: "frozen",
          key: "snapshot",
          source: "readers@1",
          ttlDays: 2,
        })
      ).status,
    ).toBe(201)
    clock.mockReturnValue(t + hour + 199)
    expect(await current()).toContain("readers@1")
    clock.mockReturnValue(t + hour + 200)
    expect(await current()).toEqual(["snapshot@1"])
    await purgeAudiences(env)
    expect(await current()).toEqual(["snapshot@1"])
    clock.mockReturnValue(t + 24 * hour)
    await expect(run(checkAudiences(env, "rolling", draft("readers@1")))).rejects.toThrow()
    await run(checkAudiences(env, "rolling", draft("snapshot@1")))
    const list = (await (await call("rolling")).json()) as { audiences: { ref: string }[] }
    expect(list.audiences.find((a: { ref: string }) => a.ref === "readers@1")).toMatchObject({
      ready: false,
      members: 0,
    })
  } finally {
    clock.mockRestore()
  }
})

it("validates transitive dependencies and prevents negative, mutable or unversioned experiment gates", async () => {
  const name = "pin"
  await call(name, {
    op: "create",
    kind: "rolling",
    key: "users",
    event: "purchase",
    windowHours: 24,
    minCount: 1,
  })
  await call(name, { op: "create", kind: "frozen", key: "users", source: "users@1" })
  const config = draft("users@1")
  await run(checkAudiences(env, name, config))
  config.flags[0].experiment = experiment
  await expect(run(checkAudiences(env, name, config))).rejects.toThrow()
  config.segments.active = gate("users@2")
  await run(checkAudiences(env, name, config))
  config.segments.active = { not: gate("users@2") }
  await expect(run(checkAudiences(env, name, config))).rejects.toThrow()
  config.segments.active = gate("users")
  await expect(run(checkAudiences(env, name, config))).rejects.toThrow()
  config.segments.active = gate("users@3")
  await expect(run(checkAudiences(env, name, config))).rejects.toThrow()
  config.segments.active = gate("users@2")
  config.flags[0].group = "workspace"
  await expect(run(checkAudiences(env, name, config))).rejects.toThrow()
})

it("projects only allowed trusted identity fields, respects field clocks, and expires deletion markers", async () => {
  const t = Date.now() - 1000
  await hit("traits", buyer, "view", "plain", t, { $set: { plan: "pro" } })
  expect((await run(enrich(env, "traits", buyer))).attributes).toEqual({ audiences: [] })
  await hit("traits", buyer, "$identify", "new", t + 200, {
    $set: { plan: "pro", country: "CA", staff: false, email: "sensitive@example.com" },
  })
  await hit("traits", buyer, "$identify", "older", t, { $set: { plan: "trial" } })
  expect((await run(enrich(env, "traits", buyer))).attributes).toEqual({
    plan: "pro",
    country: "CA",
    staff: false,
    audiences: [],
  })
  expect(
    (await run(enrich(env, "traits", { ...buyer, attributes: { country: "NZ" } }))).attributes?.country,
  ).toBe("NZ")
  await hit("traits", buyer, "$identify", "unset", t + 300, { $unset: ["plan"] })
  await hit("traits", buyer, "$identify", "stale", t + 250, { $set: { plan: "trial" } })
  expect((await run(enrich(env, "traits", buyer))).attributes?.plan).toBeUndefined()
  const clock = vi.spyOn(Date, "now").mockReturnValue(t + 31 * 24 * hour)
  try {
    expect((await run(enrich(env, "traits", buyer))).attributes).toEqual({ audiences: [] })
    await purgeAudiences(env)
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM audience_traits WHERE env='traits'").first("n"),
    ).toBe(0)
  } finally {
    clock.mockRestore()
  }
})

it("compares encrypted opt-in samples, reproduces bounded event metrics and returns only aggregate planning evidence", async () => {
  const name = "history"
  const t = Date.now() - 2 * hour
  await call(name, { op: "create", kind: "static", key: "members", members: [buyer.id, other.id] })
  const config = draft("members@1")
  config.events = {
    view: { event: "offer", source: "server", where: { surface: "web" } },
    purchase: {
      event: "payment",
      source: "server",
      valueProperty: "amount",
      idProperty: "orderId",
      where: { currency: "USD" },
    },
  }
  config.flags[0].experiment = {
    ...experiment,
    primary: { ...experiment.primary, aggregation: "sum", max: 50 },
    measurement: { exposure: "view", outcomes: { order: "purchase" } },
  }
  const request = {
    op: "preview",
    config,
    experiment: experiment.id,
    audience: "members@1",
    rates: { order: { treatment: 30 } },
  }
  expect((await call(name, request, "viewer")).status).toBe(403)
  await hit(name, { id: "private-outsider" }, "offer", "ignored", t, { surface: "web" })
  await hit(
    name,
    { ...buyer, attributes: { email: "sensitive@example.com" } },
    "offer",
    "sample1",
    t,
    { surface: "web" },
    true,
  )
  await hit(name, other, "offer", "sample2", t, { surface: "web" }, true)
  await hit(name, { id: "outsider" }, "offer", "sample3", t, { surface: "web" }, true)
  const order = { currency: "USD", amount: 30, orderId: "private-order-1" }
  await hit(name, buyer, "payment", "p1", t + 500, order, true)
  await hit(name, buyer, "payment", "p2", t + 600, order, true)
  await hit(name, buyer, "payment", "p3", t + 700, { ...order, orderId: "private-order-2", amount: 5 }, true)
  await hit(name, other, "payment", "p4", t + hour, order, true)
  await hit(name, other, "payment", "p5", t + 700, { ...order, currency: "GBP" }, true)
  const answer = await call(name, request)
  const raw = await answer.text()
  expect(answer.status, raw).toBe(200)
  expect(JSON.parse(raw)).toMatchObject({
    total: 2,
    affected: 2,
    eligible: 2,
    version: 0,
    flags: [{ key: "layout", changed: 2, entering: 2, leaving: 0 }],
    baselines: { subjects: 2, windowHours: 1, means: { order: 17.5 } },
    plan: { power: 0.8 },
  })
  expect(JSON.parse(raw).daysAtSampleRate).toBeGreaterThan(0)
  expect(raw).not.toContain("examples")
  const dbRows = JSON.stringify(
    await env.DB.batch(
      ["audience_samples", "audience_observations", "audit_log"].map((table) =>
        env.DB.prepare("SELECT * FROM " + table + " WHERE env=?").bind(name),
      ),
    ),
  )
  for (const value of [buyer.id, other.id, order.orderId, "sensitive@example.com", "private-outsider"]) {
    expect(raw).not.toContain(value)
    expect(dbRows).not.toContain(value)
  }
  expect(await (await call(name)).json()).toMatchObject({ sampleSize: 3 })
  const clock = vi.spyOn(Date, "now").mockReturnValue(t + 8 * 24 * hour)
  try {
    expect(await (await call(name, { op: "preview", config })).json()).toMatchObject({
      total: 0,
      affected: 0,
    })
  } finally {
    clock.mockRestore()
  }
})

it("keeps browser and server provenance distinct across the release, SDK and capture routes", async () => {
  const name = "secure"
  async function api(
    path: string,
    token: string,
    payload?: unknown,
    method = payload === undefined ? "GET" : "POST",
  ) {
    const result = await runtime.dispatchFetch("https://flags.test/v1/" + name + "/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Origin: "https://app.test",
      },
      body: JSON.stringify(payload),
    })
    return { status: result.status, body: (await result.json()) as Record<string, unknown> }
  }
  const key = (await api("key", owner)).body.key as string
  const config = draft("readers@1")
  const publish = { version: 0, config, message: "Target existing readers" }
  expect((await api("config", owner, publish, "PUT")).status).toBe(409)
  const audience = {
    op: "create",
    kind: "rolling",
    key: "readers",
    event: "read",
    minCount: 1,
    windowHours: 2,
  }
  expect((await api("audiences", key, audience)).status).toBe(401)
  expect((await api("audiences", owner, audience)).status).toBe(201)
  expect((await api("config", owner, publish, "PUT")).status).toBe(200)
  const session = await api("sessiontoken", key, {
    context: buyer,
    keys: ["layout"],
    origin: "https://app.test",
    allowEvents: true,
  })
  const token = session.body.token as string
  const read = { event: "read", uuid: "shared-id" }
  expect((await api("browser/capture", token, { ...read, sample: true })).status).toBe(400)
  expect((await api("browser/capture", token, read)).status).toBe(200)
  const lookup = async () =>
    (await api("context", key, { context: { ...buyer, attributes: { audiences: ["readers@1"] } } })).body
      .context
  expect(await lookup()).toMatchObject({ attributes: { audiences: [] } })
  const capture = { ...read, context: buyer, sample: true }
  expect((await api("capture", key, capture)).status).toBe(200)
  expect((await api("capture", key, capture)).body.duplicate).toBe(true)
  expect(
    (
      await api("capture", key, {
        event: "$identify",
        uuid: "identify",
        context: buyer,
        properties: { $set_once: { plan: "basic" } },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await api("capture", key, {
        event: "$identify",
        uuid: "again",
        context: buyer,
        properties: { $set_once: { plan: "staff" } },
      })
    ).status,
  ).toBe(200)
  expect(await lookup()).toMatchObject({ attributes: { audiences: ["readers@1"], plan: "basic" } })
  expect((await api("evaluate", key, { context: buyer })).body).toMatchObject({
    decisions: { layout: { rule: "selected" } },
  })
  expect((await api("audiences", owner)).body).toMatchObject({ sampleSize: 1, audiences: [{ members: 1 }] })
  expect((await api("audiences", owner, { op: "preview", config })).body).toMatchObject({
    total: 1,
    affected: 0,
  })
})
