import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { it } from "@alchemy.run/test"
import { Story } from "@alchemy.run/domain/Story"
import * as E from "effect/Effect"
import { Flag, evaluate, validateConfig } from "../src/Flags.ts"
import { Metric, verifyPins } from "../src/Metrics.ts"
import { Audience, projectHits, projection } from "../src/Audiences.ts"
import { Exposure, Study, analyze, observationWindow, type Observation } from "../src/Experiments.ts"
import { Observe, Recorded, studyStory } from "../src/Domain/Study.ts"
import {
  Governance,
  Review,
  ReviewStatus,
  Proposed,
  Confirmed,
  Release,
  relay,
} from "../src/Domain/Governance.ts"
import { Flagship } from "../src/Cloudflare/Flagship.ts"
import { createClient } from "../src/Server.ts"

const study = Study.define({
  id: "order",
  primary: { key: "buyer", direction: "increase", threshold: 0.1 },
  control: "a",
  windowHours: 1,
  minPerArm: 10,
})
const flag = Flag.define({
  key: "cart",
  enabled: true,
  fallback: "a",
  experiment: study,
  variants: Flag.variants({ key: "a", weight: 5000, value: false }, { key: "b", weight: 5000, value: true }),
  rules: [{ name: "eligible", when: { all: [] } }],
})
const config = { flags: [flag], segments: {} }

function local() {
  const db = new Database(":memory:")
  type Statement = { sql: string; args: (string | number | null)[] }
  const execute = ({ sql, args }: Statement) => db.query(sql).all(...args)
  return {
    db,
    prepare: (sql: string) => ({ bind: (...args: Statement["args"]) => ({ sql, args }) }),
    batch: async (statements: Statement[]) => db.transaction(() => statements.map(execute))(),
  }
}

it("Domain.Story and the D1 observation predicate agree on activation, receipt grace, retries and identity links", async () => {
  const w = Study.window({ activation: 10, outcome: 20, grace: 5 })
  const { Unit, run } = studyStory(w)
  const unit = "original",
    ref = Unit.ref(unit)
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE enrollments(unit TEXT PRIMARY KEY,first_ms INTEGER,activated_ms INTEGER,converted TEXT)",
  )
  db.run("INSERT INTO enrollments VALUES ('original',100,NULL,NULL)")
  const initial = { unit, first: 100 }
  const render = Observe.make({ unit, kind: "render", at: 100, received: 100, id: "view" })
  const steps = [
    Story.when(render),
    Story.then(ref, Recorded.make(initial)),
    Story.when(render),
    Story.then(ref),
  ]
  const events: Observation[] = [
    { kind: "outcome", at: 101, received: 101, id: "early" },
    { kind: "merge", at: 102, received: 102, id: "new-person" },
    { kind: "activation", at: 110, received: 110, id: "boundary" },
    { kind: "activation", at: 109, received: 114, id: "open" },
    { kind: "activation", at: 109, received: 114, id: "open" },
    { kind: "outcome", at: 108, received: 115, id: "before" },
    { kind: "outcome", at: 129, received: 129, id: "end" },
    { kind: "outcome", at: 128, received: 133, id: "paid" },
    { kind: "outcome", at: 128, received: 133, id: "paid" },
  ]
  for (const e of events) {
    let changed = false
    if (e.kind !== "merge") {
      const activation = e.kind === "activation"
      const { eligibility, params } = observationWindow(w, activation, e.at)
      const column = activation ? "activated_ms" : "converted"
      const stmt = db.query(
        `UPDATE enrollments AS e SET ${column}=? WHERE ${column} IS NULL AND ${eligibility.replace("unixepoch('subsec')*1000", "?")}`,
      )
      changed =
        stmt.run(activation ? e.at : e.id, params[0], params[1], params[2], e.received, params[3]).changes ===
        1
    }
    const [id, first, activated, converted] = db.query("SELECT * FROM enrollments").values()[0] as [
      string,
      number,
      number | null,
      string | null,
    ]
    const result = {
      unit: id,
      first,
      ...(activated !== null && { activated }),
      ...(converted !== null && { converted }),
    }
    steps.push(
      Story.when(Observe.make({ ...e, unit })),
      Story.then(ref, ...(changed ? [Recorded.make(result)] : [])),
    )
  }
  const final = { ...initial, activated: 109, converted: "paid" }
  await E.runPromise(run(...steps, Story.state(ref, final)))
  assert.equal(Study.maturity(w, initial, 115).state, "expired")
  assert.equal(Study.maturity(w, final, 133).state, "pending")
  assert.equal(Study.maturity(w, final, 134).state, "mature")
  for (const activation of [true, false]) {
    const event = {
      kind: activation ? ("activation" as const) : ("outcome" as const),
      at: activation ? 109 : 128,
      received: activation ? 115 : 134,
      id: "too-late",
    }
    const state = activation ? initial : { ...initial, activated: 109 }
    assert.equal(Study.observe(w, state, event), state)
    const { eligibility, params } = observationWindow(w, activation, event.at)
    assert.equal(
      db
        .query("SELECT 1 FROM enrollments e WHERE " + eligibility.replace("unixepoch('subsec')*1000", "?"))
        .get(...params.slice(0, 3), event.received, params[3]),
      null,
    )
  }
  db.close()
})

