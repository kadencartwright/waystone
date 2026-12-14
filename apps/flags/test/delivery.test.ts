import * as Effect from "effect/Effect"
import { createHmac } from "node:crypto"
import { expect, it, afterAll, beforeAll, vi } from "vitest"
import { local } from "../scripts/local.ts"
import { sampleConfig, sampleContext } from "@waystone/core/sample"
import { createClient } from "@waystone/server"
import { createBrowserClient } from "@waystone/browser"
import { FlagstoneWebProvider } from "@waystone/browser/openfeature"
import { drainHooks } from "../src/worker/hooks.ts"

const ADMIN_TOKEN = "a".repeat(45),
  UNIT_SECRET = "u".repeat(45),
  WEBHOOK_HOSTS = "hooks.example"
const app = "https://app.example"
let runtime: Awaited<ReturnType<typeof local>>
let origin: string
beforeAll(async () => {
  runtime = await local({ admin: ADMIN_TOKEN, secret: UNIT_SECRET, webhookHosts: WEBHOOK_HOSTS })
  origin = (await runtime.ready).origin
})
afterAll(async () => runtime?.dispose())
const call = (path: string, body?: unknown, token = ADMIN_TOKEN, method = body ? "PUT" : "GET", from = app) =>
  fetch(origin + "/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + token, Origin: from, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
const unpack = async (r: Response) => {
  expect(r.status).toBe(200)
  return r.json() as Promise<any>
}
const setup = async (name: string, tracking = true) => {
  const config = structuredClone(sampleConfig)
  config.flags[3].browser = true
  config.flags[1].browser = true
  if (tracking) config.analytics = { sampleRate: 10000, retentionDays: 2 }
  await unpack(await call(name + "/config", { version: 0, config, message: "initial" }))
  const { key } = await unpack(await call(name + "/key"))
  const client = createClient({ origin, key, environment: name })
  const session = () =>
    client.browserSession(sampleContext, { origin: app, keys: config.flags.map((f) => f.key) })
  const options = {
    origin,
    environment: name,
    session,
    fetch: ((url, init) =>
      fetch(url, { ...init, headers: { ...init?.headers, Origin: app } })) as typeof fetch,
  }
  return { client, session, config, options, key }
}

it("restricts browser credentials to a subject, environment, origin and explicitly selected flags", async () => {
  const { session, client } = await setup("private")
  const { token } = await session()
  const preflight = await call("private/browser", undefined, "", "OPTIONS")
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(app)
  const response = await call("private/browser", { context: { id: "others" }, explain: true }, token, "POST")
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(app)
  const safe = await unpack(response)
  expect(Object.keys(safe.decisions)).toEqual(["search-layout", "checkout-offer"])
  expect(safe.decisions["checkout-offer"].variant).toBe("week")
  expect(JSON.stringify(safe)).not.toMatch(
    /Pro teams|trial-length|visitor-42|compact results|North America|workspace|country|trace|rule|unit/,
  )
  expect((await call("private/snapshot", undefined, token)).status).toBe(401)
  expect((await call("private/browser", {}, token, "POST", "https://other.example")).status).toBe(401)
  expect((await call("other/browser", {}, token, "POST")).status).toBe(401)
  expect((await call("private/browser", {}, token + "x", "POST")).status).toBe(401)
  expect((await call("private/browser/events", {}, token, "POST")).status).toBe(403)
  const limited = await client.browserSession(sampleContext, { origin: app, keys: ["checkout-offer"] })
  expect(
    Object.keys((await unpack(await call("private/browser", {}, limited.token, "POST"))).decisions),
  ).toEqual(["checkout-offer"])
  for (const bad of [
    { keys: [] },
    { ttlSeconds: 0 },
    { ttlSeconds: 3700 },
    { origin: "https://app.example/other" },
    { origin: "http://app.example" },
  ]) {
    await expect(
      client.browserSession(sampleContext, { origin: app, keys: ["x"], ...bad }),
    ).rejects.toMatchObject({ status: 400 })
  }
})

it("refreshes targeted values, resets on identity changes, supports OpenFeature and opt-in measurement", async () => {
  const { client, options, config } = await setup("web")
  options.session = () =>
    client.browserSession(sampleContext, {
      origin: app,
      keys: ["search-layout", "checkout-offer"],
      allowEvents: true,
    })
  const web = createBrowserClient(options)
  const changed = vi.fn()
  web.subscribe(changed)
  expect(web.variableValue("trial-days", 99)).toBe(99)
  await Promise.all([web.start(), web.refresh()])
  expect(web.variableValue("trial-days", 99)).toBe(7)
  expect(web.decision("constructor")).toBeUndefined()
  expect(changed).toHaveBeenCalledTimes(1)
  const assigned = web.decision("search-layout")!
  expect(await web.expose("search-layout", assigned)).toBe(true)
  expect(await web.track("search-layout", assigned, "task-completed")).toBe(true)
  expect(await web.track("search-layout", assigned, "task-completed")).toBe(false)
  const provider = new FlagstoneWebProvider(options)
  await provider.initialize()
  expect(provider.resolveNumberEvaluation("variable:trial-days", 0)).toMatchObject({
    value: 7,
    variant: "week",
  })
  await provider.onClose()
  config.flags[3].browser = false
  await unpack(await call("web/config", { version: 1, config, message: "Restrict" }))
  await web.refresh()
  expect(web.variableValue("trial-days", 99)).toBe(99)
  expect(changed).toHaveBeenCalledTimes(2)
  await web.refresh()
  expect(changed).toHaveBeenCalledTimes(2)
  web.reset()
  expect(web.snapshot()).toBeUndefined()
  web.close()
})

it("provides opt-in historical reach, subject lookup, release and source without storing raw values", async () => {
  const { client, options } = await setup("stats")
  await client.evaluate(sampleContext, { keys: ["checkout-offer"] })
  await client.evaluate({ id: "another" }, { keys: ["checkout-offer"] })
  const session = () =>
    client.browserSession(sampleContext, {
      origin: app,
      keys: ["search-layout", "checkout-offer"],
      allowEvents: true,
    })
  await createBrowserClient({ ...options, session }).start()
  const data = await unpack(await call("stats/analytics"))
  expect(data.totals).toEqual({ calls: 3, decisions: 4, subjects: 2 })
  expect(data.timeline).toHaveLength(1)
  expect(data.recent.map((r: any) => r.source)).toContain("browser")
  const selection = await unpack(
    await call("stats/analytics", { subjectId: "visitor-42", key: "checkout-offer" }, ADMIN_TOKEN, "POST"),
  )
  expect(selection.totals).toEqual({ calls: 2, decisions: 2, subjects: 1 })
  expect(selection.breakdown[0]).toMatchObject({ variant: "week", served: 2 })
  expect(selection.recent[0]).toMatchObject({ version: 1, rule: "Pro teams" })
  expect(JSON.stringify(data)).not.toMatch(/visitor-42|studio-18|country|Try a week|badge-style/)
  const db = await runtime.getD1Database("DB")
  const raw = await db.prepare("SELECT * FROM evaluations WHERE env='stats'").all()
  expect(JSON.stringify(raw)).not.toMatch(/visitor-42|studio-18|country|Try a week|badge-style/)
  await db.prepare("UPDATE evaluations SET expires=1 WHERE env='stats'").run()
  expect((await unpack(await call("stats/analytics"))).totals.calls).toBe(0)
  await db
    .prepare(
      "INSERT INTO evaluations(env,version,source,subject,decisions,recorded,expires) VALUES('retain',1,'server','hash','[]',unixepoch(),unixepoch()+3600)",
    )
    .run()
  const worker = await runtime.getWorker()
  expect((await worker.scheduled({ cron: "* * * * *" })).outcome).toBe("ok")
  expect(await db.prepare("SELECT COUNT(*) AS n FROM evaluations WHERE env='stats'").first("n")).toBe(0)
  expect(
    Number(await db.prepare("SELECT COUNT(*) AS n FROM evaluations WHERE env='retain'").first("n")),
  ).toBeGreaterThan(0)
  const quiet = await setup("quiet", false)
  await quiet.client.evaluate(sampleContext)
  expect((await unpack(await call("quiet/analytics"))).totals.calls).toBe(0)
  expect((await call("stats/analytics", { days: 99 }, ADMIN_TOKEN, "POST")).status).toBe(400)
})

it("signs a transactional webhook, rejects unapproved hosts and retries without duplicating successful releases", async () => {
  const env = {
    DB: (await runtime.getD1Database("DB")) as unknown as D1Database,
    ADMIN_TOKEN,
    UNIT_SECRET,
    WEBHOOK_HOSTS,
  }
  for (const url of [
    "http://hooks.example",
    "https://other.example",
    "https://hooks.example:123",
    "https://hooks.example?q=key",
    "https://localhost",
  ]) {
    expect((await call("hook/hooks", { url })).status).toBe(400)
  }
  const { secret } = await unpack(await call("hook/hooks", { url: "https://hooks.example/flagstone" }))
  await setup("hook")
  let attempt = 0
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    expect(init?.redirect).toBe("manual")
    const h = new Headers(init?.headers)
    const signature = createHmac("sha256", secret)
      .update(h.get("Flagstone-Timestamp") + "." + init?.body)
      .digest("hex")
    expect(h.get("Flagstone-Signature")).toBe("v1=" + signature)
    expect(JSON.parse(String(init?.body))).toMatchObject({
      id: "hook-1",
      type: "release.published",
      environment: "hook",
      version: 1,
    })
    return new Response(null, { status: ++attempt === 1 ? 503 : 204 })
  })
  await Effect.runPromise(
    Effect.all([drainHooks(env, send), drainHooks(env, send)], { concurrency: "unbounded" }),
  )
  expect(send).toHaveBeenCalledTimes(1)
  const { deliveries } = await unpack(await call("hook/hooks"))
  expect(deliveries[0]).toMatchObject({ attempt: 1, status: 503 })
  await env.DB.prepare("UPDATE deliveries SET due=unixepoch()").run()
  await Effect.runPromise(drainHooks(env, send))
  await Effect.runPromise(drainHooks(env, send))
  expect(send).toHaveBeenCalledTimes(2)
  const settings = await unpack(await call("hook/hooks"))
  expect(settings.deliveries[0]).toMatchObject({ attempt: 2, status: 204, due: null })
  expect(settings.secret).toBeUndefined()
  expect((await call("hook/hooks/1", { retry: true })).status).toBe(409)
})

