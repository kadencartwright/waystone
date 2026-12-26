import { Exposure } from "@waystone/alchemy-product/Experiments"
import * as Effect from "effect/Effect"
import { validateCaptureRow } from "@waystone/protocol/validation"
import type { CaptureRow } from "@waystone/protocol"
import type { CaptureResult, ProductEvent } from "@waystone/alchemy-product/internal/capture"
import type { Context, Decision, Json } from "@waystone/alchemy-product/Flags"
import {
  activationKey,
  matches,
  metricsFor,
  isNumeric,
  type EventRule,
} from "@waystone/alchemy-product/Experiments"
import { evaluate } from "@waystone/alchemy-product/Flags"
import { admission, observation, subjectId, type Study } from "./facts.js"
import { requireAdmin, type Actor } from "./governance.js"
import { latest } from "./releases.js"
import { dbCall, fault, mac, unitHash, validated, readBody, json, type Env } from "./common.js"
import { exportBuffer } from "./ingestion.js"
import { applyTraits } from "./profiles.js"
import { enrich, observeStatements } from "./audiences.js"

type Input = Record<string, unknown>
type Route = { flag: string; metric: string; rule: string }
const isObject = (v: unknown): v is Input => !!v && typeof v === "object" && !Array.isArray(v)
function parse(body: Input, browser: boolean, now: number) {
  const { uuid, event, properties = {}, rendered = [], timestamp = now } = body
  const allowed = [
    "uuid",
    "event",
    "properties",
    "timestamp",
    "rendered",
    ...(browser ? [] : ["context", "sample"]),
  ]
  if (
    Object.keys(body).some((k) => !allowed.includes(k)) ||
    (body.sample !== undefined && typeof body.sample !== "boolean") ||
    typeof uuid !== "string" ||
    !uuid.length ||
    uuid.length > 100 ||
    typeof event !== "string" ||
    !isObject(properties) ||
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    timestamp > now + 300000 ||
    !Array.isArray(rendered) ||
    rendered.length > 32
  )
    throw Error("Invalid product event")
  const seen = new Set<string>()
  for (const d of rendered) {
    if (
      !isObject(d) ||
      typeof d.key !== "string" ||
      !d.key ||
      d.key.length > 96 ||
      seen.has(d.key) ||
      typeof d.variant !== "string" ||
      !d.variant ||
      d.variant.length > 96 ||
      typeof d.version !== "number" ||
      !Number.isSafeInteger(d.version) ||
      d.version < 1
    )
      throw Error("Invalid rendered decision")
    seen.add(d.key)
  }
  // Browser clocks cannot establish experiment timing. Reject future server
  // timestamps rather than credit a conversion before it actually happens.
  if (!browser && timestamp > now) throw Error("Timestamp must not be in the future")
  if (Object.keys(properties).some((k) => k.startsWith("$waystone_")))
    throw Error("Reserved decision properties")
  return {
    uuid,
    event,
    properties: properties as Record<string, Json>,
    rendered: rendered as NonNullable<ProductEvent["rendered"]>,
    timestamp: browser ? now : timestamp,
  }
}

function clean(row: CaptureRow, now: number) {
  // Both Workers use the exact same normalization and redaction code. Restore
  // the sanitized trait operations for whichever Worker keeps the profile.
  const normalized = validateCaptureRow(row, now)
  if (Object.keys(normalized.set).length) row.properties.$set = normalized.set
  if (Object.keys(normalized.setOnce).length) row.properties.$set_once = normalized.setOnce
  if (normalized.unset.length) row.properties.$unset = normalized.unset
  return { ...normalized, linkedId: normalized.anonymousId ?? normalized.alias }
}

// Publication locks the design, including prerequisites and event rules, by
// experiment ID. An earlier release can share today's eligibility check only
// if it actually enabled the same experiment on the same flag. Look up at most
// 32 keys in one query, without pulling full snapshots across the D1 binding.
const earlierAssignments = (
  db: D1Database,
  name: string,
  version: number,
  rendered: NonNullable<ProductEvent["rendered"]>,
  decisions: Record<string, Decision>,
) =>
  Effect.gen(function* () {
    const candidates = rendered.flatMap((shown) => {
      const decision = decisions[shown.key]
      return shown.version < version && decision?.experiment && decision.variant === shown.variant
        ? [{ key: shown.key, version: shown.version, experiment: decision.experiment }]
        : []
    })
    if (!candidates.length) return new Set<string>()
    const rows = yield* dbCall(() =>
      db
        .prepare(
          `SELECT json_extract(f.value,'$.key') AS key
           FROM json_each(?) c CROSS JOIN releases r CROSS JOIN json_each(r.config,'$.flags') f
           WHERE r.env=? AND r.version=json_extract(c.value,'$.version')
             AND json_extract(f.value,'$.enabled')=1
             AND json_extract(f.value,'$.key')=json_extract(c.value,'$.key')
             AND json_extract(f.value,'$.experiment.id')=json_extract(c.value,'$.experiment')`,
        )
        .bind(JSON.stringify(candidates), name)
        .all<{ key: string }>(),
    )
    return new Set(rows.results.map((row) => row.key))
  })