it("three evaluations, two rendered enrollments, one buyer and one credited outcome", () => {
  const ids = ["prefetch", "shopper", "anon"]
  const decisions = ids.map((id) => evaluate(config, { id }).cart)
  const seen = new Set<string>()
  const shown = decisions.slice(1)
  assert.deepEqual(new Set(shown.map((d) => d.variant)), new Set(["a", "b"]))
  let credited = 0
  const buyers = new Set<string>()
  for (const decision of shown) {
    const receipt = { ...decision, renderedVariant: decision.variant, version: 1, verifiedVersion: 1 }
    for (const invalid of [
      { provider: "flagship" as const },
      { verifiedVersion: 0 },
      { version: 2 },
      { rule: undefined },
      { renderedVariant: "unknown" },
    ])
      assert.equal(Exposure.rendered({ ...receipt, ...invalid }, "view"), undefined)
    for (const view of ["view", "view", "again"]) seen.add(Exposure.rendered(receipt, view)!.enrollmentKey)
    if (decision.variant === "b") {
      let state = { unit: decision.unit!, first: 1 }
      for (const _ of [1, 2]) {
        const next = Study.observe({ outcome: 50, grace: 0 }, state, {
          kind: "outcome",
          id: "purchase",
          at: 5,
          received: 6,
        })
        if (next !== state) {
          credited++
          buyers.add(next.unit)
        }
        state = next
      }
    }
  }
  assert.deepEqual([decisions.length, seen.size, buyers.size, credited], [3, 2, 1, 1])
})

it("preserves each subject's partial eligibility, including layer and salt, without further enrollment", () => {
  const test = {
    ...flag,
    salt: "pinned",
    rules: [{ ...flag.rules[0], rollout: 4700 }],
    experiment: { ...study, layer: { key: "checkout", start: 500, end: 5100 } },
  }
  const promoted = Flag.promote(test, "b")
  const after = validateConfig({ segments: {}, flags: [promoted] })
  let matched = 0
  for (let i = 0; i < 2048; i++) {
    const context = { id: String(i) }
    const before = evaluate({ segments: {}, flags: [test] }, context).cart
    const result = evaluate(after, context).cart
    assert.equal(result.variant, before.experiment ? "b" : "a")
    assert.equal(result.experiment, undefined)
    if (before.experiment) matched++
  }
  assert.ok(matched > 300 && matched < 600)
  assert.throws(
    () =>
      Flag.plan({
        segments: {},
        flags: [
          test,
          { ...promoted, key: "overlap", eligibility: { ...promoted.eligibility!, id: "other" } },
        ],
      }),
    /Overlapping/,
  )
  assert.throws(
    () =>
      Flag.plan({
        ...config,
        flags: [{ ...flag, rules: [...flag.rules, { name: "dead", when: { any: [] } }] }],
      }),
    /Unreachable/,
  )
})

it("only compiles deterministic boolean targeting to Flagship", () => {
  const { experiment, ...base } = flag
  const toggle: Flag = {
    ...base,
    rules: [{ name: "canada", when: { path: "attributes.country", op: "eq", value: "CA" }, variant: "b" }],
  }
  assert.deepEqual(Flagship.compile("app", toggle).rules?.[0].conditions, [
    { attribute: "country", operator: "equals", value: "CA" },
  ])
  assert.throws(() => Flagship.compile("app", flag), /experiment/)
  assert.throws(
    () =>
      Flagship.compile("app", {
        ...toggle,
        rules: [
          {
            name: "audience",
            when: { path: "attributes.audiences", op: "contains", value: "vip@1" },
            variant: "a",
          },
        ],
      }),
    /audiences/,
  )
})

