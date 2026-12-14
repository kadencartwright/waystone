import { scheduledDatasets } from "./listenerRun.js"
import { lakes } from "./lake.js"
import * as Effect from "effect/Effect"
import type { CaptureRow, Fact } from "../../../../packages/protocol/index.js"
import type { Result, StudioCatalog, StudioAction } from "../core/studio.js"
import { createAudience } from "./audiences.js"
import { authenticated, dbCall, fault, json, mac, readBody, validated, type Env } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"
import { configuredEnvironments, listSources, pullSource } from "./sources.js"
import { identifier, revision, StudioError } from "./studioSql.js"
import type { Task } from "./warehouse.js"

const call = <T>(env: Env, name: string, task: Task) =>
  Effect.tryPromise({
    try: () => send<T>(env, name, task),
    catch: (e) =>
      e instanceof StudioError ? fault(e.status, e.message) : fault(503, "Warehouse unavailable"),
  })

async function send<T>(env: Env, name: string, task: Task): Promise<T> {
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
  "preview",
  "run",
  "refresh",
  "freeze",
  "key",
  "metric",
  "tile",
  "revoke",
])
export const studio = (request: Request, env: Env, name: string, actor: Actor) =>
  Effect.gen(function* () {
    const sources = yield* Effect.try({
      try: () => listSources(env.WAYSTONE_SOURCES, name),
      catch: () => fault(503, "Check warehouse source configuration"),
    })
    if (request.method === "GET")
      return json(
        yield* call<StudioCatalog>(env, name, {
          op: "catalog",
          admin: actor.role === "owner" || actor.role === "admin",
          sources,
        }),
      )
    if (request.method !== "POST") return yield* fault(405, "Use GET or POST")
    const body = yield* readBody(request, 3 * 1024 * 1024)
    if (body.op !== "tile") yield* requireAdmin(actor)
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
    return json(yield* call(env, name, task))
  })
