import { lakes } from "./lake.js"
import * as Effect from "effect/Effect"
import * as Outcome from "effect/Result"
import { basinLayer } from "./basinSql.js"
import type { CaptureRow, Fact } from "@waystone/protocol"
import type { QuerySpec, Result, StudioCatalog, StudioAction } from "@waystone/core/studio"
import { createAudience } from "./audiences.js"
import { authenticated, dbCall, fault, json, mac, readBody, validated, type Env } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { configuredEnvironments, listSources, pullSourceEffect } from "./sources.js"
import { identifier, revision } from "@waystone/core/studioSql"
import type { RemoteSpecs } from "./dashboards.js"
import type { Task, RemoteTile } from "./warehouse.js"

// Each scheduled refresh, delivery run or freeze owns a finite input set.
// AUTOINCREMENT means a capture committed later cannot enter this set. Read
// the D1 acknowledgement again after the report to catch concurrent drains.
export const projectionBoundary = Effect.fn("Studio.projectionBoundary")(function* (env: Env) {
  const id = yield* dbCall(() =>
    env.DB.prepare("SELECT coalesce(max(id),0) AS id FROM studio_queue").first<number>("id"),
  )
  if (id === null) return yield* fault(503, "Unable to verify projection")
  return id
})

export const send = <T>(env: Env, name: string, task: Task, boundary = Number.MAX_SAFE_INTEGER) =>
  Effect.gen(function* () {
    const warehouse = env.STUDIO
    if (!warehouse) return yield* fault(503, "Studio is not configured")
    const unavailable = () => fault(503, "Warehouse unavailable")
    const res = yield* Effect.tryPromise({
      try: (signal) =>
        warehouse.get(warehouse.idFromName(name)).fetch("https://warehouse.internal/", {
          method: "POST",
          headers: { "x-waystone-project": name },
          body: JSON.stringify(task),
          signal,
        }),
      catch: unavailable,
    })
    if (!res.ok) {
      const info = yield* Effect.tryPromise({ try: () => res.json<{ error: string }>(), catch: unavailable })
      return yield* fault(res.status, info.error)
    }
    const data = yield* Effect.tryPromise({ try: () => res.json<T>(), catch: unavailable })
    if (data && typeof data === "object" && "projected" in data && typeof data.projected === "number") {
      // Read *after* the warehouse snapshot. An event can be acknowledged while
      // the query is running, leaving no pending row but a newer D1 checkpoint.
      const state = yield* projection(env, name, boundary)
      if (state.pending || state.projected > data.projected) Object.assign(data, { stale: true })
    }
    return data
  })

const projection = Effect.fn("Studio.projection")(function* (env: Env, name: string, boundary: number) {
  const state = yield* dbCall(() =>
    env.DB.prepare(
      `SELECT EXISTS(SELECT 1 FROM studio_queue WHERE env=? AND id<=?) AS pending,
            COALESCE((SELECT projected FROM studio_progress WHERE env=?),0) AS projected`,
    )
      .bind(name, boundary, name)
      .first<{ pending: number; projected: number }>(),
  )
  if (!state) return yield* fault(503, "Unable to verify projection")
  return state
})

// Re-delivery after a lost response is safe. The per-environment warehouse
// deduplicates by source + UUID. Delete only the exact rows acknowledged.
const project = Effect.fn("Studio.project")(function* (
  env: Env,
  name: string,
  boundary: number,
  manual = false,
) {
  for (let page = 0; page < 12; page++) {
    const { results } = yield* dbCall(() =>
      env.DB.prepare(
        `SELECT id,payload FROM (
      SELECT id,payload,sum(length(CAST(payload AS BLOB))) OVER (ORDER BY id) AS bytes
      FROM (SELECT id,payload FROM studio_pending_rows WHERE env=? AND id<=? ORDER BY id LIMIT 200)
    ) WHERE bytes<=1048576 ORDER BY id`,
      )
        .bind(name, boundary)
        .all<{ id: number; payload: string }>(),
    )
    if (!results.length) {
      if (manual && page === 0) yield* send(env, name, { op: "project", entries: [] })
      return !(yield* projection(env, name, boundary)).pending
    }
    const through = results[results.length - 1].id
    yield* send(env, name, {
      op: "project",
      through,
      entries: yield* Effect.try({
        try: () => results.map((r) => JSON.parse(r.payload) as CaptureRow | Fact),
        catch: () => fault(503, "Refresh unavailable"),
      }),
    })
    yield* dbCall(() =>
      env.DB.batch([
        env.DB.prepare(
          "DELETE FROM studio_queue WHERE env=? AND id IN (SELECT value FROM json_each(?))",
        ).bind(name, JSON.stringify(results.map((r) => r.id))),
        env.DB.prepare(
          `INSERT INTO studio_progress(env,projected) VALUES(?,?)
        ON CONFLICT(env) DO UPDATE SET projected=max(projected,excluded.projected)`,
        ).bind(name, through),
      ]),
    )
  }
  return !(yield* projection(env, name, boundary)).pending
})