it("a pinned metric binds the same event filter and window to members, counts and prospective outcomes", () => {
  const metric = Metric.people(
    { event: "paid", source: "server", where: { currency: "USD" } },
    { revision: 2, within: 24 },
  )
  assert.ok(metric.count.includes(metric.members))
  const saved = { ...metric.spec, revision: 2, createdAt: 1, models: {} }
  const kv = { get: <T>() => saved as T }
  const pin = { ...metric.definition, rule: metric.binding.rule, windowHours: metric.binding.windowHours }
  verifyPins(kv, [pin])
  for (const change of [{ windowHours: 12 }, { rule: { ...pin.rule, where: { currency: "CAD" } } }])
    assert.throws(() => verifyPins(kv, [{ ...pin, ...change }]), /pinned/)
})

it("the third-newest distinct hit sets membership expiry without cleanup", async () => {
  const adapter = local(),
    { db } = adapter
  db.run(
    "CREATE TABLE audiences(env,ref,kind,event,min_count,window_ms,created_at,expires_at);CREATE TABLE audience_hits(env,ref,event_id,subject,expires_at,PRIMARY KEY(env,ref,event_id));CREATE TABLE audience_members(env,ref,subject,expires_at,PRIMARY KEY(env,ref,subject))",
  )
  const a = Audience.atLeast(3, "paid").within(1)
  db.run("INSERT INTO audiences VALUES ('prod','vip@1','rolling',?,?,?,0,9999999)", [
    a.event,
    a.minCount,
    a.windowMs,
  ])
  const refs = (at: number) =>
    db.query(`SELECT ${projection} FROM (SELECT 'prod' AS env,'u' AS subject) s`).values(at)[0][0]
  for (const at of [10, 30, 30, 20, 40]) {
    await adapter.batch(projectHits(adapter, "prod", "u", String(at), "paid", at, 100))
    if (at === 30) assert.equal(refs(100), "[]")
  }
  assert.equal(refs(3600019), '["vip@1"]')
  assert.equal(refs(3600020), "[]")
  db.close()
})

it("practical lift differs from superiority and reconciliation attributes a one-buyer difference", () => {
  const rows = flag.variants.map(({ key }, i) => ({
    variant: key,
    metric: "buyer",
    n: 10000,
    conversions: 4000 + i * 400,
  }))
  const report = analyze({ ...study, inference: "bayesian" }, flag.variants, rows)
  const metric = report.arms[1].metrics[0]
  assert.ok(metric.probabilityBetter! > 0.99 && metric.probabilityPractical! < 0.01)
  assert.ok(Study.reconcile({ report }, report).countsMatch)
  const native = structuredClone(report)
  Object.assign(native.arms[1].metrics[0], { conversions: 4399 })
  assert.deepEqual(Study.reconcile({ report }, native).differences, [
    { variant: "b", metric: "buyer", field: "conversions", shadow: 4400, native: 4399, delta: 1 },
  ])
})

