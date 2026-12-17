import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type { Config, Context, Json } from "@waystone/core/types"
import { validateContext } from "@waystone/core/engine"
import { dbCall, fault, mac, validated, type Env, type Fault, type Reads } from "./common.js"
import { needs, pickTraits, storedTraits, type Needs } from "./profiles.js"
import type { Release } from "./releases.js"

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
export const SAMPLE_TTL = 7 * DAY
export const audienceSubject = (env: Env, name: string, id: string) =>
  mac(env.UNIT_SECRET, ["audience-subject-v1", name, id])

type Event = { uuid: string; event: string; properties: Record<string, unknown>; timestamp: number }
const traits = ["plan", "country", "locale", "platform", "appVersion", "deviceType", "tier", "staff"]
function allowed(input: unknown) {
  const result: Record<string, Json> = {}
  if (input && typeof input === "object") {
    for (const key of traits) {
      const value = (input as Record<string, unknown>)[key]
      if (
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_. +_-]{0,63}$/.test(value))
      )
        result[key] = value
    }
  }
  return result
}

// Rehearsal supports a deliberately small vocabulary. Never retain arbitrary
// event properties or raw business IDs just in case a future draft uses them.
export const measures = [
  "value",
  "amount",
  "amount_cents",
  "amountCents",
  "price",
  "revenue",
  "duration_ms",
  "latency_ms",
]
export const dimensions = [
  ...traits,
  "currency",
  "product",
  "status",
  "surface",
  "type",
  "success",
  "enabled",
  "outcome",
]
export const businessIds = [
  "order_id",
  "orderId",
  "transaction_id",
  "transactionId",
  "invoice_id",
  "invoiceId",
]
function eventDetails(env: Env, name: string, subject: string, properties: Event["properties"]) {
  const details: Record<string, Json> = {}
  for (const key of measures) {
    const value = properties[key]
    if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e12) details[key] = value
  }
  for (const key of dimensions) {
    if (Object.hasOwn(properties, key)) {
      const value = properties[key]
      if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
        details[key] = mac(env.UNIT_SECRET, ["audience-dimension-v1", name, key, JSON.stringify(value)])
      }
    }
  }
  for (const key of businessIds) {
    const value = properties[key]
    if (typeof value === "string" && value.trim() && value.length <= 256)
      details[key] = mac(env.UNIT_SECRET, ["audience-transaction-v1", name, subject, key, value])
  }
  return JSON.stringify(details)
}

function sampledContext(context: Context, identify: boolean) {
  // Keep only the fields needed for a reproducible local comparison. Stored
  // traits are read from the current profile at preview time.
  return {
    id: context.id,
    attributes: identify ? {} : allowed(context.attributes),
    groups: Object.fromEntries(
      Object.entries(context.groups ?? {}).map(([key, group]) => [
        key,
        { id: group.id, attributes: allowed(group.attributes) },
      ]),
    ),
  }
}

const encoder = new TextEncoder()
function sampleKey(env: Env, name: string) {
  const material = mac(env.UNIT_SECRET, ["audience-preview-key-v1", name])
  return crypto.subtle.importKey(
    "raw",
    Uint8Array.from(material.match(/../g)!, (x) => parseInt(x, 16)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  )
}
const seal = Effect.fn("Audience.seal")(function* (
  env: Env,
  name: string,
  subject: string,
  context: Context,
) {
  const plaintext = encoder.encode(JSON.stringify(context))
  if (plaintext.length > 8192) return null
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = yield* dbCall(() => sampleKey(env, name))
  const data = yield* dbCall(() =>
    crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(subject) }, key, plaintext),
  )
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)))
})

