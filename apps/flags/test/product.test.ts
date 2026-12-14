import { Response } from "miniflare"
import { beforeAll, afterAll, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import pilot from "@waystone/core/examples/share.json"
import type { Config, Context } from "@waystone/core/types"
import { validateConfig } from "@waystone/core/validation"
import { evaluate } from "@waystone/core/engine"

const study = () => structuredClone(pilot) as Config
const admin = "test-owner".repeat(5)
const host = "https://example.test"
const context = { id: "acct-1", attributes: { plan: "member_plus" } }
const key = "episode-share-unlocks"
const view = { event: "Share Access Option Viewed", properties: { enabled: true } }
const order = { event: "Episode Access Link Creation Resolved", properties: { outcome: "created" } }
let runtime: Awaited<ReturnType<typeof local>>
let db: Awaited<ReturnType<typeof runtime.getD1Database>>
let origin: string
const sent: string[][] = []
beforeAll(async () => {
  runtime = await local({
    admin,
    secret: "test-secret".repeat(5),
    bridges: { delivery: { origin: "https://ingest.invalid", key: "test-bridge".repeat(4) } },
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        const { batch, facts } = (await req.json()) as { batch?: { uuid: string }[]; facts?: unknown[] }
        if (facts) return Response.json({ accepted: facts.length })
        const ids = batch!.map((row) => row.uuid)
        sent.push(ids)
        if (ids.includes("disputed")) return new Response(null, { status: 409 })
        return Response.json({ accepted: ids.length })
      },
    },
  })
  origin = (await runtime.ready).origin
  db = await runtime.getD1Database("DB")
})
afterAll(async () => runtime?.dispose())

async function call(name: string, route: string, body?: unknown, token = admin, status = 200) {
  const res = await fetch(origin + "/v1/" + name + "/" + route, {
    method: body === undefined ? "GET" : ["config", "members"].includes(route) ? "PUT" : "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Origin: host },
    body: JSON.stringify(body),
  })
  const data = (await res.json()) as any
  expect(res.status, JSON.stringify(data)).toBe(status)
  return data
}
const publish = (name: string, config: Config, version = 0, status = 200) =>
  call(name, "config", { config, version, message: "Test study" }, admin, status)
async function setup(name: string, config = study(), who: Context = context) {
  await publish(name, config)
  const { key: token } = await call(name, "key")
  const { decisions, version } = await call(name, "evaluate", { context: who }, token)
  const { variant } = decisions[key]
  const rendered = [{ key, version, variant }]
  const capture = (body: unknown, status = 200) =>
    call(name, "capture", { context: who, ...(body as object) }, token, status)
  return { token, rendered, capture }
}
const age = (name: string, ms: number) =>
  db.prepare("UPDATE enrollments SET first_ms=first_ms-? WHERE env=?").bind(ms, name).run()

it("requires an eligible render and a matching event, detects collisions and records only one credit", async () => {
  const name = "admission"
  const { token, capture, rendered } = await setup(name)
  const decision = rendered[0]
  await call(
    name,
    "exposures",
    { context, key, experiment: "share-v1", variant: decision.variant },
    token,
    409,
  )
  await call(name, "events", { unit: context.id, experiment: "share-v1", metric: "link-created" }, token, 409)
  expect((await capture({ ...view, uuid: "unseen" })).enrolled).toEqual([])
  expect(
    (await capture({ ...view, uuid: "disabled", rendered, properties: { enabled: false } })).enrolled,
  ).toEqual([])
  expect((await capture({ ...order, uuid: "early" })).credited).toEqual([])
  for (const d of [
    { ...decision, variant: "other" },
    { ...decision, version: 9 },
  ]) {
    const r = await capture({ ...view, uuid: "bad" + d.version, rendered: [d] })
    expect(r.warnings).toHaveLength(1)
    expect(r.enrolled).toEqual([])
  }
  expect(
    (await capture({ ...view, uuid: "old", timestamp: Date.now() - 600000, rendered })).warnings,
  ).toEqual(["Exposure too old for " + key])
  const row = { ...view, uuid: "real", rendered }
  const responses = await Promise.all([capture(row), capture(row)])
  expect(responses.filter((r) => r.duplicate)).toHaveLength(1)
  expect(responses.flatMap((r) => r.enrolled)).toEqual(["share-v1"])
  await capture({ ...row, event: "Something else" }, 409)
  expect((await capture({ ...row, uuid: "repeat" })).enrolled).toEqual([])
  expect((await capture({ ...order, uuid: "before", timestamp: Date.now() - 3000 })).credited).toEqual([])
  expect((await capture({ ...order, uuid: "success" })).credited).toEqual(["share-v1/link-created"])
  expect((await capture({ ...order, uuid: "second" })).credited).toEqual([])
  expect((await call(name, "experiments/share-v1")).pending).toBe(1)
  const details = await call(name, "journey", { id: context.id })
  expect(details.events.flatMap((e: any) => e.accepted).sort()).toEqual([
    "share-v1/enrollment",
    "share-v1/link-created",
  ])
  expect(JSON.stringify(details)).not.toContain(context.id)
  expect((await call("another", "journey", { id: context.id })).events).toEqual([])
  const { token: viewer } = await call(name, "members", { name: "Eve", role: "editor" }, admin, 201)
  await call(name, "journey", { id: context.id }, viewer, 403)
  await call(name, "exports", undefined, viewer, 403)
  await call(name, "analytics", { subjectId: context.id }, viewer, 403)
  const summary = await call(name, "activity", undefined, viewer)
  expect(summary.rows.find((r: any) => r.event === view.event)).toMatchObject({
    subjects: 1,
    attributions: 1,
    warned: 3,
  })
  expect(JSON.stringify(summary)).not.toContain(context.id)
  const payload = await db
    .prepare(
      "SELECT payload FROM exports WHERE env=? AND lane='batch' AND json_extract(payload,'$.uuid')='real'",
    )
    .bind(name)
    .first<string>("payload")
  expect(JSON.parse(payload!).properties).toMatchObject({
    $waystone_flags: { [key]: decision.variant },
    $waystone_version: 1,
  })
})