it("only a committed independent review can advance the Domain view", async () => {
  const adapter = local(),
    { db } = adapter
  db.run(`CREATE TABLE reviews(env,id,author_id,version,status,evidence,config,message,decided_id);
    CREATE TABLE releases(env,version,review_id,config,message);
    CREATE TABLE team_members(env,id,role,revoked_at);
    CREATE TABLE experiments(env,id,evidence_revision,allocation_warning);
    CREATE TABLE audiences(env,ref,expires_at,source);
    CREATE TABLE studio_audience_proof(env,ref);
    CREATE TABLE review_assertions(ok INTEGER CONSTRAINT review_mismatch CHECK(ok=1));
    INSERT INTO team_members VALUES ('prod','editor','admin',NULL),('prod','reviewer','reviewer',NULL);
    INSERT INTO experiments VALUES ('prod','order',7,0);
    INSERT INTO audiences VALUES ('prod','vip@1',9999999999999,'studio:members');
    INSERT INTO studio_audience_proof VALUES ('prod','vip@1');`)
  const fence = { id: "order", revision: 7, cutoff: 9999999999999 }
  const proposal = Release.propose({ experiment: study, fence }).requireIndependentReview()
  const { evidence } = proposal
  const intent = {
    env: "prod",
    id: "r",
    author: "editor",
    reviewer: "reviewer",
    version: 0,
    evidence,
    fence,
    audiences: ["vip@1"],
  }
  db.run("INSERT INTO reviews VALUES ('prod','r','editor',0,'pending',?,'{}','ship',NULL)", [evidence])
  const writes = [
    adapter.prepare("UPDATE reviews SET status='approved',decided_id='reviewer'").bind(),
    adapter.prepare("INSERT INTO releases VALUES ('prod',1,'r','{}','ship')").bind(),
  ]
  await assert.rejects(relay(adapter, { ...intent, reviewer: "editor" }, writes), /review_mismatch/)
  await assert.rejects(relay(adapter, intent, writes.slice(0, 1)), /review_mismatch/)
  for (const sql of [
    "UPDATE team_members SET revoked_at=1",
    "INSERT INTO releases VALUES ('prod',1,NULL,'{}','other')",
    "UPDATE experiments SET evidence_revision=8",
    "UPDATE experiments SET allocation_warning=1",
    "DELETE FROM studio_audience_proof",
    "UPDATE audiences SET expires_at=1",
  ]) {
    db.run("SAVEPOINT race")
    db.run(sql)
    await assert.rejects(relay(adapter, intent, writes), /review_mismatch/)
    db.run("ROLLBACK TO race; RELEASE race")
  }
  const expired = { ...fence, cutoff: 1 }
  const old = JSON.stringify({ experiment: study, fence: expired })
  db.run("UPDATE reviews SET evidence=?", [old])
  await assert.rejects(
    relay(adapter, { ...intent, fence: expired, evidence: old }, writes),
    /review_mismatch/,
  )
  db.run("UPDATE reviews SET evidence=?", [evidence])
  assert.deepEqual(db.query("SELECT status FROM reviews").values(), [["pending"]])
  const receipt = await relay(adapter, intent, writes)
  const ref = Review.ref("r")
  const command = proposal.command("r", "editor", 0)
  await E.runPromise(
    Story.make(Governance)(
      Story.when(command),
      Story.then(ref, Proposed.make({ id: "r", author: "editor", version: 0, evidence })),
      Story.when(command),
      Story.then(ref),
      Story.when(proposal.confirm(receipt)),
      Story.then(ref, Confirmed.make(receipt)),
      Story.view(ReviewStatus, ref, { status: "published", version: 1 }),
    ),
  )
  db.close()
})

it("service binding SWR coalesces reads and never regresses an installed version", async () => {
  let requests = 0
  const client = createClient({
    origin: "https://flags.test",
    environment: "prod",
    key: "fs_demo",
    binding: {
      async fetch(request) {
        assert.equal(new URL(request.url).pathname, "/v1/prod/snapshot")
        return Response.json({ version: [2, 1, 3][requests++], config })
      },
    },
  })
  const subject = { id: "anon" }
  await Promise.all([client.cached(subject), client.cached(subject)])
  assert.equal(requests, 1)
  assert.equal(await client.refresh(), 2)
  await Bun.sleep(3)
  let done: Promise<unknown> | undefined
  assert.equal(
    (
      await client.cached(subject, {
        maxAgeMs: 0,
        waitUntil: (p) => {
          done = p
        },
      })
    ).version,
    2,
  )
  await done
  assert.equal(client.local(subject).version, 3)
})

it("ReviewGate reuses pending review state and a stable request key across lost deployment receipts", async () => {
  const { ReviewGate, Management, properties } = await import("../src/ReviewGate.ts")
  const props = properties("https://flags.test", {
    config,
    environment: "prod",
    version: 0,
    message: "ship",
    review: true,
  })
  const pending = new Map<string, string>()
  const management = Management.of({
    request: <T>(_target: unknown, path: string, write?: { requestKey?: string }) => {
      if (path === "config") return E.succeed({ config: { flags: [], segments: {} }, version: 0 } as T)
      if (path === "reviews") {
        assert.ok(write?.requestKey)
        if (!pending.has(write.requestKey)) pending.set(write.requestKey, crypto.randomUUID())
        return E.succeed({ id: pending.get(write.requestKey) } as T)
      }
      assert.equal(path, "reviews/" + [...pending.values()][0])
      return E.succeed({ state: "pending", version: 0, config } as T)
    },
  })
  const apply = (previous?: Parameters<typeof ReviewGate.reconcile>[1]) =>
    E.runPromise(ReviewGate.reconcile(props, previous).pipe(E.provideService(Management, management)))
  const first = await apply()
  assert.deepEqual(await apply(first), first)
  assert.deepEqual(await apply(), first)
  assert.equal(pending.size, 1)
})

it("in-process evaluation isolates the installed release from caller mutation", async () => {
  const { inProcess } = await import("../src/Server.ts")
  const source = structuredClone(config)
  const client = inProcess({ version: 4, config: source })
  source.flags.length = 0
  assert.deepEqual(client.evaluate({ id: "anon" }), {
    version: 4,
    decisions: structuredClone(evaluate(config, { id: "anon" })),
  })
})
