import { relay, type ReviewIntent } from "@waystone/alchemy-product/Domain/Intent"
import * as Effect from "effect/Effect"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { Condition, Config, Flag } from "@waystone/alchemy-product/Flags"
import { validateConfig } from "@waystone/alchemy-product/Flags"
import { releaseFact } from "./facts.js"
import { activationKey, bindings, metricsFor } from "@waystone/alchemy-product/Experiments"
import { hookStatement } from "./hooks.js"
import { exportBuffer } from "./ingestion.js"
import { conflict, dbCall, fault, validated, type Env, type Reads } from "./common.js"

export type Release = { version: number; config: Config }
type Stored = { version: number; config: string }

export const latest = (db: Reads["DB"], name: string) =>
  dbCall(() =>
    db
      .prepare("SELECT version, config FROM releases WHERE env = ? ORDER BY version DESC LIMIT 1")
      .bind(name)
      .first<Stored>(),
  ).pipe(
    Effect.map((row): Release =>
      row
        ? { version: row.version, config: JSON.parse(row.config) }
        : { version: 0, config: { flags: [], segments: {} } },
    ),
  )

// How long a flag check uses a release without asking again, and how old the
// one it answers with may get while this Worker fetches the next.
const CURRENT_MS = 5_000
const STALE_MS = 30_000
// Keep only completed reads. A cross-request promise can leak I/O between Worker requests.
const cache = new Map<string, { release: Release; at: number; expires: number }>()

export const refresh = (db: Reads["DB"], name: string) =>
  Effect.gen(function* () {
    const at = Date.now()
    const release = yield* latest(db, name)
    const held = cache.get(name)
    // Replicas differ. Having seen a release, never go back to an older one.
    if (held && held.release.version > release.version) return held.release
    if (!held && cache.size >= 16) cache.delete(cache.keys().next().value!)
    cache.set(name, { release, at, expires: at + CURRENT_MS })
    return release
  })

// The release to answer with right now, or nothing if it must be read first.
// `later` keeps a request alive for work its answer does not wait for.
export function remembered(db: Reads["DB"], name: string, later?: (work: Promise<unknown>) => void) {
  const held = cache.get(name)
  const now = Date.now()
  if (!held) return
  if (now >= held.expires) {
    if (!later || now - held.at >= STALE_MS) return
    // One request a second tries, however many arrive.
    held.expires = now + 1_000
    later(Effect.runPromise(refresh(db, name)).catch(() => {}))
  }
  return held.release
}

// A poll with an unchanged ETag reads only the version across the D1 binding.
export const snapshot = (db: D1Database, name: string, previous: string | null) =>
  Effect.gen(function* () {
    const row = yield* dbCall(() =>
      db
        .prepare(
          `SELECT version, CASE WHEN ? = '"' || env || '-' || version || '"' THEN NULL ELSE config END AS config
     FROM releases WHERE env = ? ORDER BY version DESC LIMIT 1`,
        )
        .bind(previous, name)
        .first<{ version: number; config: string | null }>(),
    )
    const version = row?.version ?? 0
    const tag = '"' + name + "-" + version + '"'
    const config: Config | undefined =
      previous === tag ? undefined : row?.config ? JSON.parse(row.config) : { flags: [], segments: {} }
    return { tag, version, config }
  })

export const history = (db: D1Database, name: string) =>
  dbCall(() =>
    db
      .prepare(
        `SELECT r.version, r.created_at AS createdAt, r.message, r.publisher,
                r.review_id AS reviewId, q.author_name AS author
             FROM releases r LEFT JOIN reviews q ON r.env=q.env AND r.review_id=q.id
             WHERE r.env=? ORDER BY r.version DESC LIMIT 100`,
      )
      .bind(name)
      .all(),
  ).pipe(Effect.map(({ results }) => results))

export const historical = (db: D1Database, name: string, version: number) =>
  Effect.gen(function* () {
    const row = yield* dbCall(() =>
      db
        .prepare("SELECT version, config FROM releases WHERE env = ? AND version = ?")
        .bind(name, version)
        .first<Stored>(),
    )
    if (!row) return yield* fault(404, "Release not found")
    return { version: row.version, config: JSON.parse(row.config) as Config }
  })

