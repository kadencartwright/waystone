import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import type { Config, Flag } from "@waystone/core/types"
import type { StudioAction } from "@waystone/core/studio"

// The query cache needs a non-secret identity, even for a second sign-in to
// the same environment. Only the scoped transport ever sees the bearer token.
export const Session = Schema.Struct({ env: Schema.String, scope: Schema.String })
export type Session = typeof Session.Type
export const Access = Schema.Struct({
  actor: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    role: Schema.Literals(["owner", "admin", "editor", "reviewer", "viewer"]),
  }),
  requireApproval: Schema.Boolean,
})
export type Access = typeof Access.Type

// A draft is allowed to be incomplete until the domain validator runs on save.
export const FlagSchema = Schema.declare<Flag>(
  (v): v is Flag =>
    typeof v === "object" &&
    v !== null &&
    "key" in v &&
    typeof v.key === "string" &&
    "variants" in v &&
    Array.isArray(v.variants) &&
    "rules" in v &&
    Array.isArray(v.rules),
)
export const ConfigSchema = Schema.declare<Config>(
  (v): v is Config =>
    typeof v === "object" &&
    v !== null &&
    "flags" in v &&
    Array.isArray(v.flags) &&
    v.flags.every(Schema.is(FlagSchema)) &&
    "segments" in v &&
    typeof v.segments === "object",
)
export const Snapshot = Schema.Struct({ version: Schema.Number, config: ConfigSchema })
export type Snapshot = typeof Snapshot.Type
export type Revision = {
  version: number
  message: string
  createdAt: string
  publisher?: string
  author?: string
  reviewId?: string
}

export class RequestError extends Schema.TaggedError<RequestError>()("RequestError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
}) {}

const Failure = Schema.Struct({ error: Schema.String })
const unreadable = () => new RequestError({ message: "Unexpected response from the server." })
type Method = "GET" | "PUT" | "POST"

export function transport(
  client: HttpClient.HttpClient,
  credential: Redacted.Redacted<string>,
  origin: string,
) {
  const request = (
    session: Session,
    path: string,
    body?: unknown,
    method: Method = body === undefined ? "GET" : "PUT",
  ) =>
    Effect.gen(function* () {
      const url = new URL("/v1/" + encodeURIComponent(session.env) + "/" + path, origin)
      const base = HttpClientRequest.make(method)(url).pipe(HttpClientRequest.bearerToken(credential))
      const input =
        body === undefined
          ? base
          : yield* HttpClientRequest.bodyJson(base, body).pipe(
              Effect.mapError(() => new RequestError({ message: "Unable to encode the request." })),
            )
      const response = yield* HttpClient.withScope(client)
        .execute(input)
        .pipe(
          Effect.mapError(
            () =>
              new RequestError({ message: "Unable to reach the server. Check your connection and retry." }),
          ),
        )
      const payload = yield* response.json.pipe(Effect.mapError(unreadable))
      if (response.status < 200 || response.status >= 300)
        return yield* new RequestError({
          status: response.status,
          message: Schema.is(Failure)(payload) ? payload.error : "Request failed (" + response.status + ")",
        })
      return payload
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store", redirect: "error" }),
    )
  const post = (session: Session, body: StudioAction) => request(session, "studio", body, "POST")
  // Validate the wire value without stripping fields that belong to an editable
  // resource. Errors must not echo response bodies, which can contain secrets.
  const read = <S extends Schema.Constraint>(schema: S) => {
    const valid = Schema.is(schema)
    return (...args: Parameters<typeof request>): Effect.Effect<S["Type"], RequestError> =>
      request(...args).pipe(Effect.filterOrFail(valid, unreadable))
  }
  const run = <S extends Schema.Constraint>(schema: S) => {
    const query = read(schema)
    return (session: Session, body: StudioAction) => query(session, "studio", body, "POST")
  }
  return { request, post, read, run }
}

export class ConsoleApi extends Context.Service<ConsoleApi, ReturnType<typeof transport>>()(
  "waystone/ConsoleApi",
) {
  static layer(credential: Redacted.Redacted<string>) {
    return Layer.effect(
      ConsoleApi,
      Effect.map(HttpClient.HttpClient, (client) => transport(client, credential, location.origin)),
    )
  }
}
