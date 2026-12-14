import type { Config } from "../core/types.js"
import { measurementPins } from "./metrics.js"
import * as Effect from "effect/Effect"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { authenticated, conflict, dbCall, fault, json, readBody, type Env } from "./common.js"
import { checkAudiences } from "./audiences.js"
import { latest, prepareRelease, publish, writeBatch, type Proposal } from "./releases.js"
import { results } from "./experiments.js"
import type { Flag } from "../core/types.js"

const checkReleaseInputs = (env: Env, name: string, config: Config) =>
  Effect.gen(function* () {
    yield* checkAudiences(env, name, config)
    const pins = measurementPins(config)
    if (!pins.length) return
    const studio = env.STUDIO
    if (!studio) return yield* fault(503, "Metric registry unavailable")
    const result = yield* dbCall(() =>
      studio.get(studio.idFromName(name)).fetch("https://warehouse.internal/", {
        method: "POST",
        body: JSON.stringify({ op: "verifyMetrics", pins }),
      }),
    )
    if (!result.ok)
      return yield* fault(409, "Check the pinned metric revision, event rule and measurement window")
  })

export type Actor = {
  id: string
  name: string
  role: "owner" | "admin" | "reviewer" | "editor" | "viewer"
}

const owner: Actor = { id: "owner", name: "Deployment owner", role: "owner" }
const roles = new Set(["admin", "reviewer", "editor", "viewer"])
const digest = (token: string) => bytesToHex(sha256(utf8ToBytes(token)))
const unauthorized = () => fault(401, "Invalid credentials for this environment")
const forbidden = () => fault(403, "Your role does not allow this action")
const now = () => new Date().toISOString()

