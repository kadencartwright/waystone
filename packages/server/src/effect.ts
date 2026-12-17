import { Context, Data, Effect, Layer, Redacted } from "effect"
import type { Params, Row } from "@waystone/core/studio"
import { createQueryClient, type QueryInputs, type QueryResult } from "./queries.ts"
import {
  createClient,
  FlagstoneError,
  type BrowserSessionOptions,
  type ClientOptions,
  type Context as Subject,
  type Decision,
  type EvaluateOptions,
  type IdentityInput,
  type LocalOptions,
  type Measurement,
  type ServerEvent,
  type VariableValue,
} from "./sdk.ts"

export { observeLegacyFlag, renderedFlags, variablesFor } from "./sdk.ts"
export type * from "./sdk.ts"

export type Options = Omit<ClientOptions, "key"> & { key: string | Redacted.Redacted<string> }
export type LayerOptions = Options & {
  /** Opt in to an initial snapshot and a scoped refresher. Omit for remote or manual evaluation. */
  refreshIntervalMs?: number
}

export class FlagstoneConfigError extends Data.TaggedError("FlagstoneConfigError")<{
  message: string
}> {}

export class FlagstoneRequestError extends Data.TaggedError("FlagstoneRequestError")<{
  operation:
    | "refresh"
    | "evaluate"
    | "expose"
    | "track"
    | "browserSession"
    | "setConsent"
    | "context"
    | "capture"
    | "identify"
  status?: number
  message: string
}> {}

export class FlagstoneLocalError extends Data.TaggedError("FlagstoneLocalError")<{
  message: string
}> {}

const request = <A>(
  operation: FlagstoneRequestError["operation"],
  run: (signal: AbortSignal) => Promise<A>,
) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new FlagstoneRequestError({
        operation,
        ...(cause instanceof FlagstoneError ? { status: cause.status } : {}),
        // Do not log request bodies, transport details or user identifiers in tracing.
        message: cause instanceof FlagstoneError ? cause.message : "Flagstone request or response failed",
      }),
  }).pipe(Effect.withSpan("Flagstone." + operation))

const localRead = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new FlagstoneLocalError({
        message: cause instanceof Error ? cause.message : "Unable to evaluate the local snapshot",
      }),
  })

function service(client: ReturnType<typeof createClient>) {
  return {
    setConsent: (id: string, allowEvents: boolean) =>
      request("setConsent", (signal) => client.setConsent(id, allowEvents, signal)),
    context: (context: Subject, options?: { readonly fresh?: boolean }) =>
      request("context", (signal) => client.context(context, signal, options?.fresh)),
    capture: (context: Subject, event: ServerEvent) =>
      request("capture", (signal) => client.capture(context, event, signal)),
    identify: (context: Subject, input?: IdentityInput) =>
      request("identify", (signal) => client.identify(context, input, signal)),
    refresh: () => request("refresh", (signal) => client.refresh(signal)),
    evaluate: (context: Subject, options?: EvaluateOptions) =>
      request("evaluate", (signal) => client.evaluate(context, options, signal)),
    local: (context: Subject, options?: LocalOptions) => localRead(() => client.local(context, options)),
    variable: <T extends VariableValue>(context: Subject, key: string, fallback: T) =>
      localRead(() => client.variable(context, key, fallback)),
    variableValue: <T extends VariableValue>(context: Subject, key: string, fallback: T) =>
      localRead(() => client.variableValue(context, key, fallback)),
    allVariables: (context: Subject) => localRead(() => client.allVariables(context)),
    expose: (key: string, context: Subject, decision: Decision) =>
      request("expose", (signal) => client.expose(key, context, decision, signal)),
    track: (experiment: string, metric: string, unit: string, measurement?: Measurement) =>
      request("track", (signal) => client.track(experiment, metric, unit, measurement, signal)),
    browserSession: (context: Subject, options: BrowserSessionOptions) =>
      request("browserSession", (signal) => client.browserSession(context, options, signal)),
  }
}

export type FlagstoneService = ReturnType<typeof service>
export type WaystoneService = FlagstoneService

/** Construct a standalone lazy Effect client. Refreshes are explicit outside a managed layer. */
export const make = (options: Options): Effect.Effect<FlagstoneService, FlagstoneConfigError> =>
  Effect.try({
    try: () =>
      service(
        createClient({
          ...options,
          key: typeof options.key === "string" ? options.key : Redacted.value(options.key),
        }),
      ),
    catch: () =>
      new FlagstoneConfigError({ message: "Invalid Flagstone origin, environment, SDK key or timeout" }),
  })

/** One environment per layer. Interruption closes in-flight requests and the optional refresh fiber. */
export class Flagstone extends Context.Service<Flagstone, FlagstoneService>()("@flagstone/server/Flagstone") {
  static layer(options: LayerOptions) {
    return Layer.effect(
      Flagstone,
      Effect.gen(function* () {
        const flags = yield* make(options)
        const every = options.refreshIntervalMs
        if (every !== undefined) {
          if (!Number.isSafeInteger(every) || every < 1 || every >= 30_000)
            return yield* new FlagstoneConfigError({
              message: "Use an integer refresh interval of 1–29999 ms",
            })
          yield* flags.refresh()
          const refresh = flags
            .refresh()
            .pipe(
              Effect.catchTag("FlagstoneRequestError", (error) =>
                Effect.logWarning("Flagstone snapshot refresh failed", { status: error.status }),
              ),
            )
          yield* Effect.sleep(every).pipe(Effect.andThen(refresh), Effect.forever, Effect.forkScoped)
        }
        return flags
      }),
    )
  }
}

export { Flagstone as Waystone }

export class QueryConfigError extends Data.TaggedError("QueryConfigError")<{
  readonly message: string
}> {}

export class QueryRequestError extends Data.TaggedError("QueryRequestError")<{
  readonly message: string
}> {}

export type QueryOptions<P extends Params, R = Row> = Omit<
  Parameters<typeof createQueryClient<P, R>>[0],
  "key"
> & { key: Options["key"] }

export type QueryClient<P extends Params, R = Row> = (
  values: QueryInputs<P>,
  options?: { readonly refresh?: boolean },
) => Effect.Effect<QueryResult<R>, QueryRequestError>

/** A query key grants access to a single revision, independently of the flag SDK key. */
export const makeQueryClient = <const P extends Params, R = Row>(
  options: QueryOptions<P, R>,
): Effect.Effect<QueryClient<P, R>, QueryConfigError> =>
  Effect.try({
    try: () => {
      const run = createQueryClient<P, R>({
        ...options,
        key: typeof options.key === "string" ? options.key : Redacted.value(options.key),
      })
      return Effect.fn("Waystone.query")(
        (values: QueryInputs<P>, settings?: { readonly refresh?: boolean }) =>
          Effect.tryPromise({
            try: (signal) => run(values, signal, settings?.refresh),
            // A decoder or custom fetch implementation may throw private row values.
            catch: () => new QueryRequestError({ message: "Named query request or response failed" }),
          }),
      )
    },
    catch: () => new QueryConfigError({ message: "Invalid named query configuration" }),
  })