it("locks referenced definitions, preserves active windows after removal and ends exactly at the cutoff", async () => {
  const name = "cutoff",
    config = study()
  const { capture, rendered } = await setup(name, config)
  await capture({ ...view, rendered, uuid: "shown" })
  config.events!.other = { event: "Unrelated", source: "server" }
  await publish(name, config, 1)
  config.events!["link-created-v1"].where = { outcome: "changed" }
  await publish(name, config, 2, 409)
  await publish(name, { flags: [], segments: {} }, 2)
  const hour = 3600000
  await age(name, 24 * hour + 60000)
  const start = await db
    .prepare("SELECT first_ms FROM enrollments WHERE env=?")
    .bind(name)
    .first<number>("first_ms")
  expect((await capture({ ...order, uuid: "over", timestamp: start! + 24 * hour })).credited).toEqual([])
  expect((await capture({ ...order, uuid: "within", timestamp: start! + 24 * hour - 1 })).credited).toEqual([
    "share-v1/link-created",
  ])
  expect((await call(name, "experiments/share-v1")).pending).toBe(1)
  await age(name, hour)
  const late = await capture({
    event: order.event,
    properties: { outcome: "failed" },
    uuid: "late",
    timestamp: start! - hour + 1000,
  })
  expect(late.credited).toEqual([])
  const result = await call(name, "experiments/share-v1")
  expect(result.pending).toBe(0)
  expect(result.report.arms.find((a: any) => a.n === 1).metrics).toMatchObject([
    { conversions: 1 },
    { conversions: 0 },
  ])
  await publish(name, study(), 3)
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM metric_routes WHERE env=? AND expires_ms IS NULL")
      .bind(name)
      .first("n"),
  ).toBe(2)
})

it("binds browser captures to the minted subject, producer and flag permissions", async () => {
  const name = "provenance",
    config = study()
  config.events!["link-created-v1"].source = "server"
  const { token, capture, rendered } = await setup(name, config)
  const mint = async (allowEvents: boolean, keys = [key]) =>
    (await call(name, "sessiontoken", { keys, origin: host, context, allowEvents }, token)).token
  const row = { ...view, uuid: "same", rendered }
  const web = await mint(true)
  await call(name, "browser/capture", row, await mint(false), 403)
  await call(name, "browser/capture", row, await mint(true, ["other"]), 403)
  await call(name, "browser/capture", { ...row, context }, web, 400)
  await call(name, "browser/capture", { ...row, properties: { $set: { plan: "pro" } } }, web, 400)
  await call(
    name,
    "browser/capture",
    { ...row, properties: { $waystone_flags: { [key]: "test" } } },
    web,
    400,
  )
  expect((await call(name, "browser/capture", { ...row, timestamp: 1 }, web)).enrolled).toEqual(["share-v1"])
  const conversion = { ...order, uuid: "same-outcome" }
  expect((await call(name, "browser/capture", conversion, web)).credited).toEqual([])
  expect((await capture(conversion)).credited).toEqual(["share-v1/link-created"])
  await call("other", "capture", { ...row, context }, token, 401)
})

