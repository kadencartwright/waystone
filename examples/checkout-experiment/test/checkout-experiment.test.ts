import assert from "node:assert/strict"
import { it } from "@alchemy.run/test"
import { Story } from "@alchemy.run/domain/Story"
import { Effect } from "effect"
import { Flagship } from "@waystone/alchemy-product/Cloudflare/Flagship"
import { Observe, Recorded, studyStory } from "@waystone/alchemy-product/Domain/Study"
import {
  Study,
  observationWindow,
  type Observation,
  type Enrollment,
} from "@waystone/alchemy-product/Experiments"
import { inProcess } from "@waystone/alchemy-product/Server"
import { fastPath, flow, initial, regulars, windows } from "../src/product.ts"
import { local, shoppers } from "./local.ts"

it("counts three evaluations, two rendered units and one buyer despite retries", async () => {
  await shoppers()
})

it("cannot turn an early purchase into a conversion by retrying after activation", async () => {
  using shop = local()
  const { call } = shop
  const { view } = await call("/checkout?shopper=s3")
  await call(`/render?shopper=s3&variant=treatment&view=${view}`)
  const pay = "/purchase?shopper=s3&orderId=early"
  await call(pay)
  await call("/start?shopper=s3")
  await call(pay)
  assert.equal((await call("/report")).credited, 0)
})

it("agrees on half-open event and receipt boundaries in Story, runtime and SQL", async () => {
  using shop = local()
  const { db } = shop
  const { Unit, run } = studyStory(windows)
  const unit = "anonymous"
  const ref = Unit.ref(unit)
  const first = 100
  const activationEnd = first + windows.activation!
  const activated = activationEnd - 1
  const outcomeEnd = activated + windows.outcome
  const render = Observe.make({ unit, kind: "render", at: first, received: first, id: "view" })
  let state: Enrollment = { unit, first }
  db.run("INSERT INTO enrollments VALUES (?, 'control', ?, NULL, NULL)", [unit, first])
  const steps = [Story.when(render), Story.then(ref, Recorded.make(state))]
  const events: Observation[] = [
    { kind: "outcome", at: first, received: first, id: "early" },
    { kind: "activation", at: activationEnd, received: activationEnd, id: "end" },
    { kind: "activation", at: activated, received: activationEnd + windows.grace, id: "late" },
    { kind: "activation", at: activated, received: activationEnd + windows.grace - 1, id: "start" },
    { kind: "merge", at: activated, received: activationEnd + windows.grace, id: "account" },
    { kind: "outcome", at: activated - 1, received: activationEnd + windows.grace, id: "before" },
    { kind: "outcome", at: outcomeEnd, received: outcomeEnd, id: "end" },
    { kind: "outcome", at: outcomeEnd - 1, received: outcomeEnd + windows.grace, id: "late" },
    { kind: "outcome", at: outcomeEnd - 1, received: outcomeEnd + windows.grace - 1, id: "paid" },
  ]
  assert.equal(Study.maturity(windows, state, activationEnd + windows.grace).state, "expired")
  for (const event of events) {
    const next = Study.observe(windows, state, event)
    if (event.kind !== "merge") {
      const activation = event.kind === "activation"
      const { eligibility, params } = observationWindow(windows, activation, event.at)
      const column = activation ? "activated_ms" : "converted"
      const predicate = eligibility.replace("unixepoch('subsec')*1000", "?")
      const result = db
        .query(`UPDATE enrollments AS e SET ${column}=? WHERE ${column} IS NULL AND ${predicate}`)
        .run(activation ? event.at : event.id, ...params.slice(0, 3), event.received, params[3])
      assert.equal(result.changes, Number(next !== state))
    }
    steps.push(
      Story.when(Observe.make({ unit, ...event })),
      Story.then(ref, ...(next === state ? [] : [Recorded.make(next)])),
    )
    state = next
  }
  const final = { unit, first, activated, converted: "paid" }
  assert.deepEqual(state, final)
  await Effect.runPromise(run(...steps, Story.state(ref, final)))
  assert.equal(Study.maturity(windows, final, outcomeEnd + windows.grace - 1).state, "pending")
  assert.equal(Study.maturity(windows, final, outcomeEnd + windows.grace).state, "mature")
})

it("expires on read at the third newest distinct hit with cleanup disabled", async () => {
  using shop = local()
  const { call, db } = shop
  const audience = async (now: number) => (await call("/checkout?shopper=s3", 200, now)).audiences
  for (const at of [10, 20, 20, 30, 40]) {
    await call("/purchase?shopper=s3&orderId=o" + at, 200, at)
    if (at === 20) assert.deepEqual(await audience(at), [])
  }
  assert.deepEqual(await audience(regulars.windowMs + 19), ["regulars@1"])
  assert.deepEqual(await audience(regulars.windowMs + 20), [])
  assert.deepEqual(db.query("SELECT count(*) FROM audience_members").values(), [[1]])
})

it("rejects self-review and stale evidence, then promotes only originally eligible shoppers (#41)", async () => {
  using shop = local()
  const { call, db } = shop
  const pending = await call("/propose")
  assert.equal(pending.state, "pending")
  assert.deepEqual(await call("/propose"), pending)
  await call("/approve?reviewer=editor&id=" + pending.reviewId, 409)
  const { view } = await call("/checkout?shopper=s4")
  await call(`/render?shopper=s4&variant=control&view=${view}`)
  await call("/approve?reviewer=peer&id=" + pending.reviewId, 409)
  assert.deepEqual(db.query("SELECT status FROM reviews").values(), [["pending"]])
  assert.deepEqual(db.query("SELECT version FROM releases").values(), [[1]])
  const fresh = await call("/propose")
  assert.notEqual(fresh.reviewId, pending.reviewId)
  assert.equal((await call("/approve?reviewer=peer&id=" + fresh.reviewId)).version, 2)
  assert.equal((await call("/propose")).state, "published")
  await call(`/render?shopper=s4&variant=control&view=${view}`, 409)
  const before = inProcess({ version: 1, config: initial })
  let eligible = 0
  for (let i = 0; i < 256; i++) {
    const id = "s" + i
    const pilot = before.evaluate({ id }).decisions.checkout_flow.experiment
    const after = await call("/checkout?shopper=" + id)
    assert.equal(after.variant, pilot ? "treatment" : "control")
    assert.equal(after.eligible, false)
    if (pilot) eligible++
  }
  assert.ok(eligible > 0 && eligible < 256)
})

it("compiles only the maintenance switch for Flagship", async () => {
  const toggle = fastPath("shop")
  assert.equal(toggle.rules?.[0].serveVariation, "on")
  assert.deepEqual(toggle.rules?.[0].conditions, [
    { attribute: "maintenance", operator: "equals", value: true },
  ])
  assert.throws(() => Flagship.compile("shop", flow), /experiment/)
  using shop = local()
  await shop.call("/checkout?shopper=s3", 503, Date.now(), true)
})