it("authorizes personal preview variants only in signed read-only loopback sessions", async () => {
  const { key, config, client } = await setup("dev")
  const previewApp = "http://localhost:5173"
  const keys = ["checkout-offer", "search-layout"]
  const developmentOverrides = { subject: sampleContext.id, variants: { "checkout-offer": "month" } }
  const server = createClient({ origin, environment: "dev", key, developmentOverrides })
  const sessionOptions = { origin: previewApp, keys }
  const grant = await server.browserSession(sampleContext, sessionOptions)
  expect(grant.development).toBe(true)
  expect(JSON.stringify(grant)).not.toMatch(/visitor-42|checkout-offer|month/)
  const read = (token: string, body = {}) => call("dev/browser", body, token, "POST", previewApp)
  const send = vi.fn<typeof fetch>(async (url, init) =>
    fetch(url, { ...init, headers: { ...init?.headers, Origin: previewApp } }),
  )
  const options = { origin, environment: "dev", session: async () => grant, fetch: send }
  const web = createBrowserClient(options)
  await web.start()
  expect(web.snapshot()?.development).toBe(true)
  expect(web.decision("checkout-offer")).toMatchObject({ variant: "month", overridden: true })
  expect(web.variableValue("trial-days", 0)).toBe(30)
  const layout = web.decision("search-layout")!
  expect(layout.experiment).toBeUndefined()
  expect(web.rendered(keys)).toEqual([])
  expect(await web.capture({ event: "checkout" })).toBe(false)
  expect(await web.expose("search-layout", layout)).toBe(false)
  expect(await web.track("search-layout", layout, "task-completed")).toBe(false)
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ allowEvents: false })
  const provider = new FlagstoneWebProvider(options)
  await provider.initialize()
  expect(provider.resolveNumberEvaluation("variable:trial-days", 0)).toMatchObject({
    value: 30,
    reason: "STATIC",
    flagMetadata: { development: true, overridden: true },
  })
  await provider.onClose()
  const ordinary = await client.browserSession(sampleContext, sessionOptions)
  const normal = await unpack(await read(ordinary.token, { developmentOverrides }))
  expect(normal.development).toBeUndefined()
  expect(normal.decisions["checkout-offer"].variant).toBe("week")
  const fixed = await unpack(await read(grant.token, { allowEvents: true, context: { id: "other" } }))
  expect(fixed.decisions["checkout-offer"].variant).toBe("month")
  expect(JSON.stringify(fixed)).not.toMatch(/visitor-42|Pro teams|search-layout-v1|North America/)
  for (const path of ["capture", "exposures", "events"]) {
    expect(
      (await call("dev/browser/" + path, { allowEvents: true }, grant.token, "POST", previewApp)).status,
    ).toBe(403)
  }
  expect((await unpack(await call("dev/analytics"))).totals.calls).toBe(0)
  expect((await call("dev/browser", {}, grant.token, "POST", app)).status).toBe(401)
  const standard = { ...sessionOptions, context: sampleContext, developmentOverrides }
  const { key: productionKey } = await unpack(await call("production/key"))
  expect((await call("production/sessiontoken", standard, productionKey, "POST")).status).toBe(400)
  for (const input of [
    { allowEvents: true },
    { origin: "https://public.example" },
    { context: { id: "other" } },
    { keys: ["search-layout"] },
    { developmentOverrides: { subject: sampleContext.id, variants: { "checkout-offer": "unknown" } } },
    {
      keys: ["command-menu"],
      developmentOverrides: { subject: sampleContext.id, variants: { "command-menu": "on" } },
    },
  ]) {
    expect((await call("dev/sessiontoken", { ...standard, ...input }, key, "POST")).status).toBe(400)
  }
  config.flags[3].browser = false
  await unpack(await call("dev/config", { version: 1, config, message: "Make private" }))
  await expect(web.refresh()).rejects.toMatchObject({ status: 401 })
  expect(web.snapshot()).toBeUndefined()
  web.close()
})