const sync = Effect.fn("Studio.sync")(function* (
  env: Env,
  name: string,
  source: StudioCatalog["sources"][number],
  manual: boolean,
) {
  const { token } = yield* send<{ token: string | null }>(env, name, { op: "begin", source, manual })
  if (!token) {
    if (manual) return yield* fault(409, "A sync is already running")
    return
  }
  yield* pullSourceEffect(env.WAYSTONE_SOURCES, name, source.name).pipe(
    Effect.provide(basinLayer(env.BASIN_SQL, env.WAREHOUSE)),
    Effect.mapError((error) => fault(502, error.message)),
    Effect.flatMap((data) =>
      send(env, name, { op: "replace", source, token, ...data }).pipe(
        Effect.mapError(() => fault(502, "Snapshot rejected. Check the table schema and row limits.")),
      ),
    ),
    Effect.tapError((error) => send(env, name, { op: "failed", source, token, error: error.message })),
  )
})

const refresh = Effect.fn("Studio.refresh")(function* (
  env: Env,
  name: string,
  configured: boolean,
  boundary: number,
) {
  const caughtUp = yield* project(env, name, boundary)
  if (!configured) return
  const sources = yield* Effect.try({
    try: () => listSources(env.WAYSTONE_SOURCES, name),
    catch: () => fault(503, "Check warehouse source configuration"),
  })
  // Attempt every source, but never tick models on a partial refresh.
  yield* Effect.validate(sources, (source) => sync(env, name, source, false), { discard: true })
  if (caughtUp && !(yield* send<{ ok: boolean }>(env, name, { op: "tick" })).ok)
    return yield* fault(503, "Studio tick failed")
})

export const scheduledStudio = Effect.fn("Studio.scheduled")(function* (env: Env, boundary: number) {
  if (!env.STUDIO) return
  const registered = yield* dbCall(() =>
    env.DB.prepare("SELECT DISTINCT env FROM studio_queue WHERE id<=?").bind(boundary).all<{ env: string }>(),
  )
  const demand = yield* dbCall(() =>
    env.DB.prepare("SELECT env,pinned,next_model<=? AS due FROM studio_demand WHERE pinned OR next_model<=?")
      .bind(Date.now(), Date.now())
      .all<{ env: string; pinned: number; due: number }>(),
  )
  const environments = new Set(registered.results.map((r) => r.env))
  for (const row of demand.results) if (row.due) environments.add(row.env)
  const configured = yield* Effect.result(Effect.try(() => configuredEnvironments(env.WAYSTONE_SOURCES)))
  if (Outcome.isSuccess(configured)) for (const name of configured.success) environments.add(name)
  let failed = Outcome.isFailure(configured)
  for (const name of environments) {
    if (yield* Effect.isFailure(refresh(env, name, Outcome.isSuccess(configured), boundary))) failed = true
  }
  const registry = yield* Effect.try({
    try: () => lakes(env.WAYSTONE_LAKE),
    catch: () => fault(503, "Check lake configuration"),
  })
  for (const [name, config] of registry) {
    for (const dataset of Object.keys(config.datasets)) {
      const result = yield* Effect.result(send(env, name, { op: "lakeTick", name: dataset }))
      if (Outcome.isFailure(result) && result.failure.status !== 409) failed = true
    }
    if (demand.results.some((r) => r.env === name && r.pinned))
      yield* send(env, name, { op: "warmLake" }).pipe(Effect.ignore)
  }
  if (failed) return yield* fault(503, "One or more Studio refreshes failed")
})

const accessKey = Effect.fn("Studio.accessKey")(function* (
  env: Env,
  name: string,
  query: string,
  version: number,
) {
  const epoch = yield* dbCall(() =>
    env.DB.prepare("SELECT epoch FROM studio_keys WHERE env=? AND name=? AND version=?")
      .bind(name, query, version)
      .first<number>("epoch"),
  )
  return "wq_" + mac(env.ADMIN_TOKEN, ["query-v1", name, query, String(version), String(epoch ?? 0)])
})