// Look up only machine-generated 256-bit team tokens. A server SDK key grants
// no control-plane access. Never cache identities across requests.
export const authenticateActor = (request: Request, env: Env, name: string) =>
  Effect.gen(function* () {
    if (authenticated(request, env.ADMIN_TOKEN)) return owner
    const match = /^Bearer (ft_[0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "")
    if (!match) return yield* unauthorized()
    const actor = yield* dbCall(() =>
      env.DB.prepare(
        "SELECT id,name,role FROM team_members WHERE env=? AND token_hash=? AND revoked_at IS NULL",
      )
        .bind(name, digest(match[1]))
        .first<Actor>(),
    )
    if (!actor) return yield* unauthorized()
    return actor
  })

export const requireAdmin = (actor: Actor) =>
  actor.role === "admin" || actor.role === "owner" ? Effect.void : Effect.fail(forbidden())

export function auditStatement(db: D1Database, name: string, actor: Actor, action: string, detail: string) {
  return db
    .prepare(
      `INSERT INTO audit_log (env,actor_id,actor_name,actor_role,action,detail,created_at)
     VALUES (?,?,?,?,?,?,?)`,
    )
    .bind(name, actor.id, actor.name, actor.role, action, detail, now())
}

const policy = (db: D1Database, name: string) =>
  dbCall(
    async () =>
      (await db
        .prepare("SELECT require_approval FROM release_policy WHERE env=?")
        .bind(name)
        .first<number>("require_approval")) === 1,
  )

const members = (request: Request, db: D1Database, name: string, actor: Actor, param?: string) =>
  Effect.gen(function* () {
    if (actor.role !== "owner") return yield* forbidden()
    if (request.method === "GET" && !param) {
      const list = yield* dbCall(() =>
        db
          .prepare(
            `SELECT id,name,role,created_at AS createdAt FROM team_members
         WHERE env=? AND revoked_at IS NULL ORDER BY name COLLATE NOCASE`,
          )
          .bind(name)
          .all(),
      )
      return json({ members: list.results })
    }
    if (request.method !== "PUT") return yield* fault(404, "Not found")
    const body = yield* readBody(request)
    if (param) {
      if (body.revoke !== true) return yield* fault(400, "Confirm revocation")
      const member = yield* dbCall(() =>
        db
          .prepare("SELECT id,name,role FROM team_members WHERE env=? AND id=? AND revoked_at IS NULL")
          .bind(name, param)
          .first<Actor>(),
      )
      if (!member) return yield* fault(404, "Active member not found")
      const time = now()
      // A revoked author cannot have their queued releases accepted later.
      yield* writeBatch(db, [
        db.prepare("UPDATE team_members SET revoked_at=? WHERE env=? AND id=?").bind(time, name, param),
        db
          .prepare(
            `UPDATE reviews SET status='cancelled', decided_id=?, decided_name=?, decided_at=?,
           comment='Author access revoked' WHERE env=? AND author_id=? AND status='pending'`,
          )
          .bind(actor.id, actor.name, time, name, param),
        auditStatement(db, name, actor, "member.revoked", `${member.name} · ${member.role} · ${member.id}`),
      ])
      return json({ revoked: true })
    }
    const label = typeof body.name === "string" ? body.name.trim() : ""
    if (
      !label ||
      label.length > 80 ||
      /[\x00-\x1f\x7f]/.test(label) ||
      label.toLowerCase() === owner.name.toLowerCase()
    )
      return yield* fault(400, "Choose a unique member name of 1–80 characters")
    if (typeof body.role !== "string" || !roles.has(body.role))
      return yield* fault(400, "Expected admin, reviewer, editor or viewer")
    const id = crypto.randomUUID()
    const token = "ft_" + bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
    yield* writeBatch(db, [
      db
        .prepare("INSERT INTO team_members (env,id,name,role,token_hash,created_at) VALUES (?,?,?,?,?,?)")
        .bind(name, id, label, body.role, digest(token), now()),
      auditStatement(db, name, actor, "member.created", `${label} · ${body.role} · ${id}`),
    ])
    return json({ id, name: label, role: body.role, token }, 201)
  })

type Review = {
  id: string
  authorId: string
  message: string
  version: number
  config: string
  state: string
  evidence: string | null
  approvalEvidence: string | null
}

// Supersession is derived so a publish doesn't have to update an unbounded queue.
const reviewFields = `
  id,author_id AS authorId, author_name AS author, version,message,created_at AS createdAt,
  decided_id AS decidedId, decided_name AS decidedBy, decided_at AS decidedAt,comment,
  CASE WHEN status='pending' AND version<>COALESCE((SELECT MAX(version) FROM releases WHERE env=reviews.env),0)
    THEN 'superseded' ELSE status END AS state`

const listReviews = (db: D1Database, name: string) =>
  dbCall(
    async () =>
      (
        await db
          .prepare(
            `SELECT ${reviewFields} FROM reviews WHERE env=?
     ORDER BY (state='pending') DESC,created_at DESC,id DESC LIMIT 100`,
          )
          .bind(name)
          .all()
      ).results,
  )

type Study = Effect.Success<ReturnType<typeof results>>
export type RolloutEvidence = Study & {
  flag: string
  version: number
  variant: string
  action: "ship" | "rollback"
  evaluatedAt: string
}

function choices(flag: Flag | undefined, { experiment, report }: Study) {
  const blocked = (reason: string) => ({ variants: [] as string[], reason })
  if (!flag?.enabled) return blocked("This experiment is no longer running in the published release.")
  // The rollout hash includes the experiment id. Removing it on a partial
  // rollout can move people across the boundary even if the percentage stays put.
  const layer = experiment.layer
  if (
    (layer && (layer.start !== 0 || layer.end !== 10000)) ||
    flag.rules.some(
      (r) => r.ramp || r.steps || (r.rollout !== undefined && r.rollout !== 0 && r.rollout !== 10000),
    )
  )
    return blocked("Partial layers and scheduled or percentage rollouts require a manual targeting review.")
  if (report.srm.mismatch) return blocked("Resolve the sample ratio mismatch before proposing a rollout.")
  if (report.arms.some((arm) => arm.n < experiment.minPerArm))
    return blocked("Wait for the minimum number of completed windows in each arm.")
  const challengers = report.arms.filter((arm) => arm.variant !== experiment.control)
  // The stats engine checks the primary threshold and every guardrail for ship.
  const variants = challengers.filter((arm) => arm.decision === "ship").map((arm) => arm.variant)
  if (variants.length)
    return { variants, reason: "These variants cleared the primary target and all guardrails." }
  if (challengers.length && challengers.every((arm) => arm.decision === "reject"))
    return {
      variants: [experiment.control],
      reason: "Every challenger was rejected. Return eligible traffic to control.",
    }
  return blocked(
    "Keep collecting data. No challenger has cleared every gate and at least one is inconclusive.",
  )
}

const recommendation = (db: D1Database, name: string, id: string) =>
  Effect.gen(function* () {
    const { config, version } = yield* latest(db, name)
    const study = yield* results(db, name, id)
    const flag = config.flags.find((f) => f.experiment?.id === id)
    const options = choices(flag, study)
    return { config, flag, version, study, options }
  })

type Recommendation = Effect.Success<ReturnType<typeof recommendation>>

function evidenceFor(rec: Recommendation, variant: string): RolloutEvidence | undefined {
  if (!rec.flag || !rec.options.variants.includes(variant)) return undefined
  return {
    ...rec.study,
    version: rec.version,
    flag: rec.flag.key,
    variant,
    action: variant === rec.study.experiment.control ? "rollback" : "ship",
    evaluatedAt: now(),
  }
}

const queueReview = (
  db: D1Database,
  name: string,
  actor: Actor,
  proposal: Proposal,
  evidence?: RolloutEvidence,
) =>
  Effect.gen(function* () {
    const { version, config, message } = proposal
    const id = crypto.randomUUID()
    yield* writeBatch(db, [
      db
        .prepare(
          `INSERT INTO reviews (env,id,author_id,author_name,version,config,message,created_at,evidence)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          name,
          id,
          actor.id,
          actor.name,
          version,
          JSON.stringify(config),
          message,
          now(),
          evidence ? JSON.stringify(evidence) : null,
        ),
      auditStatement(db, name, actor, "review.requested", `${id} · based on v${version}`),
    ])
    return json(
      {
        id,
        version,
        state: "pending",
        ...(evidence && { action: evidence.action, variant: evidence.variant }),
      },
      201,
    )
  })

const recommend = (request: Request, env: Env, name: string, actor: Actor, id: string) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "POST") return yield* fault(404, "Not found")
    if (request.method === "POST" && actor.role !== "editor") yield* requireAdmin(actor)
    const rec = yield* recommendation(env.DB, name, id)
    const { flag, version, options, config } = rec
    if (request.method === "GET")
      return json({ ...rec.study, rollout: { ...options, version, flag: flag?.key } })
    const body = request.body ? yield* readBody(request, 1024) : {}
    if (Object.keys(body).some((k) => k !== "version" && k !== "variant"))
      return yield* fault(400, "Supply only the expected release version and a variant.")
    if (body.version !== undefined && body.version !== version) return yield* conflict()
    if (!flag || !options.variants.length) return yield* fault(409, options.reason)
    const variant = body.variant ?? (options.variants.length === 1 ? options.variants[0] : undefined)
    if (typeof variant !== "string") return yield* fault(400, "Choose a qualifying variant.")
    const evidence = evidenceFor(rec, variant)
    if (!evidence) return yield* fault(409, "This variant does not qualify. Refresh the results.")
    // Only replace the experiment allocation. Keep all original conditions,
    // fallback values, prerequisites, payloads and other flags unchanged.
    const updated = structuredClone(config)
    const target = updated.flags.find((f) => f.key === flag.key)!
    delete target.experiment
    for (const v of target.variants) v.weight = v.key === variant ? 10000 : 0
    const message = (evidence.action === "ship" ? "Ship " : "Return to control ") + variant + " · " + id
    const proposal = yield* prepareRelease(env.DB, name, { config: updated, version, message })
    yield* checkReleaseInputs(env, name, proposal.config)
    return yield* queueReview(env.DB, name, actor, proposal, evidence)
  })

const review = (request: Request, env: Env, name: string, actor: Actor, id: string) =>
  Effect.gen(function* () {
    const db = env.DB
    const entry = yield* dbCall(() =>
      db
        .prepare(
          `SELECT ${reviewFields},config,evidence,approval_evidence AS approvalEvidence FROM reviews WHERE env=? AND id=?`,
        )
        .bind(name, id)
        .first<Review>(),
    )
    if (!entry) return yield* fault(404, "Review not found")
    const config = JSON.parse(entry.config)
    const evidence = entry.evidence ? (JSON.parse(entry.evidence) as RolloutEvidence) : undefined
    if (request.method === "GET")
      return json({
        ...entry,
        config,
        evidence,
        approvalEvidence: entry.approvalEvidence ? JSON.parse(entry.approvalEvidence) : undefined,
      })
    if (request.method !== "PUT") return yield* fault(404, "Not found")
    const body = yield* readBody(request)
    const { decision, comment = "" } = body
    if (Object.keys(body).some((k) => k !== "decision" && k !== "comment"))
      return yield* fault(400, "Only a decision and optional comment are accepted")
    if (decision !== "approve" && decision !== "reject" && decision !== "cancel")
      return yield* fault(400, "Choose approve, reject or cancel")
    if (typeof comment !== "string" || comment.length > 512)
      return yield* fault(400, "Provide a comment of up to 512 characters")
    if (decision === "cancel") {
      if (actor.id !== entry.authorId) return yield* forbidden()
    } else {
      if (actor.id === entry.authorId)
        return yield* fault(403, "A different reviewer must decide this request")
      if (actor.role !== "reviewer") yield* requireAdmin(actor)
    }
    if (entry.state === "superseded") return yield* conflict()
    if (entry.state !== "pending") return yield* fault(409, "This request has already been decided")
    const state = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "cancelled"
    let checked: RolloutEvidence | undefined
    if (decision === "approve" && evidence) {
      const current = yield* recommendation(db, name, evidence.experiment.id)
      if (current.version !== entry.version) return yield* conflict()
      checked = evidenceFor(current, evidence.variant)
      if (!checked || checked.action !== evidence.action || checked.flag !== evidence.flag)
        return yield* fault(
          409,
          "The proposed variant no longer qualifies. Review the latest experiment results.",
        )
    }
    // A second concurrent decision hits review_unchanged and rolls back the entire batch.
    const update = db
      .prepare(
        `UPDATE reviews SET status=?,decided_id=?,decided_name=?,decided_at=?,comment=?,approval_evidence=?
       WHERE env=? AND id=?`,
      )
      .bind(
        state,
        actor.id,
        actor.name,
        now(),
        comment.trim(),
        checked ? JSON.stringify(checked) : null,
        name,
        id,
      )
    const audit = auditStatement(db, name, actor, "review." + state, id)
    if (decision !== "approve") {
      yield* writeBatch(db, [update, audit])
      return json({ id, state })
    }
    // Recheck every release invariant against the immutable submitted body.
    const proposal = yield* prepareRelease(db, name, {
      version: entry.version,
      message: entry.message,
      config,
    })
    yield* checkReleaseInputs(env, name, proposal.config)
    return json(
      yield* publish(
        db,
        name,
        proposal,
        actor.name,
        auditStatement(db, name, actor, "release.published", `v${entry.version + 1} · review ${id}`),
        { id, decision: update, audit },
      ),
    )
  })

/** Control-plane routes. An unhandled action continues through the management router. */
export const govern = (
  request: Request,
  env: Env,
  name: string,
  action: string,
  param: string | undefined,
  actor: Actor,
) =>
  Effect.gen(function* () {
    const db = env.DB
    if (action === "members") return yield* members(request, db, name, actor, param)
    if (param) {
      if (action === "reviews") return yield* review(request, env, name, actor, param)
      if (action === "recommend") return yield* recommend(request, env, name, actor, param)
      return undefined
    }
    const route = request.method + " " + action
    switch (route) {
      case "GET key":
        yield* requireAdmin(actor)
        yield* writeBatch(db, [auditStatement(db, name, actor, "sdk.key.read", "Server credential")])
        return undefined
      case "GET session":
        return json({ actor, requireApproval: yield* policy(db, name) })
      case "PUT policy": {
        if (actor.role !== "owner") return yield* forbidden()
        const { requireApproval } = yield* readBody(request)
        if (typeof requireApproval !== "boolean")
          return yield* fault(400, "Expected a boolean requireApproval")
        yield* writeBatch(db, [
          db
            .prepare(
              `INSERT INTO release_policy (env,require_approval) VALUES (?,?)
             ON CONFLICT(env) DO UPDATE SET require_approval=excluded.require_approval`,
            )
            .bind(name, Number(requireApproval)),
          auditStatement(
            db,
            name,
            actor,
            "policy.changed",
            requireApproval ? "Approval required" : "Direct publishing enabled",
          ),
        ])
        return json({ requireApproval })
      }
      case "GET audit": {
        const before = new URL(request.url).searchParams.get("before")
        if (before !== null && !/^[1-9]\d{0,14}$/.test(before))
          return yield* fault(400, "Invalid audit cursor")
        const list = yield* dbCall(() =>
          db
            .prepare(
              `SELECT id, actor_id AS actorId, actor_name AS actor,actor_role AS role,action,detail,created_at AS createdAt
           FROM audit_log WHERE env=? AND id<? ORDER BY id DESC LIMIT 101`,
            )
            .bind(name, before === null ? Number.MAX_SAFE_INTEGER : Number(before))
            .all<{ id: number }>(),
        )
        return json({
          entries: list.results.slice(0, 100),
          before: list.results.length > 100 ? list.results[99].id : null,
        })
      }
      case "GET reviews":
        return json({ reviews: yield* listReviews(db, name) })
      case "PUT reviews":
      case "PUT config": {
        if (route === "PUT config") {
          yield* requireAdmin(actor)
          if (yield* policy(db, name)) return yield* fault(403, "Submit this release for approval")
        } else if (actor.role !== "editor") yield* requireAdmin(actor)
        const proposal = yield* prepareRelease(db, name, yield* readBody(request, 512 * 1024))
        yield* checkReleaseInputs(env, name, proposal.config)
        if (route === "PUT reviews") return yield* queueReview(db, name, actor, proposal)
        return json(
          yield* publish(
            db,
            name,
            proposal,
            actor.name,
            auditStatement(db, name, actor, "release.published", `v${proposal.version + 1}`),
          ),
        )
      }
    }
    return undefined
  })
