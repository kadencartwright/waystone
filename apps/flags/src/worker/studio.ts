import { scheduledDatasets } from "./listenerRun.js"
import { lakes } from "./lake.js"
import * as Effect from "effect/Effect"
import type { CaptureRow, Fact } from "../../../../packages/protocol/index.js"
import type { QuerySpec, Result, StudioCatalog, StudioAction } from "../core/studio.js"
import { createAudience } from "./audiences.js"
import { authenticated, dbCall, fault, json, mac, readBody, validated, type Env } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { configuredEnvironments, listSources, pullSource } from "./sources.js"
import { identifier, revision, StudioError } from "./studioSql.js"
import type { RemoteSpecs } from "./dashboards.js"
import type { Task, RemoteTile } from "./warehouse.js"

const call = <T>(env: Env, name: string, task: Task) =>
  Effect.tryPromise({
    try: () => send<T>(env, name, task),
    catch: (e) =>
      e instanceof StudioError ? fault(e.status, e.message) : fault(503, "Warehouse unavailable"),
  })

export async function send<T>(env: Env, name: string, task: Task): Promise<T> {
  if (!env.STUDIO) throw new StudioError("Studio is not configured", 503)
  const res = await env.STUDIO.get(env.STUDIO.idFromName(name)).fetch("https://warehouse.internal/", {
    method: "POST",
    headers: { "x-waystone-project": name },
    body: JSON.stringify(task),
  })
  if (!res.ok) {
    const info = await res.json<{ error: string }>()
    throw new StudioError(info.error, res.status)
  }
  const data = await res.json<T>()
  if (data && typeof data === "object" && "projected" in data && typeof data.projected === "number") {
    // Read *after* the warehouse snapshot. An event can be acknowledged while
    // the query is running, leaving no pending row but a newer D1 checkpoint.
    const state = await projection(env, name)
    if (state.pending || state.projected > data.projected) Object.assign(data, { stale: true })
  }
  return data
}

async function projection(env: Env, name: string) {
  const state = await env.DB.prepare(
    `SELECT EXISTS(SELECT 1 FROM studio_queue WHERE env=?) AS pending,
            COALESCE((SELECT projected FROM studio_progress WHERE env=?),0) AS projected`,
  )
    .bind(name, name)
    .first<{ pending: number; projected: number }>()
  if (!state) throw new StudioError("Unable to verify projection", 503)
  return state
}

// Re-delivery after a lost response is safe. The per-environment warehouse
// deduplicates by source + UUID. Delete only the exact rows acknowledged.
async function project(env: Env, name: string) {
  for (let page = 0; page < 12; page++) {
    const { results } = await env.DB.prepare(
      `SELECT id,payload FROM (
      SELECT id,payload,sum(length(CAST(payload AS BLOB))) OVER (ORDER BY id) AS bytes
      FROM (SELECT id,payload FROM studio_queue WHERE env=? ORDER BY id LIMIT 200)
    ) WHERE bytes<=1048576 ORDER BY id`,
    )
      .bind(name)
      .all<{ id: number; payload: string }>()
    if (!results.length) {
      if (page === 0) await send(env, name, { op: "project", entries: [] })
      return !(await projection(env, name)).pending
    }
    const through = results[results.length - 1].id
    await send(env, name, {
      op: "project",
      through,
      entries: results.map((r) => JSON.parse(r.payload) as CaptureRow | Fact),
    })
    await env.DB.batch([
      env.DB.prepare("DELETE FROM studio_queue WHERE env=? AND id IN (SELECT value FROM json_each(?))").bind(
        name,
        JSON.stringify(results.map((r) => r.id)),
      ),
      env.DB.prepare(
        `INSERT INTO studio_progress(env,projected) VALUES(?,?)
        ON CONFLICT(env) DO UPDATE SET projected=max(projected,excluded.projected)`,
      ).bind(name, through),
    ])
  }
  return !(await projection(env, name)).pending
}

async function sync(env: Env, name: string, source: StudioCatalog["sources"][number], manual: boolean) {
  const { token } = await send<{ token: string | null }>(env, name, { op: "begin", source, manual })
  if (!token) {
    if (manual) throw new StudioError("A sync is already running", 409)
    return
  }
  let message = "Could not read source snapshot"
  try {
    const data = await pullSource(env.WAYSTONE_SOURCES, name, source.name).catch((e: Error) => {
      message = e.message
      throw e
    })
    message = "Snapshot rejected. Check the table schema and row limits."
    await send(env, name, { op: "replace", source, token, ...data })
  } catch {
    await send(env, name, { op: "failed", source, token, error: message })
    throw new StudioError(message, 502)
  }
}

