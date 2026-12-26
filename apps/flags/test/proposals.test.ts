import { afterAll, beforeAll, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import { sampleConfig } from "@waystone/core/sample"
import { evaluate } from "@waystone/core/engine"
import type { Flag } from "@waystone/core/types"

const owner = "proposal-owner".repeat(4)
let runtime: Awaited<ReturnType<typeof local>>
beforeAll(async () => {
  runtime = await local({ admin: owner, secret: "proposal-secret".repeat(4) })
})
afterAll(async () => {
  await runtime?.dispose()
})

const experimentId = "search-layout-v1"
function call(
  env: string,
  path: string,
  body?: unknown,
  token = owner,
  method = body === undefined ? "GET" : "PUT",
) {
  return runtime.dispatchFetch("https://waystone.test/v1/" + env + "/" + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const propose = (env: string, body: unknown = {}, token = owner) =>
  call(env, "recommend/" + experimentId, body, token, "POST")

async function member(env: string, role: string) {
  const response = await call(env, "members", { name: role, role })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string; token: string }
}

async function publish(env: string, edit?: (flag: Flag) => void) {
  const config = structuredClone(sampleConfig)
  const flag = config.flags[1]
  flag.experiment!.minPerArm = 100
  flag.experiment!.guardrails![0].threshold = 0.1
  edit?.(flag)
  const response = await call(env, "config", { version: 0, message: "launch", config })
  expect(response.status, await response.text()).toBe(200)
  return config
}

// Generate deterministic D1 fixtures for mature and pending cohorts. Outcome
// bits are task completion (1) and search error (2).
async function cohort(env: string, variant: string, bits: number, n = 400, ageHours = 48) {
  const db = await runtime.getD1Database("DB")
  await db
    .prepare(
      `WITH RECURSIVE units(i) AS (
    SELECT 1 UNION ALL SELECT i + 1 FROM units WHERE i < ?
  ) INSERT INTO enrollments (env,experiment,unit,variant,enrolled,outcomes,served_version,first_ms)
    SELECT ?,?,?||i,?,unixepoch()-?, ?,1,(unixepoch()-?)*1000 FROM units`,
    )
    .bind(n, env, experimentId, crypto.randomUUID(), variant, ageHours * 3600, bits, ageHours * 3600)
    .run()
}

async function ready(env: string) {
  const config = await publish(env)
  await cohort(env, "control", 0)
  await cohort(env, "compact", 1)
  return config
}

async function queue(env: string, token = owner) {
  const response = await propose(env, { version: 1, variant: "compact" }, token)
  const receipt = (await response.json()) as { id: string }
  expect(response.status, JSON.stringify(receipt)).toBe(201)
  expect(receipt).toMatchObject({ version: 1, variant: "compact", action: "ship", state: "pending" })
  return "reviews/" + receipt.id
}

it("queues a server-generated proposal, preserves targeting, and records both reports when independently approved", async () => {
  const env = "shipping"
  const config = await ready(env)
  await cohort(env, "control", 0, 15, 0)
  const editor = await member(env, "editor")
  const reviewer = await member(env, "reviewer")
  const viewer = await member(env, "viewer")
  expect((await propose(env, {}, viewer.token)).status).toBe(403)
  expect((await propose(env, {}, reviewer.token)).status).toBe(403)
  expect((await propose(env, { evidence: { total: 1 } }, editor.token)).status).toBe(400)
  expect((await propose(env, { version: 0 }, editor.token)).status).toBe(409)
  expect((await propose(env, { variant: "control" }, editor.token)).status).toBe(409)
  expect(await (await call(env, "recommend/" + experimentId, undefined, viewer.token)).json()).toMatchObject({
    rollout: { flag: "search-layout", variants: ["compact"], version: 1 },
    pending: 15,
  })
  const review = await queue(env, editor.token)
  expect(await (await call(env, "config")).json()).toEqual({ version: 1, config })
  expect((await call(env, review, { decision: "approve" }, editor.token)).status).toBe(403)
  const target = structuredClone(config)
  delete target.flags[1].experiment
  target.flags[1].variants[0].weight = 0
  target.flags[1].variants[1].weight = 10000
  expect(await (await call(env, review)).json()).toMatchObject({
    state: "pending",
    config: target,
    evidence: {
      action: "ship",
      version: 1,
      variant: "compact",
      flag: "search-layout",
      pending: 15,
      experiment: { id: experimentId },
      report: { total: 800, srm: { mismatch: false } },
    },
  })
  const db = await runtime.getD1Database("DB")
  await expect(
    db
      .prepare("UPDATE reviews SET evidence=NULL,status='cancelled',decided_id='owner' WHERE env=?")
      .bind(env)
      .run(),
  ).rejects.toThrow(/invalid review transition/)
  await expect(db.prepare("DELETE FROM reviews WHERE env=?").bind(env).run()).rejects.toThrow(
    /immutable evidence/,
  )
  await cohort(env, "compact", 1, 2)
  // A report captured before two more units matured cannot be committed.
  await expect(
    db
      .prepare(
        "UPDATE reviews SET status='approved',decided_id='owner',approval_evidence=evidence WHERE env=?",
      )
      .bind(env)
      .run(),
  ).rejects.toThrow(/review mismatch/)
  expect((await call(env, review, { decision: "approve" }, reviewer.token)).status).toBe(409)
  const fresh = await queue(env, editor.token)
  expect(await (await call(env, fresh, { decision: "approve" }, reviewer.token)).json()).toEqual({
    version: 2,
    config: target,
  })
  expect(await (await call(env, fresh)).json()).toMatchObject({
    state: "approved",
    evidence: { report: { total: 802 } },
    approvalEvidence: { report: { total: 802 } },
  })
  expect(evaluate(target, { id: "eligible", attributes: { country: "CA" } })["search-layout"]).toMatchObject({
    variant: "compact",
  })
  expect(evaluate(target, { id: "other" })["search-layout"]).toMatchObject({
    variant: "control",
    reason: "fallback",
  })
  expect((await propose(env)).status).toBe(409)
  expect(await (await call(env, "experiments/" + experimentId)).json()).toMatchObject({
    report: { total: 802 },
  })
})

it("blocks approval when new mature cohorts change the decision or the sample ratio", async () => {
  const env = "changed"
  await ready(env)
  const reviewer = await member(env, "reviewer")
  const review = await queue(env)
  await cohort(env, "compact", 3, 400)
  await cohort(env, "control", 0, 400)
  expect((await call(env, review, { decision: "approve" }, reviewer.token)).status).toBe(409)
  expect(await (await call(env, review)).json()).toMatchObject({
    state: "pending",
    evidence: { report: { total: 800 } },
  })
  expect((await propose(env, { variant: "compact" })).status).toBe(409)
  expect(await (await propose(env)).json()).toMatchObject({
    action: "rollback",
    variant: "control",
    state: "pending",
  })
  await cohort(env, "control", 0, 800)
  expect((await propose(env)).status).toBe(409)
  await cohort(env, "compact", 3, 800)
  // A later balanced look must not clear an observed allocation warning.
  expect((await propose(env)).status).toBe(409)
  expect(await (await call(env, "experiments/" + experimentId)).json()).toMatchObject({
    report: { srm: { mismatch: true } },
  })
  expect(await (await call(env, "config")).json()).toMatchObject({ version: 1 })
})

it("requires mature units in all arms and never rolls back over an inconclusive challenger", async () => {
  const env = "multi"
  await publish(env, (flag) => {
    flag.variants[0].weight = 3300
    flag.variants[1].weight = 3300
    flag.variants.push({ key: "large", value: { layout: "large" }, weight: 3400 })
  })
  for (const variant of ["control", "compact", "large"])
    await cohort(env, variant, variant === "compact" ? 3 : 0, 99)
  expect((await propose(env)).status).toBe(409)
  for (const variant of ["control", "compact", "large"])
    await cohort(env, variant, variant === "compact" ? 3 : 0, 301)
  const report = await (await call(env, "recommend/" + experimentId)).json()
  expect(report).toMatchObject({
    rollout: { variants: [] },
    report: { arms: [{ decision: "control" }, { decision: "reject" }, { decision: "collect" }] },
  })
  expect((await propose(env, { variant: "control" })).status).toBe(409)
  await cohort(env, "control", 1)
  await cohort(env, "compact", 0)
  await cohort(env, "large", 0)
  const submitted = (await (await propose(env)).json()) as { id: string }
  expect(submitted).toMatchObject({ action: "rollback", variant: "control" })
  const reviewer = await member(env, "reviewer")
  const approved = await call(env, "reviews/" + submitted.id, { decision: "approve" }, reviewer.token)
  expect(approved.status).toBe(200)
  expect(await approved.json()).toMatchObject({
    config: {
      flags: expect.arrayContaining([
        expect.objectContaining({
          key: "search-layout",
          variants: [
            expect.objectContaining({ weight: 10000 }),
            expect.objectContaining({ weight: 0 }),
            expect.objectContaining({ weight: 0 }),
          ],
        }),
      ]),
    },
  })
})

it("refuses stale releases and revoked identities", async () => {
  const env = "stale"
  const config = await ready(env)
  const editor = await member(env, "editor")
  const reviewer = await member(env, "reviewer")
  const review = await queue(env, editor.token)
  await call(env, "members/" + editor.id, { revoke: true })
  expect((await propose(env, {}, editor.token)).status).toBe(401)
  expect((await call(env, review, { decision: "approve" }, reviewer.token)).status).toBe(409)
  const next = await queue(env)
  await call(env, "config", { version: 1, message: "Intervening change", config })
  expect((await call(env, next, { decision: "approve" }, reviewer.token)).status).toBe(409)
  expect(await (await call(env, next)).json()).toMatchObject({ state: "superseded" })
})

it.each(["layer", "ramp", "percentage", "paused"])(
  "avoids widening targeting or reopening a %s experiment",
  async (env) => {
    await publish(env, (flag) => {
      if (env === "layer") flag.experiment!.layer!.end = 6000
      if (env === "ramp")
        flag.rules[0].ramp = { start: "2026-11-01T00:00:00Z", end: "2027-01-01T00:00:00Z", from: 1, to: 5000 }
      if (env === "percentage") flag.rules[0].rollout = 5000
      if (env === "paused") flag.enabled = false
    })
    await cohort(env, "control", 0)
    await cohort(env, "compact", 1)
    if (env === "paused") expect((await propose(env)).status).toBe(409)
    else {
      const path = await queue(env)
      const response = await call(env, path)
      expect(await response.json()).toMatchObject({
        config: {
          flags: expect.arrayContaining([
            expect.objectContaining({ eligibility: expect.objectContaining({ id: experimentId }) }),
          ]),
        },
      })
    }
  },
)

it("uses event-rule lateness at approval and requires a choice between qualifying challengers", async () => {
  const env = "late"
  const config = structuredClone(sampleConfig)
  const flag = config.flags[1]
  flag.variants[0].weight = 3300
  flag.variants[1].weight = 3300
  flag.variants.push({ key: "large", value: { layout: "large" }, weight: 3400 })
  flag.experiment!.minPerArm = 100
  flag.experiment!.guardrails![0].threshold = 0.1
  flag.experiment!.measurement = {
    exposure: "seen",
    outcomes: { "task-completed": "done", "search-error": "error" },
    latenessMinutes: 120,
  }
  config.events = {
    seen: { event: "search_opened", source: "server" },
    done: { event: "task_completed", source: "server" },
    error: { event: "search_error", source: "server" },
  }
  const launch = await call(env, "config", { version: 0, config, message: "Measure search" })
  expect(launch.status, await launch.text()).toBe(200)
  await cohort(env, "control", 0)
  await cohort(env, "compact", 1)
  await cohort(env, "large", 1)
  await cohort(env, "large", 0, 250, 25)
  const preview = await (await call(env, "recommend/" + experimentId)).json()
  expect(preview).toMatchObject({
    rollout: { variants: ["compact", "large"] },
    report: { total: 1200 },
    pending: 250,
  })
  expect((await propose(env)).status).toBe(400)
  const review = await queue(env)
  const reviewer = await member(env, "reviewer")
  expect((await call(env, review, { decision: "approve" }, reviewer.token)).status).toBe(200)
  expect(await (await call(env, review)).json()).toMatchObject({
    approvalEvidence: { report: { total: 1200 }, pending: 250 },
  })
})

it("rechecks only mature, activated units at rollout approval, including the outcome delivery grace", async () => {
  const env = "activation-review"
  const config = structuredClone(sampleConfig)
  const study = config.flags[1].experiment!
  study.minPerArm = 100
  study.guardrails![0].threshold = 0.1
  study.measurement = {
    exposure: "seen",
    activation: "opened",
    outcomes: { "task-completed": "done", "search-error": "error" },
    latenessMinutes: 120,
  }
  config.events = {
    seen: { event: "search_seen", source: "server" },
    opened: { event: "search_opened", source: "server" },
    done: { event: "task_completed", source: "server" },
    error: { event: "search_error", source: "server" },
  }
  const launch = await call(env, "config", { version: 0, config, message: "Two-step search" })
  expect(launch.status, await launch.text()).toBe(200)
  const db = await runtime.getD1Database("DB")
  await cohort(env, "control", 0)
  await cohort(env, "compact", 1)
  await db.prepare("UPDATE enrollments SET activated_ms=first_ms WHERE env=?").bind(env).run()
  // Exposed 30 hours ago, activated 25 hours ago. Outcomes can still arrive for an hour.
  await cohort(env, "control", 0, 2, 30)
  await db
    .prepare("UPDATE enrollments SET activated_ms=first_ms+18000000 WHERE env=? AND activated_ms IS NULL")
    .bind(env)
    .run()
  await cohort(env, "control", 0, 100) // expired without activating
  await cohort(env, "control", 0, 5, 1) // still waiting for activation
  const review = await queue(env)
  const reviewer = await member(env, "reviewer")
  const evidence = {
    pending: 7,
    report: {
      total: 800,
      activations: [
        { variant: "control", exposed: 507, activated: 402, waiting: 5, expired: 100 },
        { variant: "compact", exposed: 400, activated: 400, waiting: 0, expired: 0 },
      ],
    },
  }
  expect(await (await call(env, review)).json()).toMatchObject({ evidence })
  const approval = await call(env, review, { decision: "approve" }, reviewer.token)
  expect(approval.status, await approval.text()).toBe(200)
  expect(await (await call(env, review)).json()).toMatchObject({
    state: "approved",
    approvalEvidence: evidence,
  })
})

it("reuses a pending deployment review after a lost response and writes one audit entry", async () => {
  const env = "retry-review"
  const send = () =>
    runtime.dispatchFetch("https://waystone.test/v1/" + env + "/reviews", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + owner,
        "Content-Type": "application/json",
        "Idempotency-Key": "a".repeat(64),
      },
      body: JSON.stringify({ version: 0, config: sampleConfig, message: "retry" }),
    })
  const [a, b] = await Promise.all([send(), send()])
  expect(a.status).toBe(201)
  expect(b.status).toBe(201)
  expect(await a.json()).toEqual(await b.json())
  const db = await runtime.getD1Database("DB")
  expect(
    await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE env=? AND action='review.requested'")
      .bind(env)
      .first("n"),
  ).toBe(1)
})
