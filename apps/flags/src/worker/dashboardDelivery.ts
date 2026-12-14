import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import {
  comparisons,
  evaluateAlert,
  nextOccurrence,
  parseSubscription,
  subscribable,
  type AlertState,
  type Subscription,
  type Subscriptions,
} from "@waystone/core/dashboardDelivery"
import type { Result, StudioCatalog } from "@waystone/core/studio"
import { dbCall, fault, json, mac, readBody, validated, type Env } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { sendNotification, signature } from "./hooks.js"
import { send } from "./studio.js"

type Destination = { kind: "slack" | "email" | "webhook"; url: string; secret?: string }
type Board = StudioCatalog["dashboards"][number]
type Job = {
  id: string
  env: string
  owner: string
  spec: string
  fingerprint: string
  slot: number
  occurrence: number
  attempt: number
  state: string
  pending: string | null
  due: number | null
  checked: number | null
  sent: number | null
  status: string
}
const deliveryId = (job: Job) => job.id + "-" + job.occurrence
const now = () => Math.floor(Date.now() / 1000)

// A dashboard author can only select a preconfigured endpoint in this project.
// Fail closed on bad configuration. Never put the URL, key, or response into D1.
function destinations(env: Env, project: string) {
  const allowed = new Map<string, Destination>()
  const hosts = env.WEBHOOK_HOSTS?.split(",").map((host) => host.trim().toLowerCase())
  if (!env.WAYSTONE_DELIVERY || !hosts?.length) return allowed
  let config
  try {
    config = JSON.parse(env.WAYSTONE_DELIVERY)?.[project]
  } catch {
    return allowed
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return allowed
  for (const [alias, entry] of Object.entries(config)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(alias) || !entry || typeof entry !== "object") continue
    const { kind, url, secret } = entry as Destination
    if (typeof url !== "string" || url.length > 2048 || !URL.canParse(url)) continue
    const target = new URL(url)
    if (
      target.protocol !== "https:" ||
      target.port ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      !hosts.includes(target.hostname)
    )
      continue
    if (kind === "slack") {
      if (target.hostname !== "hooks.slack.com" || !target.pathname.startsWith("/services/")) continue
      allowed.set(alias, { kind, url })
    } else if (
      (kind === "webhook" || kind === "email") &&
      typeof secret === "string" &&
      secret.length >= 32
    ) {
      allowed.set(alias, { kind, url, secret })
    }
  }
  return allowed
}
const fingerprint = (env: Env, project: string, destination: Destination) =>
  mac(env.UNIT_SECRET, [
    "dashboard-delivery-v1",
    project,
    destination.kind,
    destination.url,
    destination.secret ?? "",
  ])

const currentBoard = Effect.fn("Delivery.currentBoard")(function* (
  env: Env,
  project: string,
  spec: Subscription,
) {
  const catalog = yield* send<StudioCatalog>(env, project, { op: "catalog", admin: true, sources: [] }).pipe(
    Effect.mapError(() => fault(503, "Storage unavailable")),
  )
  const board = catalog.dashboards.find((d) => d.name === spec.dashboard && d.version === spec.version)
  if (!board || board.archived || spec.tiles.some((i) => !board.tiles[i] || !subscribable(board.tiles[i])))
    return
  return board
})

