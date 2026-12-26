import { Resource } from "alchemy"
import * as Provider from "alchemy/Provider"
import { Config, ConfigProvider, Context, Data, Effect, FileSystem, Layer, Redacted } from "effect"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { planFlags, validateConfig } from "./Flags.ts"
import type { Config as Flags } from "./internal/types.ts"
import { metricQueries, type MetricRef, type MetricSpec, type PublishedMetric } from "./internal/metrics.ts"
import { membership } from "./internal/membership.ts"
import { revision, sqlPlan } from "./internal/studioSql.ts"

export type ReleaseSpec = {
  environment: string
  version: number
  message: string
  config: Flags
  review?: boolean
}
type Properties = {
  origin: string
  environment: string
  version: number
  message: string
  configJson: string
  review: boolean
}
type Output = { version: number; digest: string; state: "published" | "pending"; reviewId?: string }
export type FlagstoneRelease = Resource<"Flagstone.Release", Properties, Output>
export const FlagstoneRelease = Resource<FlagstoneRelease>("Flagstone.Release")
class ReleaseError extends Data.TaggedError("FlagstoneReleaseError")<{ message: string }> {}

function encode(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
const digest = (value: unknown) => bytesToHex(sha256(utf8ToBytes(encode(value))))

function checkTarget(origin: string, environment: string) {
  const url = new URL(origin)
  if (
    origin !== url.origin ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw new Error("Use an HTTPS origin or local development origin")
  if (typeof environment !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(environment))
    throw new Error("Invalid environment")
}

export function properties(origin: string, spec: ReleaseSpec): Properties {
  checkTarget(origin, spec.environment)
  if (
    !Number.isSafeInteger(spec.version) ||
    spec.version < 0 ||
    typeof spec.message !== "string" ||
    !spec.message.trim() ||
    spec.message.length > 256
  )
    throw new Error("Provide the observed release version and a release message")
  if (spec.review !== undefined && typeof spec.review !== "boolean")
    throw new Error("Review should be boolean")
  return {
    origin,
    environment: spec.environment,
    version: spec.version,
    message: spec.message.trim(),
    review: spec.review ?? false,
    configJson: encode(planFlags(spec.config)),
  }
}

// Stack programs report declaration errors through Alchemy's ConfigError channel.
export const declarationError = (message: string) =>
  new Config.ConfigError(new ConfigProvider.SourceError({ message }))

const declaration = <T>(validate: () => T) =>
  Effect.try({
    try: validate,
    catch: (error) => declarationError(error instanceof Error ? error.message : "Invalid declaration"),
  })

export const readDeclaration = Effect.fn("Waystone.readDeclaration")(function* (
  local: boolean,
  key: "FLAGSTONE_RELEASE" | "WAYSTONE_METRICS",
) {
  const origin = yield* Config.String("FLAGSTONE_ORIGIN")
  const url = URL.parse(origin)
  if (!url || (local && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    return yield* Effect.fail(
      declarationError(local ? "Local tests require loopback" : "Invalid FLAGSTONE_ORIGIN"),
    )
  const path = yield* Config.String(key)
  const fs = yield* FileSystem.FileSystem
  const contents = yield* fs
    .readFileString(path)
    .pipe(Effect.mapError(() => declarationError("Could not read the file configured by " + key)))
  const input = yield* Effect.try({
    try: (): unknown => JSON.parse(contents),
    catch: () => declarationError("Invalid JSON in the file configured by " + key),
  })
  return { origin, input }
})

export const release = Effect.fn("Flagstone.release")(function* (
  id: string,
  origin: string,
  spec: ReleaseSpec,
) {
  const props = yield* declaration(() => properties(origin, spec))
  return yield* FlagstoneRelease(id, props)
})

type Target = Pick<Properties, "origin" | "environment">
type Write = { requestKey?: string; method: "PUT" | "POST"; body: unknown }
class RequestError extends Data.TaggedError("WaystoneRequestError")<{ message: string; status?: number }> {}

export class Management extends Context.Service<
  Management,
  {
    readonly request: <T>(target: Target, path: string, write?: Write) => Effect.Effect<T, RequestError>
  }
>()("@waystone/alchemy/Management") {}

const management = (origin: string, token: Redacted.Redacted<string>) =>
  Management.of({
    request: <T>(target: Target, path: string, write?: Write) =>
      Effect.gen(function* () {
        if (target.origin !== origin)
          return yield* new RequestError({ message: "The target must match FLAGSTONE_ORIGIN" })
        yield* Effect.try({
          try: () => checkTarget(origin, target.environment),
          catch: () => new RequestError({ message: "Invalid management target" }),
        })
        const url = origin + "/v1/" + target.environment + "/" + path
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetch(url, {
              method: write?.method ?? "GET",
              redirect: "error",
              signal,
              headers: {
                Authorization: "Bearer " + Redacted.value(token),
                ...(write?.requestKey && { "Idempotency-Key": write.requestKey }),
                "Content-Type": "application/json",
              },
              body: write ? JSON.stringify(write.body) : undefined,
            })
            if (!response.ok) {
              await response.body?.cancel()
              throw new RequestError({
                status: response.status,
                message: "Flagstone " + response.status + " request failed",
              })
            }
            const result: unknown = await response.json()
            if (!result || typeof result !== "object" || Array.isArray(result))
              throw new RequestError({ message: "Invalid management response" })
            return result as T
          },
          catch: (error) =>
            error instanceof RequestError ? error : new RequestError({ message: "Flagstone request failed" }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.fail(new RequestError({ message: "Flagstone request timed out" })),
          }),
        )
      }),
  })

// Resolve the token only during provider operations. It never enters resource state.
export const managementLayer = Layer.effect(
  Management,
  Effect.gen(function* () {
    return management(yield* Config.String("FLAGSTONE_ORIGIN"), yield* Config.Redacted("FLAGSTONE_TOKEN"))
  }),
)

export const syncReleaseEffect = Effect.fn("Flagstone.syncRelease")(function* (
  p: Properties,
  previous?: Output,
  reading = false,
): Effect.fn.Return<Output | undefined, ReleaseError | RequestError, Management> {
  const { request } = yield* Management
  const config = yield* Effect.try({
    try: () => validateConfig(JSON.parse(p.configJson)),
    catch: () => new ReleaseError({ message: "Invalid stored release configuration" }),
  })
  const current = yield* request<{ config: Flags; version: number }>(p, "config")
  if (!current.config || !Number.isSafeInteger(current.version))
    return yield* new RequestError({ message: "Invalid release response" })
  const wanted = digest(config)
  if (digest(current.config) === wanted && current.version > 0)
    return { version: current.version, digest: wanted, state: "published" }
  if (p.review && previous?.reviewId && previous.digest === wanted && current.version === p.version) {
    const saved = yield* request<{ state: string; config: Flags; version: number }>(
      p,
      "reviews/" + previous.reviewId,
    )
    if (!saved.config) return yield* new RequestError({ message: "Invalid review response" })
    if (saved.state === "pending" && saved.version === p.version && digest(saved.config) === wanted)
      return previous
  }
  if (reading) return undefined
  if (current.version !== p.version)
    return yield* new ReleaseError({
      message: `Expected v${p.version}, found v${current.version}. Rebase the release before applying.`,
    })
  const payload = { version: p.version, config, message: p.message }
  if (p.review) {
    const { id } = yield* request<{ id: string }>(p, "reviews", {
      method: "PUT",
      body: payload,
      requestKey: digest(payload),
    })
    if (!id) return yield* new RequestError({ message: "Invalid review identifier" })
    return { version: p.version, digest: wanted, state: "pending", reviewId: id }
  }
  const { version } = yield* request<{ version: number }>(p, "config", { method: "PUT", body: payload })
  if (!Number.isSafeInteger(version)) return yield* new RequestError({ message: "Invalid release version" })
  return { version, digest: wanted, state: "published" }
})

// Promise adapter for callers outside Alchemy.
export const syncRelease = (p: Properties, token: string, previous?: Output, reading = false) =>
  Effect.runPromise(
    syncReleaseEffect(p, previous, reading).pipe(
      Effect.provideService(Management, management(p.origin, Redacted.make(token))),
    ),
  )

export const releaseProvider = () =>
  Provider.succeed(FlagstoneRelease, {
    read: ({ olds, output }) => syncReleaseEffect(olds, output, true).pipe(Effect.provide(managementLayer)),
    reconcile: ({ news, output }) =>
      syncReleaseEffect(news, output).pipe(
        Effect.provide(managementLayer),
        Effect.map((result) => result!),
      ),
    // Releases and measurement history are immutable. Destruction forgets management only.
    delete: () => Effect.void,
  })

/** The revision is the immutable target to publish or adopt, starting at 1. */
export type MetricDeclaration = { environment: string; revision: number; metric: MetricSpec }
type MetricProperties = { origin: string; environment: string; revision: number; metricJson: string }
type MetricOutput = MetricRef & {
  digest: string
  models: Record<string, number>
  queries: ReturnType<typeof metricQueries>
}
export type WaystoneMetric = Resource<"Waystone.Metric", MetricProperties, MetricOutput>
export const WaystoneMetric = Resource<WaystoneMetric>("Waystone.Metric")
class MetricError extends Data.TaggedError("WaystoneMetricError")<{ message: string }> {}

export function metricProperties(origin: string, spec: MetricDeclaration): MetricProperties {
  checkTarget(origin, spec.environment)
  revision(spec.revision)
  sqlPlan(membership(spec.metric), {})
  const allowed = spec.metric.kind === "sql" ? ["sql", "report", "engine"] : ["rule", "windowHours"]
  if (Object.keys(spec.metric).some((key) => !["key", "kind", "title", ...allowed].includes(key)))
    throw new Error("Unknown metric definition field")
  return { origin, environment: spec.environment, revision: spec.revision, metricJson: encode(spec.metric) }
}

export const metric = Effect.fn("Waystone.metric")(function* (
  id: string,
  origin: string,
  spec: MetricDeclaration,
) {
  const props = yield* declaration(() => metricProperties(origin, spec))
  return yield* WaystoneMetric(id, props)
})

export const syncMetricEffect = Effect.fn("Waystone.syncMetric")(function* (
  p: MetricProperties,
  reading = false,
): Effect.fn.Return<MetricOutput | undefined, MetricError | RequestError, Management> {
  const { request } = yield* Management
  const definition = yield* Effect.try({
    try: () => JSON.parse(p.metricJson) as MetricSpec,
    catch: () => new MetricError({ message: "Invalid stored metric definition" }),
  })
  if (!definition?.key) return yield* new MetricError({ message: "Invalid stored metric definition" })
  const wanted = digest(definition)
  const { admin, metrics } = yield* request<{ admin: boolean; metrics: PublishedMetric[] }>(p, "studio")
  if (!admin || !Array.isArray(metrics))
    return yield* new MetricError({ message: "Metric management requires Studio admin access" })
  const versions = metrics.filter((m) => m?.key === definition.key)
  let saved = versions.find((m) => m.revision === p.revision)
  if (!saved) {
    if (reading) return undefined
    const current = versions.reduce((max, item) => Math.max(max, item.revision), 0)
    if (current + 1 !== p.revision)
      return yield* new MetricError({
        message: `Expected metric revision ${current + 1}, received ${p.revision}`,
      })
    saved = yield* request<PublishedMetric>(p, "studio", {
      method: "POST",
      body: {
        op: "defineMetric",
        metric: definition,
        expected: current,
      },
    })
  }
  // Historical revisions remain valid even when another release has published a newer definition.
  const { revision, models, createdAt: _, ...actual } = saved
  if (revision !== p.revision || digest(actual) !== wanted)
    return yield* new MetricError({
      message: "Metric revision conflict. Publish changes under the next revision.",
    })
  return { key: saved.key, revision, models, digest: wanted, queries: metricQueries(saved) }
})

// Promise adapter for callers outside Alchemy.
export const syncMetric = (p: MetricProperties, token: string, reading = false) =>
  Effect.runPromise(
    syncMetricEffect(p, reading).pipe(
      Effect.provideService(Management, management(p.origin, Redacted.make(token))),
    ),
  )

export const metricProvider = () =>
  Provider.succeed(WaystoneMetric, {
    read: ({ olds }) => syncMetricEffect(olds, true).pipe(Effect.provide(managementLayer)),
    reconcile: ({ news }) =>
      syncMetricEffect(news).pipe(
        Effect.provide(managementLayer),
        Effect.map((result) => result!),
      ),
    // Historical queries, dashboards and experiments may still point to this exact revision.
    delete: () => Effect.void,
  })

export const ReviewGate = { reconcile: syncReleaseEffect, apply: syncRelease }
export const ReleaseResource = { define: release, provider: releaseProvider, properties }
export const MetricResource = { define: metric, provider: metricProvider, properties: metricProperties }