it("attributes numeric outcomes to the enrolled group, deduplicating IDs across members", async () => {
  const name = "group",
    config = study()
  const flag = config.flags[0]
  flag.group = "company"
  const exp = flag.experiment!
  exp.primary = { ...exp.primary, aggregation: "sum", max: 50 }
  Object.assign(config.events!["link-created-v1"], {
    valueProperty: "amount",
    idProperty: "order_id",
    source: "server",
  })
  const actor = (id: string, company = "acme") => ({ ...context, id, groups: { company: { id: company } } })
  const { capture, rendered } = await setup(name, config, actor("u1"))
  await capture({ ...view, uuid: "seen", rendered })
  const send = (uuid: string, order_id: string, who = actor("u2")) =>
    capture({
      event: order.event,
      uuid,
      context: who,
      properties: { ...order.properties, amount: 30, order_id },
    })
  expect((await send("wrong", "one", actor("u1", "now-elsewhere"))).credited).toEqual([])
  expect((await send("a", "one")).credited).toHaveLength(1)
  expect((await send("b", "one", actor("u1"))).credited).toEqual([])
  expect((await send("c", "two")).credited).toHaveLength(1)
  expect((await capture({ ...order, uuid: "missing" })).warnings).toHaveLength(1)
  await age(name, 90_000_000)
  const result = await call(name, "experiments/share-v1")
  expect(result.report.arms.find((a: any) => a.n === 1).metrics[0]).toMatchObject({
    events: 2,
    clipped: 1,
    sum: 50,
  })
  const rows = await db.prepare("SELECT payload FROM exports WHERE env=? AND lane='facts'").bind(name).all()
  expect(JSON.stringify(rows.results)).not.toContain("acme")
  const facts = rows.results.map((r) => JSON.parse(String(r.payload)))
  const group = facts.find((f) => f.kind === "exposure").unit
  const events = await db.prepare("SELECT payload FROM exports WHERE env=? AND lane='batch'").bind(name).all()
  expect(JSON.stringify(events.results)).not.toContain("acme")
  for (const row of events.results) {
    const event = JSON.parse(String(row.payload))
    const unit = event.properties.$waystone_units["share-v1"]
    expect(unit).toMatch(/^[a-f0-9]{64}$/)
    expect(unit === group).toBe(event.uuid !== "wrong")
  }
})

it("allows a single outcome to feed multiple studies with independent enrollment checks", async () => {
  const config = study(),
    other = structuredClone(config.flags[0])
  other.key = "another-flag"
  other.experiment!.id = "another-trial"
  delete other.variables
  config.flags.push(other)
  const name = "overlap"
  const { capture, rendered, token } = await setup(name, config)
  await publish(name, config, 1)
  const { decisions, version } = await call(name, "evaluate", { context }, token)
  rendered.push({ key: other.key, version, variant: decisions[other.key].variant })
  expect((await capture({ ...view, uuid: "views", rendered })).enrolled).toHaveLength(2)
  const batch = await db
    .prepare("SELECT payload FROM exports WHERE env=? AND lane='batch'")
    .bind(name)
    .first<string>("payload")
  expect(JSON.parse(batch!).properties).toMatchObject({
    $waystone_version: 2,
    $waystone_versions: { [key]: 1, [other.key]: 2 },
  })
  expect((await capture({ ...order, uuid: "one" })).credited.sort()).toEqual([
    "another-trial/link-created",
    "share-v1/link-created",
  ])
})

it("isolates a disputed event and independently delivers the release and healthy rows", async () => {
  const { capture } = await setup("delivery")
  for (const uuid of ["first", "disputed", "last"]) await capture({ ...order, uuid })
  const flushed = await call("delivery", "exports", { op: "flush" })
  expect(flushed.lanes).toMatchObject([{ lane: "batch", pending: 1, stopped: 1, lastError: 409 }])
  expect(flushed.delivered).toEqual(3)
  expect(sent).toContainEqual(["disputed"])
  expect(sent).toContainEqual(["last"])
})

it("rejects missing or ambiguous mappings before publication", () => {
  const config = study()
  delete config.events!["link-created-v1"]
  expect(() => validateConfig(config)).toThrow(/Missing outcome/)
  config.events!["link-created-v1"] = { event: view.event, source: "server" }
  expect(() => validateConfig(config)).toThrow(/distinct event names/)
  config.events!["link-created-v1"] = { event: "checkout", source: "server", valueProperty: "amount" }
  expect(() => validateConfig(config)).toThrow(/numeric outcomes/)
})

