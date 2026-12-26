import { Audience } from "@waystone/alchemy-product/Audiences"
import * as Effect from "effect/Effect"
import { validateConfig } from "@waystone/alchemy-product/Flags"
import type { Condition, Config, Flag } from "@waystone/alchemy-product/Flags"
import { dbCall, fault, json, readBody, validated, type Env, type Fault } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { writeBatch } from "./releases.js"
import { audienceSubject, DAY, HOUR } from "./audienceProjection.js"
import { preview } from "./audiencePreview.js"

export { observe, observeStatements, enrich, purgeAudiences, withRelease } from "./audienceProjection.js"

const isRef = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9_-]{0,47}@[1-9][0-9]{0,8}$/.test(value)
const audiencePath = "attributes.audiences"
const reserved = (path: string) => path === audiencePath || path.startsWith(audiencePath + ".")

// Walk the validated, acyclic targeting graph. A segment used in a test must
// be checked again even if we already inspected it for an ordinary rollout.
export function dependencies(config: Config) {
  const flags = new Map(config.flags.map((f) => [f.key, f]))
  const references = new Set<string>()
  const pinned = new Set<string>()
  const memo = new Map<string, boolean>()
  function visit(key: string, test: boolean, compute: () => boolean) {
    const id = key + (test ? ":test" : ":live")
    if (!memo.has(id)) memo.set(id, compute())
    return memo.get(id)!
  }
  function inspect(c: Condition, test: boolean): boolean {
    if ("all" in c || "any" in c) {
      // Do not short-circuit. Every dependency must be validated.
      return ("all" in c ? c.all : c.any).map((child) => inspect(child, test)).includes(true)
    }
    if ("not" in c) {
      if (inspect(c.not, test)) throw Error("Audience membership cannot be negated")
      return false
    }
    if ("segment" in c) return segment(c.segment, test)
    if ("flag" in c) {
      const f = flags.get(c.flag)!
      const hasAudience = flag(f, test)
      if (hasAudience && c.variant === f.fallback)
        throw Error("Cannot target the fallback of an audience-dependent prerequisite")
      return hasAudience
    }
    if (!reserved(c.path)) return false
    if (c.path !== audiencePath || c.op !== "contains" || !isRef(c.value))
      throw Error("Target attributes.audiences with contains and an explicit key@version")
    references.add(c.value)
    if (test) pinned.add(c.value)
    return true
  }
  function segment(key: string, test: boolean): boolean {
    return visit("s:" + key, test, () => inspect(config.segments[key]!, test))
  }
  function flag(f: Flag, test: boolean): boolean {
    return visit("f:" + f.key, test, () =>
      f.rules
        .map((rule) => {
          if (rule.bucketBy && reserved(rule.bucketBy)) throw Error("Cannot bucket by audience membership")
          return inspect(rule.when, test)
        })
        .includes(true),
    )
  }
  for (const key of Object.keys(config.segments)) segment(key, false)
  for (const f of config.flags) {
    const hasAudience = flag(f, !!f.experiment)
    if (hasAudience && f.experiment && f.group)
      throw Error("A user audience cannot define eligibility for a group experiment")
  }
  return { references, pinned }
}

export const checkAudiences = (env: Env, name: string, config: Config): Effect.Effect<void, Fault> =>
  Effect.gen(function* () {
    const { references, pinned } = yield* validated(() => dependencies(config))
    if (!references.size) return
    const current = yield* dbCall(() =>
      env.DB.prepare(
        `SELECT ref,kind,source,EXISTS(SELECT 1 FROM studio_audience_proof p
      WHERE p.env=audiences.env AND p.ref=audiences.ref) proven FROM audiences
      WHERE env=? AND ref IN (SELECT value FROM json_each(?)) AND expires_at>?`,
      )
        .bind(name, JSON.stringify([...references]), Date.now())
        .all<{ ref: string; kind: string; source: string | null; proven: number }>(),
    )
    if (current.results.length !== references.size)
      return yield* fault(409, "An audience version is missing or expired")
    if (current.results.some((row) => row.source?.startsWith("studio:") && !row.proven))
      return yield* fault(409, "Rebuild this audience from a verified Studio snapshot before release")
    if (current.results.some((row) => row.kind === "rolling" && pinned.has(row.ref)))
      return yield* fault(409, "Freeze rolling audiences before using them in an experiment")
  })