export const queryEndpoint = (request: Request, env: Env, name: string, query: string) =>
  Effect.gen(function* () {
    if (request.method !== "POST") return yield* fault(405, "Use POST")
    const body = yield* readBody(request)
    const version = yield* validated(() => {
      identifier(query)
      revision(body.version)
      return body.version
    })
    const key = yield* accessKey(env, name, query, version)
    if (!authenticated(request, key)) return yield* fault(401, "Invalid query credential")
    const values = (body.values ?? {}) as Extract<StudioAction, { op: "run" }>["values"]
    if (body.refresh !== undefined && typeof body.refresh !== "boolean")
      return yield* fault(400, "Use a boolean refresh option")
    const result = yield* send<Result>(env, name, {
      op: "run",
      name: query,
      version,
      values,
      refresh: body.refresh === true,
    })
    return json(result)
  })

const publicActions = new Set([
  "syncLake",
  "defineMetric",
  "import",
  "model",
  "save",
  "dashboard",
  "dashboardHistory",
  "studioPropose",
  "studioReviews",
  "studioProposal",
  "studioReview",
  "studioApply",
  "dashboardArchive",
  "dashboardShare",
  "dashboardUnshare",
  "dashboardDelete",
  "dashboardRestore",
  "drill",
  "preview",
  "run",
  "refresh",
  "freeze",
  "key",
  "metric",
  "tile",
  "revoke",
])
const hashLink = (env: Env, name: string, token: string) => mac(env.UNIT_SECRET, ["board-link", name, token])
const hashPassword = (env: Env, name: string, token: string, password: string) =>
  mac(env.UNIT_SECRET, ["board-password", name, token, password])
export const sharedDashboard = (request: Request, env: Env, name: string) =>
  Effect.gen(function* () {
    if (request.method !== "POST") return yield* fault(405, "Use POST")
    const token = request.headers.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    if (!token) return yield* fault(404, "Link unavailable")
    const body = yield* readBody(request, 4096)
    if (body.index !== undefined && (!Number.isSafeInteger(body.index) || Number(body.index) < 0))
      return yield* fault(400, "Choose a report tile")
    const password =
      typeof body.password === "string" && body.password
        ? hashPassword(env, name, token, body.password)
        : undefined
    const result = yield* send(env, name, {
      op: "shared",
      key: hashLink(env, name, token),
      password,
      index: body.index as number | undefined,
    }).pipe(
      Effect.mapError((e) =>
        e.status === 401 || e.status === 404 ? e : fault(e.status, "Report unavailable"),
      ),
    )
    return json(result)
  })