export const capture = (env: Env, name: string, context: Context, body: Input, keys?: string[]) =>
  Effect.gen(function* () {
    const now = Date.now()
    const source = keys ? "browser" : "server"
    const { uuid, event, properties, rendered, timestamp } = yield* validated(() => parse(body, !!keys, now))
    const subject = subjectId(env, name, context.id)
    const row: CaptureRow = { uuid, event, properties, distinct_id: context.id, timestamp, source, subject }
    const { linkedId, ...traits } = yield* validated(() => clean(row, now))
    const digest = mac(env.UNIT_SECRET, [
      "capture-v1",
      name,
      source,
      subject,
      JSON.stringify([
        event,
        properties,
        keys ? null : body.timestamp,
        rendered,
        body.sample ?? false,
        context.groups,
      ]),
    ])
    const remember = Effect.gen(function* () {
      if (!(yield* applyTraits(env, name, row, traits))) receipt.warnings.push("Profile exceeds 128 KiB")
      return receipt
    })
    const receipt: CaptureResult = { uuid, duplicate: false, enrolled: [], credited: [], warnings: [] }
    const duplicate = () =>
      Effect.gen(function* () {
        const prior = yield* dbCall(() =>
          env.DB.prepare("SELECT digest FROM capture_receipts WHERE env=? AND source=? AND uuid=?")
            .bind(name, source, uuid)
            .first<string>("digest"),
        )
        if (prior && prior !== digest) return yield* fault(409, "Event ID already used for different data")
        return !!prior
      })
    if (yield* duplicate()) {
      // The first attempt may have stopped between its commit and the profile.
      yield* remember
      return { ...receipt, duplicate: true }
    }
    const { version, config } = yield* latest(env.DB, name)
    const db = env.DB
    const verified: Record<string, string> = Object.create(null)
    // Group membership is bound at the time of each event. Keep only an
    // experiment-specific digest of the matched group in the analytical row.
    const groupUnits: Record<string, string> = Object.create(null)
    const writes: D1PreparedStatement[] = []
    const buffer = yield* exportBuffer(env, name)
    const evidence = { source, uuid, subject, at: timestamp, buffer } as const
    const credits = new Map<number, { list: string[]; label: string }>()
    const flags = new Map(config.flags.map((flag) => [flag.key, flag]))
    if (keys && rendered.some(({ key }) => !keys.includes(key) || !flags.get(key)?.browser))
      return yield* fault(403, "Flag outside session scope")
    const hydrated = rendered.length ? yield* enrich(env, name, context, config) : context
    const decisions = evaluate(config, hydrated, { keys: rendered.map((d) => d.key), now })
    const earlier = yield* earlierAssignments(db, name, version, rendered, decisions)
    for (const shown of rendered) {
      const flag = flags.get(shown.key)
      const decision = decisions[shown.key]
      if (
        !flag ||
        !decision?.rule ||
        decision.variant !== shown.variant ||
        (shown.version !== version && !earlier.has(shown.key))
      ) {
        receipt.warnings.push("Unverified assignment for " + shown.key)
        continue
      }
      verified[shown.key] = shown.variant
      const e = flag.experiment
      if (!e?.measurement || !decision.unit) continue
      const exposure = Exposure.rendered(
        {
          ...decision,
          version: shown.version,
          verifiedVersion: earlier.has(shown.key) ? shown.version : version,
          renderedVariant: shown.variant,
        },
        uuid,
      )
      if (!exposure) continue
      const rule = config.events![e.measurement.exposure]
      if (!matches(rule, event, properties, source)) continue
      // Never manufacture old assignments from today's config for a backfill.
      if (now - timestamp > 300000) {
        delete verified[shown.key]
        receipt.warnings.push("Exposure too old for " + shown.key)
        continue
      }
      if (flag.group) groupUnits[e.id] = unitHash(env, name, e.id, decision.unit)
      credits.set(writes.length, { list: receipt.enrolled, label: e.id })
      writes.push(
        admission(
          env,
          name,
          { ...flag, experiment: e },
          exposure.unit,
          exposure.variant,
          version,
          evidence,
          shown.version,
        ),
      )
    }

    // Frozen routes remain addressable after a pause. The SQL projection admits
    // only a unit with a matching enrollment and a still-open attribution window.
    const routes = yield* dbCall(() =>
      db
        .prepare(
          `SELECT d.flag,r.metric,r.rule FROM metric_routes r
      JOIN experiments d ON d.env=r.env AND d.id=r.experiment
      WHERE r.env=? AND r.event=? AND (r.expires_ms IS NULL OR r.expires_ms>unixepoch('subsec')*1000)`,
        )
        .bind(name, event)
        .all<Route>(),
    )
    for (const route of routes.results) {
      const rule: EventRule = JSON.parse(route.rule)
      if (!matches(rule, event, properties, source)) continue
      const study: Study = JSON.parse(route.flag)
      if (keys && (!study.browser || !keys.includes(study.key))) continue
      const unit = study.group ? context.groups?.[study.group]?.id : context.id
      if (!unit) continue
      if (study.group) groupUnits[study.experiment.id] = unitHash(env, name, study.experiment.id, unit)
      if (route.metric === activationKey) {
        credits.set(writes.length, {
          list: receipt.credited,
          label: study.experiment.id + "/" + activationKey,
        })
        writes.push(observation(env, name, study, unit, activationKey, evidence))
        continue
      }
      const metrics = metricsFor(study.experiment)
      const slot = metrics.findIndex((m) => m.key === route.metric)
      const value = rule.valueProperty ? properties[rule.valueProperty] : 1
      const id = rule.idProperty ? properties[rule.idProperty] : source + ":" + uuid
      if (
        isNumeric(metrics[slot]) &&
        (typeof value !== "number" ||
          !Number.isFinite(value) ||
          Math.abs(value) > 1e12 ||
          typeof id !== "string" ||
          !id.trim() ||
          id.length > 256)
      ) {
        receipt.warnings.push("Invalid numeric observation for " + route.metric)
        continue
      }
      credits.set(writes.length, { list: receipt.credited, label: study.experiment.id + "/" + route.metric })
      writes.push(observation(env, name, study, unit, slot, evidence, value as number, id as string))
    }
    if (!keys)
      writes.push(
        ...(yield* observeStatements(
          env,
          name,
          context,
          { event, uuid, timestamp, properties },
          body.sample === true,
        )),
      )
    if (Object.keys(verified).length) {
      const served = rendered.filter((d) => Object.hasOwn(verified, d.key))
      const mixed = served.some((d) => d.version !== served[0].version)
      row.properties = {
        ...properties,
        $waystone_flags: verified,
        $waystone_version: mixed ? version : served[0].version,
        ...(mixed && { $waystone_versions: Object.fromEntries(served.map((d) => [d.key, d.version])) }),
      }
    }
    if (Object.keys(groupUnits).length) row.properties = { ...row.properties, $waystone_units: groupUnits }
    // Insert the receipt first so any fact accepted by the projection can
    // record its attribution before the transaction becomes visible.
    const accepted = [
      db
        .prepare(
          `INSERT INTO capture_receipts(env,source,uuid,subject,digest,version,occurred,event,decisions,warnings)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          name,
          source,
          uuid,
          subject,
          digest,
          version,
          timestamp,
          event,
          JSON.stringify(
            rendered.map((d) => ({
              key: d.key,
              variant: d.variant,
              version: d.version,
              verified: Object.hasOwn(verified, d.key),
            })),
          ),
          JSON.stringify(receipt.warnings),
        ),
      db
        .prepare(
          "INSERT INTO exports(env,lane,payload,linked_subject,buffer_offset) VALUES (?,'batch',?,?,?)",
        )
        .bind(name, JSON.stringify(row), linkedId ? subjectId(env, name, linkedId) : null, buffer),
    ]
    const result = yield* Effect.tryPromise({
      try: () => db.batch([...accepted, ...writes]),
      catch: (err) =>
        String(err).includes("measurement disabled")
          ? fault(403, "Measurement disabled for this identity")
          : String(err).includes("release changed")
            ? fault(409, "Release changed during capture. Retry this event.")
            : fault(503, "Capture transaction failed"),
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (yield* duplicate()) return null
          return yield* error
        }),
      ),
    )
    if (!result) return { ...receipt, duplicate: true }
    for (const [n, item] of credits)
      if (result[n + accepted.length].results.length) item.list.push(item.label)
    return yield* remember
  })

export const journey = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    if (request.method !== "POST") return yield* fault(405, "Expected POST")
    const { id } = yield* readBody(request)
    if (typeof id !== "string" || !id.trim() || id.length > 400)
      return yield* fault(400, "Enter a distinct ID")
    const rows = yield* dbCall(() =>
      env.DB.prepare(
        `SELECT occurred,event,source,version,decisions,warnings,accepted
      FROM capture_receipts WHERE env=? AND subject=? AND received>=unixepoch()-259200
      ORDER BY received DESC,occurred DESC LIMIT 100`,
      )
        .bind(name, subjectId(env, name, id))
        .all<{
          occurred: number
          event: string
          source: string
          version: number
          decisions: string
          warnings: string
          accepted: string
        }>(),
    )
    return json({
      events: rows.results.map((r) => ({
        ...r,
        decisions: JSON.parse(r.decisions),
        warnings: JSON.parse(r.warnings),
        accepted: JSON.parse(r.accepted),
      })),
    })
  })