function hash(value: unknown) {
  const canonical = JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
  return bytesToHex(sha256(utf8ToBytes(canonical)))
}

// The validator has already checked references and cycles. Hash each dependency once
// so an edit to a nested segment cannot silently redefine an ongoing experiment.
function designs(config: Config) {
  const flags = new Map(config.flags.map((flag) => [flag.key, flag]))
  const memo = new Map<string, string>()
  function digest(key: string, item: Condition | Flag): string {
    const hit = memo.get(key)
    if (hit) return hit
    const deps: string[] = []
    function visit(c: Condition): void {
      if ("all" in c) c.all.forEach(visit)
      else if ("any" in c) c.any.forEach(visit)
      else if ("not" in c) visit(c.not)
      else if ("segment" in c) deps.push(digest("s:" + c.segment, config.segments[c.segment]))
      else if ("flag" in c) deps.push(digest("f:" + c.flag, flags.get(c.flag)!))
    }
    if ("rules" in item) item.rules.forEach((r) => visit(r.when))
    else visit(item)
    // Variant labels and variable row order are presentation metadata. Keep the
    // old fingerprint for legacy flags, including nested prerequisites.
    const design =
      "rules" in item
        ? {
            ...item,
            variants: item.variants.map(({ name: _label, ...variant }) => variant),
            variables: item.variables?.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
          }
        : item
    if ("rules" in item && item.experiment?.measurement)
      deps.push(hash(bindings(item.experiment, config.events!)))
    const result = hash([design, deps])
    memo.set(key, result)
    return result
  }
  return config.flags.flatMap((flag) => {
    if (!flag.experiment) return []
    // An operator can pause the experiment and edit its description.
    const fingerprint = digest("root:" + flag.key, { ...flag, enabled: true, description: "" })
    return [{ id: flag.experiment.id, fingerprint, flag }]
  })
}

export const prepareRelease = (db: D1Database, name: string, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    if (typeof body.message !== "string" || !body.message.trim() || body.message.length > 256)
      return yield* fault(400, "Provide a release message of 1–256 characters")
    if (!Number.isSafeInteger(body.version) || Number(body.version) < 0)
      return yield* fault(400, "Provide a nonnegative version")
    const config = yield* validated(() => validateConfig(body.config))
    const current = yield* latest(db, name)
    if (body.version !== current.version) return yield* conflict()
    const registry = designs(config)
    const statements: D1PreparedStatement[] = []
    if (registry.length) {
      const ids = JSON.stringify(registry.map((d) => d.id))
      const previous = yield* dbCall(() =>
        db
          .prepare(
            "SELECT id, fingerprint FROM experiments WHERE env = ? AND id IN (SELECT value FROM json_each(?))",
          )
          .bind(name, ids)
          .all<{ id: string; fingerprint: string }>(),
      )
      const existing = new Map(previous.results.map((row) => [row.id, row.fingerprint]))
      for (const d of registry) {
        if (existing.has(d.id) && existing.get(d.id) !== d.fingerprint)
          return yield* fault(
            409,
            "Design for " + d.id + " is locked. Choose a new experiment ID to change it.",
          )
      }
      const fresh = registry.filter((d) => !existing.has(d.id))
      if (fresh.length)
        statements.push(
          db
            .prepare(
              `INSERT INTO experiments (env, id, fingerprint, flag)
       SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.fingerprint'), json_extract(value, '$.flag')
       FROM json_each(?)`,
            )
            .bind(name, JSON.stringify(fresh)),
        )
      const routes = fresh.flatMap(({ flag, id }) => {
        const e = flag.experiment!
        const mapped = bindings(e, config.events ?? {})
        if (!mapped) return []
        const window = e.windowHours * 3600000
        const grace = (e.measurement!.latenessMinutes ?? 0) * 60000
        const matches = metricsFor(e).map((m, i) => ({
          id,
          metric: m.key,
          rule: mapped.outcomes[i],
          duration: (mapped.activation ? 2 : 1) * window + grace,
        }))
        if (mapped.activation)
          matches.push({ id, metric: activationKey, rule: mapped.activation, duration: window + grace })
        return matches
      })
      if (routes.length)
        statements.push(
          db
            .prepare(
              `INSERT INTO metric_routes(env,event,experiment,metric,rule,duration_ms)
        SELECT ?,json_extract(value,'$.rule.event'),json_extract(value,'$.id'),
          json_extract(value,'$.metric'),json_extract(value,'$.rule'),json_extract(value,'$.duration') FROM json_each(?)`,
            )
            .bind(name, JSON.stringify(routes)),
        )
    }
    // Retire the index entries only once even the last possible enrollment
    // has matured. A resumed experiment uses its original locked routes.
    const enabled = (release: Config) =>
      release.flags.flatMap((f) => (f.enabled && f.experiment?.measurement ? [f.experiment.id] : []))
    const active = enabled(config)
    const stopped = enabled(current.config).filter((id) => !active.includes(id))
    if (stopped.length)
      statements.push(
        db
          .prepare(
            `UPDATE metric_routes SET expires_ms=unixepoch('subsec')*1000+duration_ms
      WHERE env=? AND experiment IN (SELECT value FROM json_each(?))`,
          )
          .bind(name, JSON.stringify(stopped)),
      )
    if (active.length)
      statements.push(
        db
          .prepare(
            `UPDATE metric_routes SET expires_ms=NULL WHERE env=? AND expires_ms IS NOT NULL
      AND experiment IN (SELECT value FROM json_each(?))`,
          )
          .bind(name, JSON.stringify(active)),
      )
    return { version: current.version, config, message: body.message.trim(), statements }
  })