it("locks the activation rule and starts the outcome window at the first matching activation", async () => {
  const name = "triggered",
    config = study()
  const exp = config.flags[0].experiment!
  exp.inference = "bayesian"
  exp.measurement!.activation = "opened"
  config.events!.opened = { event: "Opened", source: "server", where: { valid: true } }
  exp.secondary = [{ key: "saved", threshold: 0, direction: "increase" }]
  exp.measurement!.outcomes.saved = "saved-v1"
  config.events!["saved-v1"] = { event: "Saved", source: "server" }
  const { capture, rendered } = await setup(name, config)
  const report = () => call(name, "experiments/share-v1")
  const trigger = { event: "Opened", properties: { valid: true } }
  await capture({ ...view, rendered, uuid: "exposed", timestamp: Date.now() - 5000 })
  const waiting = (await report()).report
  expect(waiting.total).toBe(0)
  expect(waiting.activations.find((x: any) => x.exposed)).toMatchObject({ waiting: 1, activated: 0 })
  expect((await capture({ ...order, uuid: "early" })).credited).toEqual([])
  expect((await capture({ ...trigger, properties: { valid: false }, uuid: "wrong" })).credited).toEqual([])
  const start = Date.now() - 1000
  expect((await capture({ ...trigger, timestamp: start, uuid: "activation" })).credited).toEqual([
    "share-v1/$activation",
  ])
  expect((await capture({ ...trigger, uuid: "repeat" })).credited).toEqual([])
  expect((await capture({ ...order, timestamp: start - 1, uuid: "before" })).credited).toEqual([])
  config.events!.opened.where = { valid: false }
  await publish(name, config, 1, 409)
  config.events!.opened.where = { valid: true }
  exp.inference = "sequential"
  await publish(name, config, 1, 409)
  await publish(name, { segments: {}, flags: [] }, 1)
  const hour = 3600000
  // Move the exposure outside its original window. The activation still has
  // almost its full window remaining and survives removal of the flag.
  await age(name, 24 * hour)
  expect((await capture({ ...order, uuid: "converted" })).credited).toEqual(["share-v1/link-created"])
  expect((await capture({ event: "Saved", uuid: "secondary" })).credited).toEqual(["share-v1/saved"])
  expect((await report()).pending).toBe(1)
  await db
    .prepare("UPDATE enrollments SET activated_ms=activated_ms-? WHERE env=?")
    .bind(25 * hour, name)
    .run()
  const result = await report()
  expect(result.pending).toBe(0)
  expect(result.report).toMatchObject({ inference: "bayesian", total: 1 })
  expect(result.report.activations.find((x: any) => x.exposed)).toMatchObject({
    waiting: 0,
    activated: 1,
    expired: 0,
  })
  expect(result.report.arms.find((x: any) => x.n).metrics).toMatchObject([
    { conversions: 1 },
    { conversions: 0 },
    { conversions: 1, secondary: true },
  ])
  expect(
    await db
      .prepare(
        "SELECT COUNT(*) AS n FROM exports WHERE env=? AND json_extract(payload,'$.metric')='$activation'",
      )
      .bind(name)
      .first("n"),
  ).toBe(1)
})

it("excludes units whose activation window has closed", async () => {
  const name = "activation-expired",
    config = study()
  const exp = config.flags[0].experiment!
  exp.measurement!.activation = "activated"
  config.events!.activated = { event: "Activated", source: "server" }
  const { capture, rendered } = await setup(name, config)
  await capture({ ...view, rendered, uuid: "shown" })
  await age(name, 25 * 3600000)
  expect((await capture({ event: "Activated", uuid: "late" })).credited).toEqual([])
  const { report, pending } = await call(name, "experiments/share-v1")
  expect(pending).toBe(0)
  expect(report.total).toBe(0)
  expect(report.activations.find((x: any) => x.exposed)).toMatchObject({
    expired: 1,
    waiting: 0,
    activated: 0,
  })
  config.events!.activated = { event: order.event, source: "server" }
  expect(() => validateConfig(config)).toThrow(/Activation and outcome/)
  config.events!.activated = { event: view.event, source: "server" }
  expect(() => validateConfig(config)).toThrow(/Exposure and activation/)
})

