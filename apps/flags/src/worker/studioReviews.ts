import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { ReviewAction, StudioChange, StudioReview } from "@waystone/core/studio"
import type { Actor } from "./governance.js"
import { check } from "@waystone/core/studioSql"

type Item = Omit<StudioReview, "canReview"> & {
  authorId: string
  reviewerId?: string
  decidedAt?: number
  appliedAt?: number
  idempotencyKey?: string
  dependencies: Record<string, number>
}
type Preparation = Pick<Item, "before" | "change" | "dependencies">
const prefix = "studio-review/"
const hash = (value: unknown) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))))
const status = (item: Item, now: number) =>
  item.expiresAt <= now && (item.state === "pending" || item.state === "approved")
    ? ("expired" as const)
    : item.state
function summary(item: Item, now: number) {
  const { id, digest, createdAt, expiresAt, version, change, reviewerId } = item
  const name = change.op === "save" ? change.query.name : change.dashboard.name
  return {
    id,
    digest,
    createdAt,
    expiresAt,
    version,
    reviewerId,
    name,
    expected: change.expected,
    kind: change.op,
    events: change.op === "save" ? change.query.insight?.events : undefined,
    state: status(item, now),
  }
}

// This function and the final publication run in the same synchronous storage
// transaction. Retries can read the receipt even if the HTTP response was lost.
export function review(
  kv: SyncKvStorage,
  env: string,
  actor: Actor,
  t: ReviewAction,
  now: number,
  prepare: (change: StudioChange) => Preparation,
  publish: (change: StudioChange) => { version: number },
) {
  check(actor.role === "owner" || actor.role === "admin", "Administrator required", 403)
  if (t.op === "studioReviews") {
    const reviews = Array.from(kv.list<Item>({ prefix }), ([, item]) => item)
      .sort(
        (a, b) =>
          Number(status(b, now) === "pending") - Number(status(a, now) === "pending") ||
          b.createdAt - a.createdAt,
      )
      .slice(0, 50)
      .map((item): StudioReview => {
        const { id, digest, author, reviewer, createdAt, expiresAt, change, before, version } = item
        const state = status(item, now)
        return {
          id,
          digest,
          author,
          reviewer,
          createdAt,
          expiresAt,
          change,
          before,
          version,
          state,
          canReview: state === "pending" && item.authorId !== actor.id,
        }
      })
    return { reviews }
  }
  if (t.op === "studioPropose") {
    const { change, before, dependencies } = prepare(t.change)
    const id = crypto.randomUUID()
    const expiresAt = now + 86400000
    const digest = hash({ env, id, authorId: actor.id, change, before, dependencies, expiresAt })
    const item: Item = {
      id,
      digest,
      author: actor.name,
      authorId: actor.id,
      createdAt: now,
      expiresAt,
      state: "pending",
      change,
      before,
      dependencies,
    }
    kv.put(prefix + id, item)
    return summary(item, now)
  }
  check(typeof t.id === "string" && /^[a-f0-9-]{36}$/.test(t.id), "Invalid proposal ID")
  const item = kv.get<Item>(prefix + t.id)
  check(item, "Proposal unavailable", 404)
  if (t.op === "studioProposal") {
    check(actor.id === item.authorId, "Proposal unavailable", 404)
    return summary(item, now)
  }
  check(t.digest === item.digest, "Proposal digest changed", 409)
  if (t.op === "studioReview") {
    check(typeof t.approve === "boolean", "Choose approve or reject")
    check(actor.id !== item.authorId, "A different administrator must review this proposal", 403)
    check(status(item, now) === "pending", "Proposal no longer pending", 409)
    item.reviewer = actor.name
    item.reviewerId = actor.id
    item.decidedAt = now
    item.state = t.approve ? "approved" : "rejected"
  } else {
    check(actor.id === item.authorId, "Only the proposer may apply this change", 403)
    check(
      typeof t.idempotencyKey === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(t.idempotencyKey),
      "Supply an idempotency key",
    )
    if (item.state === "applied") {
      check(item.idempotencyKey === t.idempotencyKey, "Already applied using a different key", 409)
      return { ...summary(item, now), replayed: true }
    }
    check(status(item, now) === "approved", "Independent approval required on an unexpired proposal", 409)
    const current = prepare(item.change)
    check(hash(item.dependencies) === hash(current.dependencies), "Dependencies changed. Propose again.", 409)
    item.version = publish(item.change).version
    item.idempotencyKey = t.idempotencyKey
    item.state = "applied"
    item.appliedAt = now
  }
  kv.put(prefix + item.id, item)
  return summary(item, now)
}
