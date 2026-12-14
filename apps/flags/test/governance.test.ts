import { afterAll, beforeAll, expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import { sampleConfig } from "../src/core/sample.ts"

const owner = "owner".repeat(8)
let runtime: Awaited<ReturnType<typeof local>>
beforeAll(async () => {
  runtime = await local({ admin: owner, secret: "hidden".repeat(8) })
})
afterAll(async () => {
  await runtime?.dispose()
})

function call(path: string, token = owner, body?: unknown) {
  return runtime.dispatchFetch("https://flagstone.local/v1/" + path, {
    method: body === undefined ? "GET" : "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
async function member(env: string, role: string, name = role) {
  const response = await call(env + "/members", owner, { name, role })
  expect(response.status).toBe(201)
  return (await response.json()) as { id: string; token: string; name: string; role: string }
}
const proposal = { version: 0, message: "Add a sample", config: sampleConfig }
async function submit(env: string, token: string) {
  const res = await call(env + "/reviews", token, proposal)
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: string }).id
}

it("scopes named credentials and hides hashes, secrets and administration from readers", async () => {
  const viewer = await member("access", "viewer")
  expect(viewer.token).toMatch(/^ft_[0-9a-f]{64}$/)
  expect(await (await call("access/session", viewer.token)).json()).toEqual({
    actor: { id: viewer.id, name: viewer.name, role: "viewer" },
    requireApproval: false,
  })
  for (const path of ["config", "history", "reviews", "audit"])
    expect((await call("access/" + path, viewer.token)).status).toBe(200)
  for (const path of ["key", "members", "hooks"])
    expect((await call("access/" + path, viewer.token)).status).toBe(403)
  for (const path of ["config", "reviews", "members", "policy"])
    expect((await call("access/" + path, viewer.token, proposal)).status).toBe(403)
  expect((await call("access/snapshot", viewer.token)).status).toBe(401)
  expect((await call("different/config", viewer.token)).status).toBe(401)
  expect((await call("access/members", owner, { name: "VIEWER", role: "admin" })).status).toBe(409)
  expect((await call("access/members", owner, { name: "manager", role: "owner" })).status).toBe(400)
  const db = await runtime.getD1Database("DB")
  const row = await db
    .prepare("SELECT token_hash FROM team_members WHERE id=?")
    .bind(viewer.id)
    .first<{ token_hash: string }>()
  expect(row!.token_hash).toMatch(/^[a-f0-9]{64}$/)
  for (const path of ["members", "session", "audit"]) {
    const body = await (await call("access/" + path)).text()
    expect(body).not.toContain(viewer.token)
    expect(body).not.toContain(row!.token_hash)
  }
  const admin = await member("access", "admin")
  expect((await call("access/members", admin.token, { role: "admin", name: "fake" })).status).toBe(403)
  expect((await call("access/policy", admin.token, { requireApproval: false })).status).toBe(403)
  expect((await call("access/key", admin.token)).status).toBe(200)
  expect((await call("access/config", admin.token, proposal)).status).toBe(200)
  expect(await (await call("access/history")).json()).toMatchObject({ history: [{ publisher: "admin" }] })
})

it("blocks direct publication for everyone under policy, including owner, and publishes only the stored draft", async () => {
  const admin = await member("gated", "admin", "Author")
  const reader = await member("gated", "reviewer", "Reviewer")
  expect((await call("gated/policy", owner, { requireApproval: true })).status).toBe(200)
  for (const credential of [owner, admin.token, reader.token]) {
    expect((await call("gated/config", credential, { ...proposal, approved: true })).status).toBe(403)
  }
  const id = await submit("gated", admin.token)
  const path = "gated/reviews/" + id
  expect(await (await call("gated/reviews", reader.token)).json()).toMatchObject({
    reviews: [{ id, state: "pending", author: "Author" }],
  })
  expect(await (await call(path, reader.token)).json()).toMatchObject({ ...proposal, state: "pending" })
  expect((await call("different/reviews/" + id)).status).toBe(404)
  expect((await call(path, admin.token, { decision: "approve" })).status).toBe(403)
  expect((await call(path, reader.token, { decision: "approve", config: {} })).status).toBe(400)
  expect((await call(path, reader.token, { decision: "cancel" })).status).toBe(403)
  expect(await (await call("gated/config")).json()).toMatchObject({ version: 0 })
  expect(await (await call(path, reader.token, { decision: "approve", comment: "Reviewed" })).json()).toEqual(
    {
      version: 1,
      config: sampleConfig,
    },
  )
  expect((await call(path, reader.token, { decision: "approve" })).status).toBe(409)
  expect(await (await call(path)).json()).toMatchObject({
    state: "approved",
    decidedBy: "Reviewer",
    comment: "Reviewed",
  })
  expect(await (await call("gated/history")).json()).toMatchObject({
    history: [{ version: 1, author: "Author", publisher: "Reviewer", reviewId: id }],
  })
  const audit = await (await call("gated/audit")).json()
  expect(audit).toMatchObject({
    entries: [
      { action: "release.published", actor: "Reviewer" },
      { action: "review.approved", actor: "Reviewer" },
      { action: "review.requested", actor: "Author" },
      { action: "policy.changed" },
      { action: "member.created" },
      { action: "member.created" },
    ],
  })
  expect((await call("gated/config", owner, { ...proposal, version: 1 })).status).toBe(403)
})

it("protects authors and reviewers with separate permissions and atomically withdraws revoked authors' proposals", async () => {
  const editor = await member("pending", "editor")
  const reviewer = await member("pending", "reviewer")
  const viewer = await member("pending", "viewer")
  expect((await call("pending/reviews", reviewer.token, proposal)).status).toBe(403)
  expect((await call("pending/config", editor.token, proposal)).status).toBe(403)
  const path = "pending/reviews/" + (await submit("pending", editor.token))
  expect((await call(path, viewer.token, { decision: "approve" })).status).toBe(403)
  expect((await call(path, reviewer.token, { decision: "reject", comment: "Adjust rollout" })).status).toBe(
    200,
  )
  expect((await call(path, owner, { decision: "approve" })).status).toBe(409)
  const next = "pending/reviews/" + (await submit("pending", editor.token))
  expect((await call(next, editor.token, { decision: "cancel" })).status).toBe(200)
  const pending = "pending/reviews/" + (await submit("pending", editor.token))
  expect((await call("pending/members/" + editor.id, owner, { revoke: true })).status).toBe(200)
  expect((await call("pending/session", editor.token)).status).toBe(401)
  expect((await call(pending, reviewer.token, { decision: "approve" })).status).toBe(409)
  expect(await (await call(pending)).json()).toMatchObject({
    state: "cancelled",
    comment: "Author access revoked",
  })
  expect(await (await call("pending/config")).json()).toMatchObject({ version: 0 })
  expect((await member("pending", "editor")).id).not.toBe(editor.id)
})

it("allows only one concurrent decision and supersedes every stale proposal", async () => {
  const editor = await member("race", "editor")
  const reviewer = await member("race", "reviewer")
  const path = "race/reviews/" + (await submit("race", editor.token))
  const other = "race/reviews/" + (await submit("race", editor.token))
  const results = await Promise.all(
    [owner, reviewer.token].map((token) => call(path, token, { decision: "approve" })),
  )
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  expect((await call(other, owner, { decision: "approve" })).status).toBe(409)
  expect(await (await call(other)).json()).toMatchObject({ state: "superseded" })
  expect((await call("race/reviews", editor.token, proposal)).status).toBe(409)
  const { entries } = (await (await call("race/audit")).json()) as { entries: { action: string }[] }
  expect(entries.filter((e) => e.action === "review.approved")).toHaveLength(1)
  expect(entries.filter((e) => e.action === "release.published")).toHaveLength(1)
})

it("enforces write-time gates and append-only audit entries in D1", async () => {
  const db = await runtime.getD1Database("DB")
  const memberA = await member("guards", "admin")
  await call("guards/members/" + memberA.id, owner, { revoke: true })
  await call("guards/policy", owner, { requireApproval: true })
  await expect(db.prepare("UPDATE audit_log SET action='x' WHERE env='guards'").run()).rejects.toThrow(
    /immutable audit/,
  )
  await expect(db.prepare("DELETE FROM audit_log WHERE env='guards'").run()).rejects.toThrow(
    /immutable audit/,
  )
  await expect(
    db
      .prepare(
        "INSERT INTO releases(env,version,config,message,created_at) VALUES ('guards',1,'{}','msg','now')",
      )
      .run(),
  ).rejects.toThrow(/approval required/)
  await expect(
    db
      .prepare(
        "INSERT INTO releases(env,version,config,message,created_at,review_id) VALUES ('guards',1,'{}','msg','now','unknown')",
      )
      .run(),
  ).rejects.toThrow(/review mismatch/)
  await expect(
    db
      .prepare(
        "INSERT INTO audit_log(env,actor_id,actor_name,actor_role,action,detail,created_at) VALUES ('guards',?,'admin','admin','a','d','now')",
      )
      .bind(memberA.id)
      .run(),
  ).rejects.toThrow(/actor revoked/)
  const { entries } = (await (await call("guards/audit")).json()) as { entries: { id: number }[] }
  expect(entries).toHaveLength(3)
  const prior = await (await call("guards/audit?before=" + entries[1].id)).json()
  expect(prior).toEqual({ entries: [entries[2]], before: null })
})