export async function scheduledStudio(env: Env) {
  if (!env.STUDIO) return
  const registered = await env.DB.prepare("SELECT env FROM studio_environments").all<{ env: string }>()
  const environments = new Set(registered.results.map((r) => r.env))
  let sources = env.WAYSTONE_SOURCES
  let failed = false
  try {
    for (const name of configuredEnvironments(sources)) environments.add(name)
  } catch {
    sources = ""
    failed = true
  }
  for (const name of environments) {
    try {
      const caughtUp = await project(env, name)
      let synced = caughtUp && sources === env.WAYSTONE_SOURCES
      for (const source of listSources(sources, name)) {
        try {
          await sync(env, name, source, false)
        } catch {
          failed = true
          synced = false
        }
      }
      if (synced && !(await send<{ ok: boolean }>(env, name, { op: "tick" })).ok) failed = true
    } catch {
      failed = true
    }
  }
  for (const [name, config] of lakes(env.WAYSTONE_LAKE)) {
    for (const dataset of scheduledDatasets(config)) {
      try {
        await send(env, name, { op: "lakeTick", name: dataset })
      } catch (e) {
        if (!(e instanceof StudioError && e.status === 409)) failed = true
      }
    }
  }
  if (failed) throw new Error("One or more Studio refreshes failed")
}

function accessKey(env: Env, name: string, query: string, version: number) {
  return dbCall(async () => {
    const epoch = await env.DB.prepare("SELECT epoch FROM studio_keys WHERE env=? AND name=? AND version=?")
      .bind(name, query, version)
      .first<number>("epoch")
    return "wq_" + mac(env.ADMIN_TOKEN, ["query-v1", name, query, String(version), String(epoch ?? 0)])
  })
}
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
    const result = yield* call<Result>(env, name, {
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
    const result = yield* call(env, name, {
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
      const catalog = yield* call<StudioCatalog>(env, name, { op: "catalog", admin, sources, actor })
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
    if (task.op === "model")
      yield* dbCall(() =>
        env.DB.prepare("INSERT OR IGNORE INTO studio_environments(env) VALUES(?)").bind(name).run(),
      )
    if (task.op === "refresh") {
      const source = sources.find((s) => s.name === task.name)
      if (source || task.name === "events" || task.name === "experiment_facts") {
        yield* Effect.tryPromise({
          try: async () => {
            if ((task.name === "events" || task.name === "experiment_facts") && !(await project(env, name)))
              throw new StudioError("Projection is still catching up. Retry refresh before publishing.", 409)
            if (source) await sync(env, name, source, true)
          },
          catch: (e) =>
            e instanceof StudioError ? fault(e.status, e.message) : fault(503, "Refresh unavailable"),
        })
        return json({ ok: true })
      }
    }
    if (task.op === "freeze") {
      const result = yield* call<Result>(env, name, task)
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
      yield* call(env, name, { op: "key", name: task.name, version: task.version })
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
      yield* call(env, name, { ...task, password, actor, shareDigest: hashLink(env, name, token) })
      yield* dbCall(() => auditStatement(env.DB, name, actor, "dashboard.share", task.name).run())
      return json({ token })
    }
    if (task.op === "studioApply") {
      const { reviewerId, state } = yield* call<{ reviewerId?: string; state: string }>(env, name, {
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
        remote[key] ??= yield* call<QuerySpec>(env, t.environment, {
          op: "remoteSpec",
          name: t.name,
          version: t.version,
        })
      }
    }
    // Trust only the authenticated actor and server-resolved external definitions.
    const data = yield* call<object>(env, name, { ...task, actor, remote }).pipe(
      Effect.mapError((e) =>
        task.op === "tile" && actor.role !== "owner" && actor.role !== "admin" && e.status !== 409
          ? fault(e.status, "Report unavailable. Check your filters and access.")
          : e,
      ),
    )
    if ((task.op === "tile" || task.op === "drill") && "remoteEnvironment" in data) {
      if (actor.role !== "owner") return yield* fault(403, "Only owners may use another environment")
      const { remoteEnvironment, report } = data as RemoteTile
      return json(yield* call(env, remoteEnvironment, { op: "remoteReport", report }))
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