// The triggers and unique constraints enforce policy and state transitions even
// for concurrent writers. Surface only known conflicts, never the database text.
export const writeBatch = (db: D1Database, statements: D1PreparedStatement[], intent?: ReviewIntent) =>
  Effect.tryPromise({
    try: async () => {
      if (intent) await relay(db, intent, statements)
      else await db.batch(statements)
    },
    catch: (cause) => {
      const message = String(cause)
      if (message.includes("actor revoked")) return fault(401, "Account revoked")
      if (message.includes("approval required")) return fault(403, "Submit this release for approval")
      if (message.includes("stale review")) return conflict()
      if (/invalid review transition|review mismatch|review_mismatch/.test(message))
        return fault(409, "This request has changed. Refresh the review queue.")
      if (/UNIQUE constraint failed: team_members/.test(message))
        return fault(409, "That team member name is in use")
      return fault(503, "Storage unavailable")
    },
  })

export type Proposal = Effect.Success<ReturnType<typeof prepareRelease>>

export const publish = (
  env: Env,
  name: string,
  proposal: Proposal,
  publisher: string,
  audit: D1PreparedStatement,
  review?: { intent: ReviewIntent; id: string; decision: D1PreparedStatement; audit: D1PreparedStatement },
) =>
  Effect.gen(function* () {
    const db = env.DB
    const { config, message } = proposal
    const version = proposal.version + 1
    const publishedAt = Date.now()
    const statements = [
      ...(review ? [review.decision, review.audit] : []),
      db
        .prepare(
          `INSERT INTO releases (env, version, config, message, created_at, publisher, review_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          name,
          version,
          JSON.stringify(config),
          message,
          new Date(publishedAt).toISOString(),
          publisher,
          review?.id ?? null,
        ),
      ...proposal.statements,
      audit,
      hookStatement(db, name, version),
      releaseFact(db, name, version, publishedAt, !!review, yield* exportBuffer(env, name)),
    ]
    // D1 batches are atomic. If two publishers saw version N, only one can insert N+1.
    yield* writeBatch(db, statements, review?.intent).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if ((yield* latest(db, name)).version !== proposal.version) return yield* conflict()
          return yield* error
        }),
      ),
    )
    cache.delete(name)
    return { version, config }
  })
