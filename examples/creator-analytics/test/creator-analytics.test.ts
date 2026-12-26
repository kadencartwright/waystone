import assert from "node:assert/strict"
import { it } from "@alchemy.run/test"
import { calendar, createProduct, fixture, maxAgeMs } from "../src/product.ts"
import { worker } from "../src/Worker.ts"

const time = Date.parse("2026-03-09T12:00Z")
const now = () => time

it("distinguishes a verified zero from incomplete, failed and stale samples", async () => {
  const data = fixture(time)
  let failed = false
  const p = await createProduct({
    now,
    load: async () => {
      if (failed) throw Error("Offline")
      return data
    },
  })
  const read = () => p.listeners("north", "north", "weekly", true)
  const result = await read()
  assert(result.status === "ok")
  assert.deepEqual(result.value[2], { label: "2026-03-04", value: 0 })
  delete data.coverage["2026-03-04"]
  assert.deepEqual(await read(), { status: "unavailable", reason: "incomplete" })
  data.coverage["2026-03-04"] = "failed"
  assert.deepEqual(await read(), { status: "unavailable", reason: "incomplete" })
  data.coverage["2026-03-04"] = "complete"
  data.dataAt -= maxAgeMs + 1
  assert.deepEqual(await read(), { status: "unavailable", reason: "stale" })
  failed = true
  assert.deepEqual(await read(), { status: "unavailable", reason: "backend" })
})

it("buckets unique listeners across 23 and 25 hour Chicago days", async () => {
  for (const [start, end] of [
    ["2026-03-08T06:00Z", "2026-03-09T05:00Z"],
    ["2026-11-01T05:00Z", "2026-11-02T06:00Z"],
  ]) {
    const at = Date.parse(end)
    const data = fixture(at)
    data.plays = [Date.parse(start) - 1, Date.parse(start), at - 1, at - 1, at].map((instant, i) => ({
      ...data.plays[0],
      at: instant,
      listener: String(i === 3 ? 2 : i),
    }))
    const p = await createProduct({ now: () => at, load: async () => data })
    const answer = await p.listeners("north", "north")
    assert(answer.status === "ok")
    assert.deepEqual(
      answer.value.slice(-2).map((x) => x.value),
      [1, 2],
    )
  }
})

it("rejects unauthorized sessions and altered, expired or revoked grants before cache reads", async () => {
  let clock = time
  const p = await createProduct({ now: () => clock })
  const grant = await p.issue("north")
  await assert.rejects(p.listeners("south", "north"), /Forbidden/)
  await assert.rejects(p.embed("south", "weekly", grant))
  await assert.rejects(p.embed("north", "other", grant))
  await assert.rejects(p.embed("north", "weekly", { ...grant, expiry: grant.expiry + 1 }))
  clock = grant.expiry
  await assert.rejects(p.embed("north", "weekly", grant))
  const current = await p.issue("north")
  p.revoke("north")
  await assert.rejects(p.embed("north", "weekly", current))
  assert.equal(p.cache.reads, 0)
  assert.equal((await p.embed("north", "weekly", await p.issue("north"))).status, "ok")
})

it("discards an in-flight refresh on opt-out and caches only the revised result", async () => {
  let resume!: () => void, started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  let calls = 0
  const p = await createProduct({
    now,
    load: async () => {
      if (++calls === 1) {
        started()
        await gate
      }
      return fixture(time)
    },
  })
  const pending = p.listeners("north", "north", "weekly", true)
  await ready
  p.optOut("north", "fan-0")
  const fresh = await p.listeners("north", "north")
  resume()
  assert.equal((await pending).status, "unavailable")
  assert(fresh.status === "ok")
  assert.equal(fresh.value[0].value, 3)
  assert.deepEqual(await p.listeners("north", "north"), fresh)
  assert.equal(calls, 2)
})

for (const kind of ["alert", "digest"] as const) {
  it(kind + " preserves state on query failure and rechecks permission on retry", async () => {
    const ids: string[] = []
    const data = fixture(time)
    let failed = true
    const p = await createProduct({
      now,
      load: async () => {
        if (failed) throw Error("Offline")
        return data
      },
      email: async (to, message) => {
        assert.equal(to, "north@example.test")
        ids.push(message.id)
        if (ids.length === 1) throw Error("Retry")
      },
    })
    const job = p.jobs.north[kind]
    const initial = job.state
    await assert.rejects(job.tick(1), /backend/)
    assert.deepEqual(job.state, initial)
    failed = false
    data.dataAt = time - maxAgeMs - 1
    await assert.rejects(job.tick(1), /stale/)
    assert.deepEqual(job.state, initial)
    data.dataAt = time
    await assert.rejects(job.tick(1), /Retry/)
    p.allowEmail("north", false)
    assert.equal(await job.tick(1), "forbidden")
    assert.equal(ids.length, 1)
    p.allowEmail("north", true)
    assert.equal(await job.tick(1), "sent")
    assert.deepEqual(ids, Array(2).fill("north-" + (kind === "alert" ? "drop" : "weekly") + "-1"))
    assert.equal(await job.tick(1), "duplicate")
    const baseline = job.state
    failed = true
    await assert.rejects(job.tick(2), /backend/)
    assert.deepEqual(job.state, baseline)
    failed = false
    data.dataAt -= maxAgeMs + 1
    await assert.rejects(job.tick(2), /stale/)
    assert.deepEqual(job.state, baseline)
    data.dataAt = time
    if (kind === "alert") {
      assert.equal(await job.tick(2), "quiet")
      data.plays.push({ ...data.plays[0], listener: "new", at: time - 12 * 3600000 })
      assert.equal(await job.tick(3), "quiet")
      data.plays.pop()
      assert.equal(await job.tick(4), "sent")
    }
  })
}

it("deduplicates daily ticks into one weekly digest per creator", async () => {
  let clock = time
  const p = await createProduct({ now: () => clock })
  const app = worker(p)
  await app.scheduled()
  clock += 86400000
  await app.scheduled()
  assert.equal(p.outbox.messages.size, 3)
  clock += 6 * 86400000
  await app.scheduled()
  assert.equal(p.outbox.messages.size, 6)
  assert.equal(p.jobs.north.digest.state.occurrence, calendar(clock).monday)
})

it("returns HTTP 503 without a chart when the warehouse is offline", async () => {
  const p = await createProduct({
    now,
    load: async () => {
      throw Error("Offline")
    },
  })
  const grant = await p.issue("north")
  const params = new URLSearchParams({
    tenant: "north",
    series: "weekly",
    signature: grant.signature,
    expiry: String(grant.expiry),
  })
  const response = await worker(p).fetch(new Request("http://localhost/embed?" + params))
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { status: "unavailable", reason: "backend" })
})