it("accepts a verified render across unrelated releases and keeps the served release on both facts", async () => {
  const name = "open-page"
  const { capture, rendered, token } = await setup(name)
  const config = study()
  config.flags.push({
    key: "unrelated",
    enabled: true,
    fallback: "off",
    variants: [{ key: "off", weight: 10000, value: false }],
    rules: [],
  })
  await publish(name, config, 1)
  await publish(name, config, 2)
  const session = await call(
    name,
    "sessiontoken",
    { keys: [key], origin: host, context, allowEvents: true },
    token,
  )
  const shown = await call(name, "browser/capture", { ...view, uuid: "shown-v1", rendered }, session.token)
  expect(shown).toMatchObject({ enrolled: ["share-v1"], warnings: [] })
  expect((await capture({ ...order, uuid: "success" })).credited).toEqual(["share-v1/link-created"])
  const { results } = await db.prepare("SELECT payload FROM exports WHERE env=? ORDER BY id").bind(name).all()
  const payloads = results.map((r) => JSON.parse(String(r.payload)))
  expect(payloads.find((r) => r.uuid === "shown-v1").properties).toMatchObject({
    $waystone_version: 1,
    $waystone_flags: { [key]: rendered[0].variant },
  })
  const exposure = payloads.find((r) => r.kind === "exposure")
  expect(exposure.version).toBe(1)
  expect(JSON.parse(exposure.detail).validatedVersion).toBe(3)
  expect(payloads.find((r) => r.kind === "outcome").version).toBe(1)
})

it("rejects stale renders from disabled or different studies and rechecks current targeting", async () => {
  const name = "ineligible"
  const config = study()
  const { capture, rendered } = await setup(name, config)
  const reject = async (uuid: string, version = 1, who: Context = context) => {
    const receipt = await capture({ ...view, uuid, context: who, rendered: [{ ...rendered[0], version }] })
    expect(receipt).toMatchObject({ enrolled: [], warnings: ["Unverified assignment for " + key] })
  }
  config.flags[0].enabled = false
  await publish(name, config, 1)
  await reject("paused")
  config.flags[0].enabled = true
  await publish(name, config, 2)
  await reject("never-served", 2)
  await reject("lost-eligibility", 1, { id: context.id })
  config.flags[0].experiment!.id = "replacement"
  await publish(name, config, 3)
  // Use the current variant even if the new study independently changed the assignment.
  const { variant } = evaluate(config, context)[key]
  rendered[0].variant = variant
  await reject("different-study")
})

it("bounds standalone buffering without losing Studio projections, receipts or connected retries", async () => {
  const name = "buffer"
  const { capture, rendered } = await setup(name)
  const row = { ...view, uuid: "one", rendered }
  expect((await capture(row)).enrolled).toEqual(["share-v1"])
  const status = () => call(name, "exports")
  const initial = await status()
  expect(initial.standaloneBuffer).toEqual({ maxBytes: 67108864, retentionSeconds: 259200, evicted: 0 })
  expect(initial.lanes).toMatchObject([
    { lane: "batch", pending: 1 },
    { lane: "facts", pending: 2 },
  ])
  // Simulate a full window by advancing the byte position, without writing
  // 64 MiB to D1. A previously connected row remains durable across disconnects.
  await db.prepare("UPDATE exports SET buffer_offset=NULL WHERE env=? AND lane='batch'").bind(name).run()
  await db
    .prepare("UPDATE export_windows SET tail=tail+? WHERE env=?")
    .bind(initial.standaloneBuffer.maxBytes, name)
    .run()
  await capture({ event: "order", uuid: "two" })
  expect(await status()).toMatchObject({
    standaloneBuffer: { evicted: 2 },
    lanes: [{ lane: "batch", pending: 2 }],
  })
  expect(await db.prepare("SELECT count(*) AS n FROM studio_queue WHERE env=?").bind(name).first("n")).toBe(4)
  await db.prepare("UPDATE exports SET created=unixepoch()-259201 WHERE env IN ('buffer','delivery')").run()
  const worker = await runtime.getWorker()
  expect((await worker.scheduled({ cron: "* * * * *" })).outcome).toBe("ok")
  expect(await status()).toMatchObject({
    standaloneBuffer: { evicted: 3 },
    lanes: [{ lane: "batch", pending: 1 }],
  })
  expect((await capture(row)).duplicate).toBe(true)
  expect((await call(name, "experiments/share-v1")).pending).toBe(1)
  expect(
    (
      await call(name, "studio", {
        op: "preview",
        query: {
          name: "purchases",
          title: "Count",
          ttlSeconds: 0,
          chart: "number",
          params: {},
          sql: "SELECT count(*) AS n FROM events",
        },
        values: {},
      })
    ).rows,
  ).toEqual([{ n: 2 }])
})
