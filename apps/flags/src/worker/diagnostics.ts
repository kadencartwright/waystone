import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import { Fault, fault, json } from "./common.js"

// Only names defined here cross the logging boundary. URLs, project names,
// thrown messages, stack traces, upstream bodies and SQL can contain secrets.
const routes = new Set([
  "evaluate",
  "snapshot",
  "capture",
  "consent",
  "context",
  "browser",
  "sessiontoken",
  "events",
  "exposures",
  "experiments",
  "audiences",
  "privacy",
  "journey",
  "exports",
  "hooks",
  "activity",
  "analytics",
  "studio",
  "subscriptions",
  "queries",
  "shared",
  "members",
  "session",
  "policy",
  "audit",
  "config",
  "reviews",
  "recommend",
  "history",
  "key",
])
const faults = new Map([
  ["Storage unavailable", "storage"],
  ["Warehouse unavailable", "warehouse"],
  ["Invalid bridge configuration", "bridge_config"],
  ["Check warehouse source configuration", "source_config"],
  ["Check lake configuration", "lake_config"],
  ["One or more Studio refreshes failed", "studio_refresh"],
  ["Capture transaction failed", "capture_transaction"],
  ["Worker secrets must be configured", "worker_config"],
])

function classify(error: unknown) {
  if (error instanceof Fault) return faults.get(error.message) ?? "unavailable"
  if (error instanceof TypeError) return "type_error"
  if (error instanceof RangeError) return "range_error"
  if (error instanceof SyntaxError) return "syntax_error"
  return "unexpected"
}

export const requestFailure = (request: Request, cause: Cause.Cause<Fault>) =>
  Effect.sync(() => {
    const reason = cause.reasons.find(Cause.isDieReason) ?? cause.reasons[0]
    const failure = reason && Cause.isFailReason(reason) ? reason.error : undefined
    const status = failure?.status ?? 500
    const body = { error: failure?.message ?? "Internal error" }
    if (status < 500) return json(body, status)
    const action = new URL(request.url).pathname.split("/")[3]
    const incident = crypto.randomUUID()
    console.error({
      event: "waystone_request_failed",
      incident,
      operation: routes.has(action) ? action : "other",
      status,
      reason: classify(reason && Cause.isDieReason(reason) ? reason.defect : failure),
    })
    return json(body, status, { "X-Waystone-Incident": incident })
  })

type Job = "hooks" | "audiences" | "exports" | "studio" | "delivery" | "evaluations"

export const scheduledJob = <A, E, R>(job: Job, task: Effect.Effect<A, E, R>) =>
  task.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const reasons = cause.reasons.map((reason) =>
          Cause.isInterruptReason(reason)
            ? "interrupted"
            : classify(Cause.isDieReason(reason) ? reason.defect : reason.error),
        )
        console.error({ event: "waystone_schedule_failed", job, reasons })
        // Cloudflare records uncaught rejections as well. Preserve the failure
        // signal without letting an untrusted defect escape into platform logs.
        return yield* fault(503, "Scheduled job failed")
      }),
    ),
  )