export const dashboardDelivery = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    const db = env.DB
    const aliases = destinations(env, name)
    if (request.method === "GET") {
      const { results } = yield* dbCall(() =>
        db
          .prepare(
            "SELECT id,spec,due,sent,checked,status,state FROM dashboard_subscriptions WHERE env=? ORDER BY rowid DESC",
          )
          .bind(name)
          .all<Job>(),
      )
      return json({
        destinations: [...aliases].map(([name, { kind }]) => ({ name, kind })),
        subscriptions: results.map(({ id, spec, due, sent, checked, status, state }) => ({
          ...(JSON.parse(spec) as Subscription),
          id,
          paused: due === null,
          next: due,
          sent,
          checked,
          status,
          lastValue: (JSON.parse(state) as AlertState).history.at(-1),
        })),
      } satisfies Subscriptions)
    }
    if (request.method !== "POST") return yield* fault(405, "Use GET or POST")
    const body = yield* readBody(request)
    const action = body.action
    const audit = (id: string, spec: Subscription) =>
      auditStatement(
        db,
        name,
        actor,
        "dashboard.subscription." + action,
        `${spec.dashboard}@${spec.version} · ${spec.destination} · ${id}`,
      )
    if (action === "create") {
      const spec = yield* validated(() => parseSubscription(body, now()))
      const target = aliases.get(spec.destination)
      if (!target) return yield* fault(400, "Choose a configured destination")
      if (!(yield* currentBoard(env, name, spec)))
        return yield* fault(409, "Choose local query tiles on the current active dashboard revision")
      const id = crypto.randomUUID()
      const [result] = yield* dbCall(() =>
        db.batch([
          db
            .prepare(
              `INSERT INTO dashboard_subscriptions(id,env,dashboard,owner,spec,fingerprint,slot,due)
          SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM dashboard_subscriptions WHERE env=?)<100`,
            )
            .bind(
              id,
              name,
              spec.dashboard,
              actor.id,
              JSON.stringify(spec),
              fingerprint(env, name, target),
              spec.start,
              spec.start,
              name,
            ),
          audit(id, spec),
        ]),
      )
      if (!result.meta.changes)
        return yield* fault(409, "Remove an existing subscription first (100 per environment)")
      return json({ id })
    }
    const id = body.id
    if (
      typeof id !== "string" ||
      typeof action !== "string" ||
      !["pause", "resume", "remove"].includes(action)
    )
      return yield* fault(400, "Choose a subscription and action")
    const row = yield* dbCall(() =>
      db.prepare("SELECT * FROM dashboard_subscriptions WHERE env=? AND id=?").bind(name, id).first<Job>(),
    )
    if (!row) return yield* fault(404, "Subscription not found")
    const spec = JSON.parse(row.spec) as Subscription
    if (action === "resume") {
      if (row.due !== null) return yield* fault(409, "Already scheduled")
      const target = aliases.get(spec.destination)
      if (
        !target ||
        fingerprint(env, name, target) !== row.fingerprint ||
        !(yield* currentBoard(env, name, spec))
      )
        return yield* fault(409, "Destination or dashboard changed. Create a new subscription.")
    }
    const slot = Math.max(now(), spec.start)
    const change =
      action === "remove"
        ? db.prepare("DELETE FROM dashboard_subscriptions WHERE env=? AND id=?").bind(name, id)
        : action === "pause"
          ? db
              .prepare(
                "UPDATE dashboard_subscriptions SET due=NULL,lease=NULL,pending=NULL,status='Paused' WHERE env=? AND id=?",
              )
              .bind(name, id)
          : db
              .prepare(
                "UPDATE dashboard_subscriptions SET owner=?,due=?,slot=?,occurrence=occurrence+1,attempt=0,status='Scheduled' WHERE env=? AND id=? AND due IS NULL",
              )
              .bind(actor.id, slot, slot, name, id)
    const [result] = yield* dbCall(() => db.batch([change, audit(id, spec)]))
    if (!result.meta.changes) return yield* fault(409, "Subscription changed. Reload and retry.")
    return json({ id })
  })

// Only include bounded numeric summaries. Drop all result strings, SQL,
// parameter values and row labels. Empty results are distinct from zero.
function summary(result: Result) {
  const last = result.rows.at(-1)
  if (!last) return "No rows"
  const values = result.columns.filter((key) => typeof last[key] === "number").slice(0, 3)
  return values.length
    ? values.map((key) => `${singleLine(key)} = ${last[key]}`).join(", ")
    : `${result.rows.length} rows`
}
const singleLine = (title: string) => title.replace(/[\x00-\x1f]/g, " ").slice(0, 80)

class IncompatibleFilters extends Data.TaggedError("IncompatibleFilters")<{}> {}

type Snapshot = { status: string; state: AlertState; payload?: string; checked: number }
const sample = Effect.fn("Delivery.sample")(function* (
  env: Env,
  job: Job,
  spec: Subscription,
  board: Board,
  target: Destination,
  boundary: number,
) {
  const lines = [singleLine(board.title) + " · " + job.env + " · v" + spec.version]
  let state = yield* Effect.try(() => JSON.parse(job.state) as AlertState)
  let value, baseline
  const checked = now()
  for (const index of spec.tiles) {
    const tile = board.tiles[index]
    const title = singleLine(tile.title || tile.name)
    const result = yield* send<Result>(
      env,
      job.env,
      {
        op: "tile",
        dashboard: spec.dashboard,
        version: spec.version,
        index,
        refresh: true,
      },
      boundary,
    )
    if (result.stale || result.truncated) return yield* fault(503, "Incomplete report")
    if (result.ignored?.length) return yield* new IncompatibleFilters()
    const alert = spec.alert
    if (alert) {
      const evaluation = yield* Effect.try(() => evaluateAlert(alert, result, state))
      state = evaluation.state
      if (!evaluation.notify)
        return {
          state,
          checked,
          status: evaluation.warmingUp ? "Building baseline" : state.firing ? "Still triggered" : "In range",
        }
      value = evaluation.value
      baseline = evaluation.baseline
      lines.push(
        `${title} · ${alert.reduction}(${alert.column}) = ${value}`,
        comparisons[alert.comparison] +
          " " +
          alert.threshold +
          (baseline === undefined ? "" : " · baseline " + baseline),
      )
    } else lines.push(title + " · " + summary(result))
  }
  const id = deliveryId(job)
  const text = lines.join("\n")
  const payload =
    target.kind === "slack"
      ? {
          text: text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").slice(0, 39000),
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        }
      : {
          id,
          type: spec.alert ? "insight.alert" : "dashboard.summary",
          environment: job.env,
          dashboard: spec.dashboard,
          version: spec.version,
          tiles: spec.tiles,
          scheduledAt: job.slot,
          checkedAt: checked,
          destination: spec.destination,
          text,
          alert: spec.alert,
          value,
          baseline,
        }
  return { state, checked, status: "Delivered", payload: JSON.stringify(payload) }
})

