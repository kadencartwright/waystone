import { dashboardDelivery, scheduledDashboardDelivery } from "./dashboardDelivery.js"
import { requestFailure, scheduledJob } from "./diagnostics.js"
import { projectionBoundary, sharedDashboard, studio, scheduledStudio, queryEndpoint } from "./studio.js"
export { ProductAlarm } from "./productAlarm.js"
export { Warehouse } from "./warehouse.js"
export { Profile } from "@waystone/protocol/profile"
import * as Effect from "effect/Effect"
import { evaluate, validateContext } from "@waystone/core/engine"
import {
  authenticated,
  dbCall,
  fault,
  json,
  nearest,
  readBody,
  sdkKey,
  validated,
  type Env,
} from "./common.js"
import { historical, history, latest, refresh, remembered, snapshot } from "./releases.js"
import { audiences, enrich, purgeAudiences, withRelease } from "./audiences.js"
import { ingestionLayer } from "./ingestion.js"
import { consent, privacy } from "./privacy.js"
import { capture, journey } from "./capture.js"
import { exportsRoute, scheduledExports } from "./export.js"
import { convert, expose, results } from "./experiments.js"

import { authenticateActor, govern } from "./governance.js"
import { analytics, record, activity } from "./analytics.js"
import { drainHooks, hooks } from "./hooks.js"
import { browser, cors, mintSession } from "./browser.js"

const sdkRoutes = new Set([
  "snapshot",
  "evaluate",
  "exposures",
  "events",
  "sessiontoken",
  "capture",
  "context",
  "consent",
])

const route = (request: Request, env: Env, later?: (work: Promise<unknown>) => void) =>
  Effect.gen(function* () {
    const { pathname } = new URL(request.url)
    if (pathname === "/health" && request.method === "GET") return json({ ok: true })
    const path = /^\/v1\/([a-z][a-z0-9-]{0,47})\/([a-z]+)(?:\/([A-Za-z0-9][A-Za-z0-9._-]{0,95}))?$/.exec(
      pathname,
    )
    if (!path) return yield* fault(404, "Not found")
    const [, name, action, param] = path
    if (
      !env.ADMIN_TOKEN ||
      !env.UNIT_SECRET ||
      env.ADMIN_TOKEN.length < 32 ||
      env.UNIT_SECRET.length < 32 ||
      env.ADMIN_TOKEN === env.UNIT_SECRET
    )
      return yield* fault(503, "Worker secrets must be configured")
    if (action === "shared" && !param) return yield* sharedDashboard(request, env, name)
    if (action === "queries" && param) return yield* queryEndpoint(request, env, name, param)
    if (action === "browser") return yield* browser(request, env, name, param)
    if (sdkRoutes.has(action)) {
      if (!authenticated(request, sdkKey(env, name)))
        return yield* fault(401, "Invalid credentials for this environment")
    } else {
      const actor = yield* authenticateActor(request, env, name)
      if (action === "subscriptions" && !param) return yield* dashboardDelivery(request, env, name, actor)
      if (action === "studio" && !param) return yield* studio(request, env, name, actor)
      const managed = yield* govern(request, env, name, action, param, actor)
      if (managed) return managed
      if (action === "privacy" && !param) return yield* privacy(request, env, name, actor)
      if (action === "journey" && !param) return yield* journey(request, env, name, actor)
      if (action === "exports" && !param) return yield* exportsRoute(request, env, name, actor)
      if (action === "audiences" && !param) return yield* audiences(request, env, name, actor)
      if (action === "hooks") return yield* hooks(request, env, name, actor, param)
      if (action === "activity" && !param && request.method === "GET") return yield* activity(env, name)
      if (action === "analytics" && !param && ["GET", "POST"].includes(request.method))
        return yield* analytics(request, env, name, actor.role === "admin" || actor.role === "owner")
    }
    const db = env.DB
    if (param) {
      if (action === "history" && request.method === "GET" && /^[1-9]\d{0,14}$/.test(param))
        return json(yield* historical(db, name, Number(param)))
      if (action === "experiments" && request.method === "GET") return json(yield* results(db, name, param))
      return yield* fault(404, "Not found")
    }
    switch (request.method + " " + action) {
      case "GET config":
        return json(yield* latest(db, name))
      case "POST consent":
        return yield* consent(env, name, yield* readBody(request))
      case "POST capture":
      case "POST context": {
        const body = yield* readBody(request)
        const context = yield* validated(() => validateContext(body.context))
        if (action === "capture") return json(yield* capture(env, name, context, body))
        if (body.fresh !== undefined && typeof body.fresh !== "boolean")
          return yield* fault(400, "fresh must be boolean")
        const reads = body.fresh ? env : nearest(env)
        const { config, enrich } = yield* withRelease(env, name, context, latest(reads.DB, name), reads)
        // The caller evaluates this itself, perhaps against a newer release
        // that does target an audience.
        return json({ context: yield* enrich(config, { audiences: true }) })
      }
      case "POST sessiontoken":
        return yield* mintSession(env, name, yield* readBody(request))
      case "GET history":
        return json({ history: yield* history(db, name) })
      case "GET key":
        return json({ key: sdkKey(env, name) })
      case "GET snapshot": {
        const { tag, version, config } = yield* snapshot(db, name, request.headers.get("If-None-Match"))
        if (!config)
          return new Response(null, {
            status: 304,
            headers: { ETag: tag, "Cache-Control": "private, no-store" },
          })
        return json({ version, config }, 200, { ETag: tag })
      }
      case "POST evaluate": {
        const body = yield* readBody(request)
        const input = yield* validated(() => validateContext(body.context))
        const keys = body.keys
        if (
          keys !== undefined &&
          (!Array.isArray(keys) || keys.length > 1000 || !keys.every((k) => typeof k === "string"))
        )
          return yield* fault(400, "keys must be an array of up to 1000 flag keys")
        if (body.explain !== undefined && typeof body.explain !== "boolean")
          return yield* fault(400, "explain must be boolean")
        if (body.fresh !== undefined && typeof body.fresh !== "boolean")
          return yield* fault(400, "fresh must be boolean")
        const reads = body.fresh ? env : nearest(env)
        const held = body.fresh ? undefined : remembered(reads.DB, name, later)
        const { config, version, context } = held
          ? { ...held, context: yield* enrich(env, name, input, held.config, reads) }
          : yield* Effect.gen(function* () {
              const release = body.fresh ? latest(env.DB, name) : refresh(reads.DB, name)
              const found = yield* withRelease(env, name, input, release, reads)
              return { ...found, context: yield* found.enrich(found.config) }
            })
        const decisions = evaluate(config, context, { keys, explain: body.explain })
        if (body.allowEvents !== undefined && typeof body.allowEvents !== "boolean")
          return yield* fault(400, "allowEvents must be boolean")
        if (body.allowEvents !== false)
          yield* record(env, name, { config, version }, context, decisions, "server")
        return json({ version, decisions })
      }
      case "POST exposures":
        return json(yield* expose(env, name, yield* readBody(request)))
      case "POST events":
        return json(yield* convert(env, name, yield* readBody(request)))
      default:
        return yield* fault(404, "Not found")
    }
  })