// Called only after the application authenticated a trusted server capture.
// Each event and its projections commit together. Retries reuse the same UUID.
export const observeStatements = (
  env: Env,
  name: string,
  context: Context,
  event: Event,
  sample: boolean,
): Effect.Effect<D1PreparedStatement[], Fault> =>
  Effect.gen(function* () {
    const now = Date.now()
    const at = event.timestamp
    if (!Number.isSafeInteger(at) || at < 0 || at > now) return []
    const db = env.DB
    const subject = audienceSubject(env, name, context.id)
    const id = mac(env.UNIT_SECRET, ["audience-event-v1", name, event.uuid])
    const statements = [
      db
        .prepare(
          `INSERT INTO audience_hits(env,ref,event_id,subject,expires_at)
        SELECT env, ref, ?, ?, MIN(expires_at, ? + window_ms)
        FROM audiences WHERE env=? AND event=? AND kind='rolling'
          AND created_at<=? AND expires_at>? AND ? + window_ms>?
        ON CONFLICT DO NOTHING`,
        )
        .bind(id, subject, at, name, event.event, at, now, at, now),
      // The Nth newest hit determines the precise instant the rolling count
      // falls below N. No cron or event scan is needed at evaluation time.
      db
        .prepare(
          `INSERT INTO audience_members(env,ref,subject,expires_at)
        SELECT env,ref,subject,expires_at FROM (
          SELECT h.env,h.ref,h.subject,h.expires_at,a.min_count,
                 ROW_NUMBER() OVER (PARTITION BY h.ref ORDER BY h.expires_at DESC) AS position
          FROM audience_hits h JOIN audiences a USING (env,ref)
          WHERE h.env=? AND h.subject=? AND h.expires_at>? AND a.event=?
        ) WHERE position=min_count
        ON CONFLICT(env,ref,subject) DO UPDATE SET expires_at=excluded.expires_at
        WHERE excluded.expires_at>audience_members.expires_at`,
        )
        .bind(name, subject, now, event.event),
    ]
    const identify = event.event === "$identify"
    if (sample && at + SAMPLE_TTL > now) {
      const encrypted = yield* seal(env, name, subject, sampledContext(context, identify))
      if (encrypted)
        statements.push(
          db
            .prepare(
              `INSERT INTO audience_samples(env,subject,encrypted,updated_at,event_id,expires_at)
          VALUES (?,?,?,?,?,?)
          ON CONFLICT(env,subject) DO UPDATE SET encrypted=excluded.encrypted,
            updated_at=excluded.updated_at, event_id=excluded.event_id, expires_at=excluded.expires_at
          WHERE (excluded.updated_at,excluded.event_id)>(audience_samples.updated_at,audience_samples.event_id)`,
            )
            .bind(name, subject, encrypted, at, id, at + SAMPLE_TTL),
          db
            .prepare(
              `INSERT INTO audience_observations(env,event_id,subject,event,details,occurred_at,expires_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
            )
            .bind(
              name,
              id,
              subject,
              event.event,
              eventDetails(env, name, subject, event.properties),
              at,
              at + SAMPLE_TTL,
            ),
        )
    }
    return statements
  })

export const observe = (env: Env, name: string, context: Context, event: Event, sample: boolean) =>
  Effect.gen(function* () {
    const statements = yield* observeStatements(env, name, context, event, sample)
    if (statements.length) yield* dbCall(() => env.DB.batch(statements))
  })

// The same steps prepare a request and every sampled subject.
const projection = `
  (SELECT json_group_array(m.ref) FROM audience_members m
     WHERE m.env=s.env AND m.subject=s.subject AND m.expires_at>?1) AS refs`
type Projection = { refs: string }

type Stored = {
  audiences: Effect.Effect<string[], Fault>
  traits: Effect.Effect<Record<string, Json>, Fault>
}
const stored = (env: Env, name: string, id: string, reads: Reads): Stored => ({
  audiences: dbCall(() =>
    reads.DB.prepare(`SELECT ${projection} FROM (SELECT ?2 AS env, ?3 AS subject) s`)
      .bind(Date.now(), name, audienceSubject(env, name, id))
      .first<Projection>(),
  ).pipe(
    Effect.flatMap((row) =>
      row ? Effect.succeed(JSON.parse(row.refs) as string[]) : fault(503, "Audience data unavailable"),
    ),
  ),
  traits: storedTraits(env, name, id, reads),
})

// An attribute the application sends wins over the stored one. Memberships are
// always ours: what nobody reads is empty, never what the application claims.
const hydrate = Effect.fn("Audience.hydrate")(function* (
  context: Context,
  { traits: keys, audiences: asked }: Needs,
  { audiences, traits }: Stored,
) {
  const missing = keys.filter((key) => !Object.hasOwn(context.attributes ?? {}, key))
  const [refs, found] = yield* Effect.all(
    [asked ? audiences : Effect.succeed([]), missing.length ? traits : Effect.succeed({})],
    { concurrency: "unbounded" },
  )
  return yield* validated(() =>
    validateContext({
      ...context,
      attributes: { ...pickTraits(found, missing), ...context.attributes, audiences: refs },
    }),
  )
})

// Reads the primary. Checking a claimed assignment needs the latest data.
// Answering a flag check needs the closest, so it names its own `reads`.
export const enrich = (env: Env, name: string, context: Context, config: Config, reads: Reads = env) =>
  hydrate(context, needs(config), stored(env, name, context.id, reads))

// For a caller that does not have the release yet. Every D1 round trip costs a
// request about 45 ms or more, so this asks about the person at the same time.
// It does not know what the release will need, and waits only for that.
export const withRelease = Effect.fn("Audience.withRelease")(function* (
  env: Env,
  name: string,
  context: Context,
  release: Effect.Effect<Release, Fault>,
  reads: Reads,
) {
  const { audiences, traits } = stored(env, name, context.id, reads)
  const started = {
    audiences: Fiber.join(yield* Effect.forkChild(audiences)),
    traits: Fiber.join(yield* Effect.forkChild(traits)),
  }
  return {
    ...(yield* release),
    enrich: (config: Config, also?: Partial<Needs>) =>
      hydrate(context, { ...needs(config), ...also }, started),
  }
})

type Sample = Projection & { encrypted: string; subject: string }
export const readSample = Effect.fn("Audience.readSample")(function* (
  env: Env,
  name: string,
  now: number,
  limit: number,
  traits: string[],
  ref?: string,
) {
  const rows = yield* dbCall(() =>
    env.DB.prepare(
      `SELECT s.subject,s.encrypted,${projection}
      FROM audience_samples s WHERE s.env=?2 AND s.expires_at>?1
      AND (?3 IS NULL OR EXISTS (
        SELECT 1 FROM audience_members m WHERE m.env=s.env AND m.ref=?3 AND m.subject=s.subject AND m.expires_at>?1
      )) ORDER BY s.subject LIMIT ?4`,
    )
      .bind(now, name, ref ?? null, limit)
      .all<Sample>(),
  )
  const key = yield* dbCall(() => sampleKey(env, name))
  const unavailable = () => fault(503, "Storage unavailable")
  return yield* Effect.forEach(
    rows.results,
    (row) =>
      Effect.gen(function* () {
        const bytes = yield* Effect.try({
          try: () => Uint8Array.from(atob(row.encrypted), (x) => x.charCodeAt(0)),
          catch: unavailable,
        })
        const plain = yield* dbCall(() =>
          crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(row.subject) },
            key,
            bytes.slice(12),
          ),
        )
        const context = yield* Effect.try({
          try: () => JSON.parse(new TextDecoder().decode(plain)) as Context,
          catch: unavailable,
        })
        return {
          subject: row.subject,
          context: yield* hydrate(
            context,
            { traits, audiences: true },
            {
              audiences: Effect.succeed(JSON.parse(row.refs) as string[]),
              traits: storedTraits(env, name, context.id, env),
            },
          ),
        }
      }),
    { concurrency: 32 },
  )
})

export function purgeAudiences(env: Env) {
  const now = Date.now()
  return env.DB.batch(
    ["members", "hits", "samples", "observations"].map((kind) =>
      env.DB.prepare(
        `DELETE FROM audience_${kind} WHERE rowid IN
      (SELECT rowid FROM audience_${kind} WHERE expires_at<=? ORDER BY expires_at LIMIT 1000)`,
      ).bind(now),
    ),
  )
}
