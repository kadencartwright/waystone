import { Resource } from "alchemy"
import * as Provider from "alchemy/Provider"
import { Config, Data, Effect, Redacted } from "effect"
import { createHash } from "node:crypto"
import { validateConfig } from "./core/validation.ts"
import type { Config as Flags } from "./core/types.ts"
import { metricQueries, type MetricRef, type MetricSpec, type PublishedMetric } from "./core/metrics.ts"
import { membership } from "./worker/metrics.ts"
import { revision, sqlPlan } from "./worker/studioSql.ts"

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
const digest = (value: unknown) => createHash("sha256").update(encode(value)).digest("hex")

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
    configJson: encode(validateConfig(spec.config)),
  }
}
export const release = (id: string, origin: string, spec: ReleaseSpec) =>
  FlagstoneRelease(id, properties(origin, spec))

function requester(p: { origin: string; environment: string }, token: string, method: "PUT" | "POST") {
  checkTarget(p.origin, p.environment)
  const base = p.origin + "/v1/" + p.environment + "/"
  return async <T>(path: string, body?: unknown): Promise<T> => {
    const r = await fetch(base + path, {
      method: body ? method : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    })
    const value = (await r.json()) as { error?: string }
    if (!r.ok) throw new Error(`Flagstone ${r.status} ${value.error ?? "request failed"}`)
    return value as T
  }
}

export async function syncRelease(
  p: Properties,
  token: string,
  previous?: Output,
  reading = false,
): Promise<Output | undefined> {
  const request = requester(p, token, "PUT")
  const config = validateConfig(JSON.parse(p.configJson))
  const current = await request<{ config: Flags; version: number }>("config")
  const wanted = digest(config)
  if (digest(current.config) === wanted && current.version > 0)
    return { version: current.version, digest: wanted, state: "published" }
  if (p.review && previous?.reviewId && previous.digest === wanted && current.version === p.version) {
    const saved = await request<{ state: string; config: Flags; version: number }>(
      "reviews/" + previous.reviewId,
    )
    if (saved.state === "pending" && saved.version === p.version && digest(saved.config) === wanted)
      return previous
  }
  if (reading) return undefined
  if (current.version !== p.version)
    throw new Error(`Expected v${p.version}, found v${current.version}. Rebase the release before applying.`)
  const payload = { version: p.version, config, message: p.message }
  if (p.review) {
    const { id } = await request<{ id: string }>("reviews", payload)
    return { version: p.version, digest: wanted, state: "pending", reviewId: id }
  }
  const { version } = await request<{ version: number }>("config", payload)
  return { version, digest: wanted, state: "published" }
}

const apply = (props: Properties, output?: Output, reading = false) =>
  Effect.gen(function* () {
    const origin = yield* Config.String("FLAGSTONE_ORIGIN")
    const token = yield* Config.Redacted("FLAGSTONE_TOKEN")
    if (origin !== props.origin)
      return yield* new ReleaseError({ message: "The target must match FLAGSTONE_ORIGIN" })
    return yield* Effect.tryPromise({
      try: () => syncRelease(props, Redacted.value(token), output, reading),
      catch: (e) =>
        new ReleaseError({ message: e instanceof Error ? e.message : "Could not apply the release" }),
    })
  })

export const releaseProvider = () =>
  Provider.succeed(FlagstoneRelease, {
    read: ({ olds, output }) => apply(olds, output, true),
    reconcile: ({ news, output }) => apply(news, output).pipe(Effect.map((result) => result!)),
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

export const metric = (id: string, origin: string, spec: MetricDeclaration) =>
  WaystoneMetric(id, metricProperties(origin, spec))

export async function syncMetric(
  p: MetricProperties,
  token: string,
  reading = false,
): Promise<MetricOutput | undefined> {
  const request = requester(p, token, "POST")
  const definition = JSON.parse(p.metricJson) as MetricSpec
  const wanted = digest(definition)
  const { admin, metrics } = await request<{ admin: boolean; metrics: PublishedMetric[] }>("studio")
  if (!admin || !Array.isArray(metrics)) throw new Error("Metric management requires Studio admin access")
  const versions = metrics.filter((m) => m.key === definition.key)
  let saved = versions.find((m) => m.revision === p.revision)
  if (!saved) {
    if (reading) return undefined
    const current = versions.reduce((max, item) => Math.max(max, item.revision), 0)
    if (current + 1 !== p.revision)
      throw new Error(`Expected metric revision ${current + 1}, received ${p.revision}`)
    saved = await request<PublishedMetric>("studio", {
      op: "defineMetric",
      metric: definition,
      expected: current,
    })
  }
  // Historical revisions remain valid even when another release has published a newer definition.
  const { revision, models, createdAt: _, ...actual } = saved
  if (revision !== p.revision || digest(actual) !== wanted)
    throw new Error("Metric revision conflict. Publish changes under the next revision.")
  return { key: saved.key, revision, models, digest: wanted, queries: metricQueries(saved) }
}

const applyMetric = (props: MetricProperties, reading = false) =>
  Effect.gen(function* () {
    const origin = yield* Config.String("FLAGSTONE_ORIGIN")
    const token = yield* Config.Redacted("FLAGSTONE_TOKEN")
    if (origin !== props.origin)
      return yield* new MetricError({ message: "The target must match FLAGSTONE_ORIGIN" })
    return yield* Effect.tryPromise({
      try: () => syncMetric(props, Redacted.value(token), reading),
      catch: (e) =>
        new MetricError({ message: e instanceof Error ? e.message : "Could not apply the metric" }),
    })
  })

export const metricProvider = () =>
  Provider.succeed(WaystoneMetric, {
    read: ({ olds }) => applyMetric(olds, true),
    reconcile: ({ news }) => applyMetric(news).pipe(Effect.map((result) => result!)),
    // Historical queries, dashboards and experiments may still point to this exact revision.
    delete: () => Effect.void,
  })