// Allow independent jobs to finish even when a sibling fails. Delivery
// follows Studio exactly once, including when a source refresh fails.
const scheduled = (env: Env) =>
  Effect.validate(
    [
      scheduledJob("hooks", drainHooks(env)),
      scheduledJob("audiences", dbCall(() => purgeAudiences(env)).pipe(Effect.asVoid)),
      scheduledJob("exports", scheduledExports(env)),
      Effect.gen(function* () {
        if (!env.STUDIO) return
        const through = yield* scheduledJob("studio", projectionBoundary(env))
        yield* scheduledJob("studio", scheduledStudio(env, through)).pipe(
          Effect.onExit(() => scheduledJob("delivery", scheduledDashboardDelivery(env, through))),
        )
      }),
      scheduledJob(
        "evaluations",
        dbCall(() =>
          env.DB.prepare(
            "DELETE FROM evaluations WHERE id IN (SELECT id FROM evaluations WHERE expires<=unixepoch() LIMIT 5000)",
          ).run(),
        ).pipe(Effect.asVoid),
      ),
    ],
    (job) => job,
    { concurrency: "unbounded", discard: true },
  )

export default {
  scheduled(_controller: ScheduledController, env: Env) {
    return Effect.runPromise(scheduled(env).pipe(Effect.provide(ingestionLayer(undefined, env))))
  },
  fetch(request: Request, env: Env, context?: ExecutionContext) {
    return Effect.runPromise(
      route(request, env, context && ((work) => context.waitUntil(work))).pipe(
        Effect.provide(ingestionLayer(undefined, env)),
        Effect.catchCause((cause) => requestFailure(request, cause)),
        Effect.map((response) =>
          /^\/v1\/[^/]+\/browser(?:\/|$)/.test(new URL(request.url).pathname)
            ? cors(request, response)
            : response,
        ),
      ),
      { signal: request.signal },
    )
  },
} satisfies ExportedHandler<Env>