export const studio = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    const sources = yield* Effect.try({
      try: () => listSources(env.WAYSTONE_SOURCES, name),
      catch: () => fault(503, "Check warehouse source configuration"),
    })
    if (request.method === "GET") {
      const admin = actor.role === "owner" || actor.role === "admin"
      const catalog = yield* send<StudioCatalog>(env, name, { op: "catalog", admin, sources, actor })
      if (admin)
        catalog.members = (yield* dbCall(() =>
          env.DB.prepare("SELECT id,name FROM team_members WHERE env=? AND revoked_at IS NULL ORDER BY name")
            .bind(name)
            .all<{ id: string; name: string }>(),
        )).results
      return json(catalog)
    }
    if (request.method !== "POST") return yield* fault(405, "Use GET or POST")
    const body = yield* readBody(request, 3 * 1024 * 1024)
    if (body.op !== "tile" && body.op !== "dashboard") yield* requireAdmin(actor)
    if (typeof body.op !== "string" || !publicActions.has(body.op))
      return yield* fault(400, "Unknown Studio action")
    if (body.op !== "import" && JSON.stringify(body).length > 128 * 1024)
      return yield* fault(413, "Studio definition too large")
    const task = body as unknown as StudioAction
    if (task.op === "import" || task.op === "model") {
      if (sources.some((s) => s.name === task.name))
        return yield* fault(409, "This name belongs to a configured source")
    }
    if (task.op === "refresh") {
      const source = sources.find((s) => s.name === task.name)
      if (source || task.name === "events" || task.name === "experiment_facts") {
        if (
          (task.name === "events" || task.name === "experiment_facts") &&
          !(yield* project(env, name, yield* projectionBoundary(env), true))
        )
          return yield* fault(409, "Projection is still catching up. Retry refresh before publishing.")
        if (source) yield* sync(env, name, source, true)
        return json({ ok: true })
      }
    }
    if (task.op === "freeze") {
      const result = yield* send<Result>(env, name, task, yield* projectionBoundary(env))
      if (result.stale) return yield* fault(409, "Refresh stale inputs before freezing an audience")
      if (result.truncated || !result.columns.includes("user_id"))
        return yield* fault(400, "Return up to 1,000 rows with a user_id column")
      return yield* createAudience(
        env,
        name,
        actor,
        { kind: "static", key: task.key, members: result.rows.map((row) => row.user_id) },
        "studio:" + task.name + "@" + task.version,
        { projected: result.projected ?? 0, dataAt: result.dataAt },
      )
    }
    if (task.op === "key" || task.op === "revoke") {
      yield* send(env, name, { op: "key", name: task.name, version: task.version })
      const audit = auditStatement(env.DB, name, actor, "query." + task.op, task.name + "@" + task.version)
      if (task.op === "revoke") {
        yield* dbCall(() =>
          env.DB.batch([
            env.DB.prepare(
              `INSERT INTO studio_keys(env,name,version,epoch) VALUES (?,?,?,1)
        ON CONFLICT(env,name,version) DO UPDATE SET epoch=epoch+1`,
            ).bind(name, task.name, task.version),
            audit,
          ]),
        )
        return json({ ok: true })
      }
      yield* dbCall(() => audit.run())
      return json({ key: yield* accessKey(env, name, task.name, task.version) })
    }
    if (task.op === "dashboardShare") {
      if (
        task.password !== undefined &&
        (typeof task.password !== "string" || task.password.length < 8 || task.password.length > 256)
      )
        return yield* fault(400, "Use a password of 8–256 characters")
      const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "")
      const password = task.password ? hashPassword(env, name, token, task.password) : undefined
      yield* send(env, name, { ...task, password, actor, shareDigest: hashLink(env, name, token) })
      yield* dbCall(() => auditStatement(env.DB, name, actor, "dashboard.share", task.name).run())
      return json({ token })
    }
    if (task.op === "studioApply") {
      const { reviewerId, state } = yield* send<{ reviewerId?: string; state: string }>(env, name, {
        op: "studioProposal",
        actor,
        id: task.id,
      })
      if (state === "approved" && reviewerId !== "owner") {
        const reviewer = yield* dbCall(() =>
          env.DB.prepare(
            "SELECT id FROM team_members WHERE env=? AND id=? AND role='admin' AND revoked_at IS NULL",
          )
            .bind(name, reviewerId ?? "")
            .first(),
        )
        if (!reviewer) return yield* fault(403, "Reviewer no longer authorized")
      }
    }
    const remote: RemoteSpecs = {}
    if (task.op === "dashboard" && Array.isArray(task.dashboard?.tiles)) {
      for (const t of task.dashboard.tiles) {
        if (!t?.environment) continue
        if (actor.role !== "owner") return yield* fault(403, "Only owners may use another environment")
        if (typeof t.environment !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(t.environment))
          return yield* fault(400, "Invalid environment")
        const key = t.environment + "/" + t.name + "@" + t.version
        if (Object.keys(remote).length >= 20 && !remote[key])
          return yield* fault(400, "Use at most 20 remote reports")
        remote[key] ??= yield* send<QuerySpec>(env, t.environment, {
          op: "remoteSpec",
          name: t.name,
          version: t.version,
        })
      }
    }
    // Trust only the authenticated actor and server-resolved external definitions.
    const data = yield* send<object>(env, name, { ...task, actor, remote }).pipe(
      Effect.mapError((e) =>
        task.op === "tile" && actor.role !== "owner" && actor.role !== "admin" && e.status !== 409
          ? fault(e.status, "Report unavailable. Check your filters and access.")
          : e,
      ),
    )
    if ((task.op === "tile" || task.op === "drill") && "remoteEnvironment" in data) {
      if (actor.role !== "owner") return yield* fault(403, "Only owners may use another environment")
      const { remoteEnvironment, report } = data as RemoteTile
      return json(yield* send(env, remoteEnvironment, { op: "remoteReport", report }))
    }
    if (
      (task.op === "studioApply" || task.op === "studioPropose" || task.op === "studioReview") &&
      !("replayed" in data)
    ) {
      const event = data as { id: string; name: string; state: string; expected: number; digest: string }
      yield* dbCall(() =>
        auditStatement(
          env.DB,
          name,
          actor,
          "studio." + task.op,
          [event.id, event.name + "@" + event.expected, event.state, event.digest].join(" "),
        ).run(),
      )
    }
    if (task.op === "dashboardArchive")
      yield* dbCall(() =>
        auditStatement(
          env.DB,
          name,
          actor,
          "studio.dashboardArchive",
          task.boards.map((b) => b.name + "@" + b.expected).join(","),
        ).run(),
      )
    if (
      task.op === "dashboard" ||
      task.op === "dashboardRestore" ||
      task.op === "dashboardDelete" ||
      task.op === "dashboardUnshare" ||
      task.op === "save"
    ) {
      const resource =
        task.op === "dashboard" ? task.dashboard.name : task.op === "save" ? task.query.name : task.name
      yield* dbCall(() =>
        auditStatement(env.DB, name, actor, "studio." + task.op, resource + "@" + task.expected).run(),
      )
    }
    return json(data)
  })