const post = Effect.fn("Delivery.post")(function* (target: Destination, job: Job, body: string) {
  const timestamp = String(now())
  const headers: Record<string, string> = {
    "Waystone-Id": deliveryId(job),
    "Waystone-Timestamp": timestamp,
  }
  if (target.secret)
    headers["Waystone-Signature"] = "v1=" + (yield* signature(target.secret, timestamp + "." + body))
  const status = yield* sendNotification(target.url, body, headers)
  if (status < 200 || status >= 300) return yield* fault(503, "Delivery failed")
})

const runJob = Effect.fn("Delivery.run")(function* (env: Env, job: Job, boundary: number) {
  const db = env.DB
  const lease = crypto.randomUUID()
  const claimed = yield* dbCall(() =>
    db
      .prepare(
        `UPDATE dashboard_subscriptions SET lease=?,due=unixepoch()+180,attempt=attempt+1
    WHERE id=? AND due<=unixepoch() AND attempt=? AND occurrence=?`,
      )
      .bind(lease, job.id, job.attempt, job.occurrence)
      .run(),
  )
  if (!claimed.meta.changes) return
  const stop = (status: string) =>
    dbCall(() =>
      db
        .prepare(
          "UPDATE dashboard_subscriptions SET lease=NULL,due=NULL,pending=NULL,status=? WHERE id=? AND lease=?",
        )
        .bind(status, job.id, lease)
        .run(),
    ).pipe(Effect.asVoid)
  const authorized =
    job.owner === "owner"
      ? Effect.succeed(true)
      : dbCall(() =>
          db
            .prepare(
              "SELECT 1 FROM team_members WHERE env=? AND id=? AND role='admin' AND revoked_at IS NULL",
            )
            .bind(job.env, job.owner)
            .first(),
        ).pipe(Effect.map(Boolean))
  let reason = "Incomplete or unavailable data"
  yield* Effect.gen(function* () {
    const spec = yield* Effect.try(() => JSON.parse(job.spec) as Subscription)
    const target = destinations(env, job.env).get(spec.destination)
    if (!target || fingerprint(env, job.env, target) !== job.fingerprint)
      return yield* stop("Destination changed")
    if (!(yield* authorized)) return yield* stop("Creator access revoked")
    const board = yield* currentBoard(env, job.env, spec)
    if (!board) return yield* stop("Dashboard changed")
    const pending = job.pending
    const snapshot: Snapshot = pending
      ? yield* Effect.try(() => JSON.parse(pending) as Snapshot)
      : yield* sample(env, job, spec, board, target, boundary)
    if (snapshot.payload) {
      // Persist the exact outbound body before crossing the network. On a
      // lost response, retries use the same id and payload. Consumers dedupe by id.
      if (!job.pending && !(yield* currentBoard(env, job.env, spec))) return yield* stop("Dashboard changed")
      if (!(yield* authorized)) return yield* stop("Creator access revoked")
      const live = yield* dbCall(() =>
        db
          .prepare(
            `UPDATE dashboard_subscriptions SET pending=?,checked=?,due=unixepoch()+180
        WHERE id=? AND lease=?`,
          )
          .bind(JSON.stringify(snapshot), snapshot.checked, job.id, lease)
          .run(),
      )
      if (!live.meta.changes) return
      reason = "Delivery failed"
      yield* post(target, job, snapshot.payload)
    }
    const next = yield* Effect.try(() => nextOccurrence(spec, now()))
    yield* dbCall(() =>
      db
        .prepare(
          `UPDATE dashboard_subscriptions SET slot=?,due=?,occurrence=occurrence+1,attempt=0,state=?,pending=NULL,lease=NULL,
      checked=?,sent=coalesce(?,sent),status=? WHERE id=? AND lease=?`,
        )
        .bind(
          next,
          next,
          JSON.stringify(snapshot.state),
          snapshot.checked,
          snapshot.payload ? now() : null,
          snapshot.status,
          job.id,
          lease,
        )
        .run(),
    )
  }).pipe(
    Effect.catch((error) => {
      if (error._tag === "IncompatibleFilters") return stop("Unsupported dashboard filters")
      if (job.attempt >= 5) return stop(reason + " · retries exhausted")
      return dbCall(() =>
        db
          .prepare(
            "UPDATE dashboard_subscriptions SET lease=NULL,due=unixepoch()+?,status=? WHERE id=? AND lease=?",
          )
          .bind(60 * 2 ** job.attempt, reason + " · retrying", job.id, lease)
          .run(),
      ).pipe(Effect.asVoid)
    }),
  )
})

export const scheduledDashboardDelivery = Effect.fn("Delivery.scheduled")(function* (
  env: Env,
  boundary: number,
) {
  if (!env.STUDIO) return
  const jobs = yield* dbCall(() =>
    env.DB.prepare(
      "SELECT * FROM dashboard_subscriptions WHERE due<=unixepoch() ORDER BY due LIMIT 4",
    ).all<Job>(),
  )
  for (const job of jobs.results) yield* runJob(env, job, boundary)
})