const ready = (env: Env, name: string, ref: unknown, now: number) =>
  Effect.gen(function* () {
    if (!isRef(ref)) return yield* fault(400, "Expected a key@version audience reference")
    if (
      !(yield* dbCall(() =>
        env.DB.prepare("SELECT 1 FROM audiences WHERE env=? AND ref=? AND expires_at>?")
          .bind(name, ref, now)
          .first(),
      ))
    )
      return yield* fault(409, "Audience version missing or expired")
    return ref
  })

type Body = Record<string, unknown>
const bounded = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max

export const createAudience = (
  env: Env,
  name: string,
  actor: Actor,
  body: Body,
  provenance?: string,
  proof?: { projected: number; dataAt: number },
) =>
  Effect.gen(function* () {
    const { key, kind, ttlDays = 90 } = body
    if (typeof key !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(key) || !bounded(ttlDays, 365))
      return yield* fault(400, "Choose a lowercase audience key and a lifetime of 1–365 days")
    const db = env.DB
    const now = Date.now()
    const expires = now + ttlDays * DAY
    const version = yield* dbCall(() =>
      db
        .prepare("SELECT COALESCE(MAX(version),0)+1 AS v FROM audiences WHERE env=? AND key=?")
        .bind(name, key)
        .first<number>("v"),
    )
    if (!version) return yield* fault(503, "Audience registry unavailable")
    const ref = key + "@" + version
    let event: string | null = null,
      minCount: number | null = null,
      windowMs: number | null = null,
      source: string | null = null
    const members: D1PreparedStatement[] = []
    if (kind === "static") {
      if (
        !Array.isArray(body.members) ||
        body.members.length > 1000 ||
        !body.members.every(
          (id) => typeof id === "string" && id.trim() && id.trim() === id && id.length <= 256,
        )
      )
        return yield* fault(400, "Supply up to 1,000 nonblank user IDs of at most 256 characters")
      source = provenance ?? null
      const hashes = new Set(body.members.map((id) => audienceSubject(env, name, id)))
      members.push(
        db
          .prepare(
            `INSERT INTO audience_members(env,ref,subject,expires_at)
        SELECT ?,?,value,? FROM json_each(?)`,
          )
          .bind(name, ref, expires, JSON.stringify([...hashes])),
      )
    } else if (kind === "rolling") {
      if (
        typeof body.event !== "string" ||
        !body.event.trim() ||
        body.event.trim() !== body.event ||
        body.event.length > 200 ||
        !bounded(body.minCount, 1000) ||
        !bounded(body.windowHours, 2160)
      )
        return yield* fault(400, "Supply an event, minCount 1–1,000 and windowHours 1–2,160")
      if (
        body.source !== undefined &&
        body.source !== null &&
        body.source !== "browser" &&
        body.source !== "server"
      )
        return yield* fault(400, "Optional rolling audience source must be 'browser' or 'server'")
      event = body.event
      minCount = body.minCount
      source = body.source ?? null
      windowMs = Audience.atLeast(minCount, event, source ? { source: source as "browser" | "server" } : undefined).within(
        body.windowHours,
      ).windowMs
    } else if (kind === "frozen") {
      source = yield* ready(env, name, body.source, now)
      const unverified = yield* dbCall(() =>
        db
          .prepare(
            `SELECT 1 FROM audiences a WHERE env=? AND ref=? AND
        source LIKE 'studio:%' AND NOT EXISTS(SELECT 1 FROM studio_audience_proof p WHERE p.env=a.env AND p.ref=a.ref)`,
          )
          .bind(name, source)
          .first(),
      )
      if (unverified)
        return yield* fault(409, "Rebuild this audience from a verified Studio snapshot before freezing it")
      members.push(
        db
          .prepare(
            `INSERT INTO audience_members(env,ref,subject,expires_at)
        SELECT env,?,subject,? FROM audience_members WHERE env=? AND ref=? AND expires_at>?`,
          )
          .bind(ref, expires, name, source, now),
      )
    } else return yield* fault(400, "Expected a static, rolling or frozen audience")
    if (proof)
      members.push(
        db
          .prepare("INSERT INTO studio_audience_proof VALUES(?,?,?,?)")
          .bind(name, ref, proof.projected, proof.dataAt),
      )
    // The version and its entire member set become visible in one transaction.
    // The unique key refuses racing imports rather than merging two versions.
    yield* writeBatch(db, [
      db
        .prepare(
          `INSERT INTO audiences(env,key,version,ref,kind,event,min_count,window_ms,source,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(name, key, version, ref, kind, event, minCount, windowMs, source, now, expires),
      ...members,
      auditStatement(db, name, actor, "audience.created", ref + " · " + kind),
    ]).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (
            error.status === 503 &&
            (yield* dbCall(() =>
              db.prepare("SELECT 1 FROM audiences WHERE env=? AND ref=?").bind(name, ref).first(),
            ))
          )
            return yield* fault(409, "Concurrent audience import. Reload before retrying.")
          return yield* error
        }),
      ),
    )
    return json({ ref, version }, 201)
  })

const list = (env: Env, name: string) =>
  Effect.gen(function* () {
    const now = Date.now()
    const [rows, count] = yield* dbCall(() =>
      env.DB.batch<Record<string, unknown>>([
        env.DB.prepare(
          `SELECT key,version,ref,kind,event,min_count AS minCount,window_ms/? AS windowHours,
      source,created_at AS createdAt,expires_at AS expiresAt,
      (SELECT COUNT(*) FROM audience_members m WHERE m.env=a.env AND m.ref=a.ref AND m.expires_at>?) AS members
      FROM audiences a WHERE env=? ORDER BY created_at DESC,ref DESC LIMIT 256`,
        ).bind(HOUR, now, name),
        env.DB.prepare("SELECT COUNT(*) AS n FROM audience_samples WHERE env=? AND expires_at>?").bind(
          name,
          now,
        ),
      ]),
    )
    return json({
      audiences: rows.results.map((row) => ({
        ...row,
        createdAt: new Date(Number(row.createdAt)).toISOString(),
        expiresAt: new Date(Number(row.expiresAt)).toISOString(),
        ready: Number(row.expiresAt) > now,
      })),
      sampleSize: count.results[0].n,
    })
  })

export const audiences = (
  request: Request,
  env: Env,
  name: string,
  actor: Actor,
): Effect.Effect<Response, Fault> =>
  Effect.gen(function* () {
    if (request.method === "GET") return yield* list(env, name)
    if (request.method !== "POST") return yield* fault(405, "Use GET or POST")
    yield* requireAdmin(actor)
    const body = yield* readBody(request, 512 * 1024)
    if (body.op === "create") return yield* createAudience(env, name, actor, body)
    if (body.op === "preview") {
      const config = yield* validated(() => validateConfig(body.config))
      yield* checkAudiences(env, name, config)
      const audience =
        body.audience === undefined ? undefined : yield* ready(env, name, body.audience, Date.now())
      const limit = body.limit ?? 100
      if (!bounded(limit, 1000)) return yield* fault(400, "Preview limit must be 1–1,000")
      return yield* preview(env, name, actor, body, config, limit, audience)
    }
    return yield* fault(400, "Expected create or preview")
  })
