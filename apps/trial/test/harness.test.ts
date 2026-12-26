import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { validateCapture, type EventRow, type IdentityFact } from "@waystone/protocol/contract"
import { parseBridges } from "@waystone/protocol/bridges"
import { parseProjects } from "@waystone/protocol/projects"
import { Identities } from "../../../packages/alchemy-product/test/compat/fold.ts"
import { projects, trialKeys } from "../src/keys.ts"
import { eventRow, factRow, identityRows } from "../src/synthetic.ts"
import { Meter, OverBudget } from "../harness/meter.ts"
import { plan } from "../harness/plan.ts"
import { markdown, Report } from "../harness/report.ts"
import { live, local } from "../harness/sizes.ts"
import { openLoop, sleep, summary } from "../harness/stats.ts"

test("derived keys satisfy both Workers and fit in their bindings", () => {
  const keys = trialKeys("b".repeat(64))
  const registry = JSON.stringify([...projects, "revision-1"].map(keys.project))
  assert.equal(parseProjects(registry).length, projects.length + 1)
  assert.ok(Buffer.byteLength(registry) < 5_000)
  const bridges = Object.fromEntries(
    projects.map((id) => {
      const { bridgeKey, erasureKey } = keys.project(id)
      return [id, { origin: "https://ingest.invalid", key: bridgeKey, erasureKey }]
    }),
  )
  assert.equal(parseBridges(JSON.stringify(bridges), [keys.admin, keys.unit]).size, projects.length)
})

test("synthetic rows are valid, the right size, and mean what the fold would have written", () => {
  const now = Date.now()
  const events: EventRow[] = Array.from({ length: 200 }, (_, n) => eventRow("scale", n, 50, now, 1_500))
  const facts: IdentityFact[] = [factRow("scale", 1, now, false), factRow("scale", 1, now, true)]
  validateCapture(events, facts)
  for (const { properties_json } of events) assert.ok(Math.abs(properties_json.length - 1_500) < 60)
  assert.equal(new Set(events.map((e) => e.uuid)).size, 200)
  const state = Identities.from([3, 4].flatMap((n) => identityRows("scale", n, now)) as never)
  assert.equal(state.resolve("user-3").properties.plan, "team")
  assert.equal(state.version, 5)
  // A decided fact and its decision must match, or the fold would redo it.
  assert.equal(identityRows("scale", 1, now)[1].fact_id, facts[0].fact_id)
  assert.equal(identityRows("scale", 1, now)[1].received_at_ms, facts[0].received_at_ms)
})

test("percentiles use the nearest rank", () => {
  const values = Array.from({ length: 100 }, (_, n) => 100 - n)
  assert.deepEqual(summary(values), { n: 100, p50: 50, p95: 95, p99: 99, max: 100 })
})

test("open-loop load charges waiting time to the slow call behind it", async () => {
  // One stall of 120 ms. A closed loop would report a single slow call.
  let stalled: Promise<void> | undefined
  const { ms, total } = await openLoop({ rate: 100, seconds: 0.2 }, async (n) => {
    if (n === 2) stalled = sleep(120)
    await stalled
  })
  assert.equal(total, 20)
  assert.ok(ms.filter((value) => value > 50).length >= 4)
  await assert.rejects(
    openLoop({ rate: 1_000, seconds: 0.05 }, async () => {
      throw new OverBudget("stop")
    }),
    OverBudget,
  )
})

test("the meter charges the query minimum and stops at the budget", () => {
  const meter = new Meter(0.001)
  meter.query(null)
  assert.equal(meter.usage.billedScanBytes, 10_000_000)
  assert.throws(() => meter.query(1_000_000_000), OverBudget)
})

test("the live plan fits the default budget with room to spare", () => {
  const usd = plan(live).reduce((sum, phase) => sum + phase.usd, 0)
  assert.ok(usd > 0.5 && usd < 8, String(usd))
  assert.deepEqual(
    plan(live).map((p) => p.phase),
    plan(local).map((p) => p.phase),
  )
})

test("a report puts failures first and never counts a skipped test as passed", (t) => {
  t.mock.method(console, "log", () => {})
  const directory = mkdtempSync(join(tmpdir(), "trial-"))
  const report = new Report(directory, "live")
  report.check("a", "good", true, "x", 1)
  report.check("a", "bad | worse", false, "x", { n: 2 })
  report.skip("a", "untested", "why")
  const text = markdown(report.entries, "live")
  assert.match(text, /1 of 2 checks passed, 1 were skipped/)
  assert.ok(text.indexOf("bad \\| worse") < text.indexOf("good"))
  assert.match(text, /## Not tested\n\n- a: untested\. why/)
  // A continued run keeps what it already learned.
  assert.equal(new Report(directory, "live").failures, 1)
})
