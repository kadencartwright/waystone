import { accept } from "./product.js"
import { CaptureError } from "@waystone/alchemy-product/Cloudflare/ProfileStore"
import { cancel } from "./body.js"
import { localCollector } from "./localTargets.js"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { parseBridges, type Bridge } from "@waystone/protocol/bridges"
import { fault, type Env } from "./common.js"

export const bridges = (env: Env) =>
  Effect.try({
    try: () => parseBridges(env.BRIDGES ?? "{}", [env.ADMIN_TOKEN, env.UNIT_SECRET]),
    catch: () => fault(503, "Invalid bridge configuration"),
  })

// The standalone buffer is opt-in at write time. A broken registry must not
// silently apply an expiry policy to a connected production environment.
export const exportBuffer = (env: Env, name: string) =>
  bridges(env).pipe(Effect.map((targets) => (targets.has(name) ? null : 0)))

export type Message =
  | { batch: unknown[] }
  | { facts: unknown[] }
  | { id: string; allowEvents: boolean; revision: number }
  | { id: string; op: "prepare" | "purge" }

type Receipt = { status: number; body: Record<string, unknown> }

// Only the status crosses the boundary. Neither a failed request nor a
// collector error body should end up in logs or the retry queue.
class IngestionFailure extends Data.TaggedError("IngestionFailure")<{ status: number }> {}

export class Ingestion extends Context.Service<
  Ingestion,
  {
    readonly post: (
      bridge: Bridge,
      name: string,
      message: Message,
    ) => Effect.Effect<Receipt, IngestionFailure>
  }
>()("@waystone/flags/Ingestion") {}

// The local Worker binding and HTTPS transport receive identical requests,
// including the independently scoped consent and erasure credential.
export const ingestionLayer = (binding?: Pick<Fetcher, "fetch">, env?: Env) =>
  Layer.succeed(Ingestion, {
    post: Effect.fn("Ingestion.post")(
      function* (bridge, name, message) {
        if (env?.PRODUCT_DB) {
          const body = yield* Effect.tryPromise({
            try: () => accept(env, name, message),
            catch: (error) =>
              new IngestionFailure({ status: error instanceof CaptureError ? error.status : 503 }),
          })
          return { status: 200, body }
        }
        const operation =
          "batch" in message
            ? "batch"
            : "facts" in message
              ? "facts"
              : "op" in message
                ? "erasure"
                : "consent"
        const key = "id" in message ? bridge.erasureKey : bridge.key
        if (!key || (!binding && bridge.origin === localCollector))
          return yield* new IngestionFailure({ status: 503 })
        const failure = () => new IngestionFailure({ status: 0 })
        const response = yield* Effect.tryPromise({
          try: (signal) => {
            const request = new Request(bridge.origin + "/internal/" + name + "/" + operation, {
              method: "POST",
              redirect: "manual",
              signal,
              headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
              body: JSON.stringify(message),
            })
            return binding ? binding.fetch(request) : fetch(request)
          },
          catch: failure,
        })
        if (!response.ok) {
          if (response.body) yield* cancel(response.body)
          return yield* new IngestionFailure({ status: response.status })
        }
        const body = yield* Effect.tryPromise({
          try: () => response.json<Record<string, unknown>>(),
          catch: failure,
        })
        if (!body || typeof body !== "object" || Array.isArray(body)) return yield* failure()
        return { status: response.status, body }
      },
      Effect.timeoutOrElse({
        duration: env?.PRODUCT_DB ? "50 seconds" : "10 seconds",
        orElse: () => Effect.fail(new IngestionFailure({ status: 0 })),
      }),
    ),
  })
