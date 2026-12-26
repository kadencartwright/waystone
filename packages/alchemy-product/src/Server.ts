export {
  createSeriesAnalyticsAdapter,
  seriesEndpoints,
  type SeriesEndpoint,
  type SeriesCredentials,
  type SeriesRequest,
  type SeriesResponse,
} from "./sdk/series-analytics.ts"
export {
  metricQueries,
  metricBinding,
  type MetricRef,
  type PublishedMetric,
  type MetricSpec,
} from "./internal/metrics.ts"
export { createQueryClient, type QueryInputs, type QueryResult } from "./sdk/queries.ts"
import { developmentScope, type DevelopmentOverrides } from "./internal/development.ts"
export type { DevelopmentOverrides }
import { evaluate, validateConfig, validateContext } from "./internal/engine.ts"
import type { Config, Context, Decision, Json } from "./internal/types.ts"
import {
  captureResult,
  productEvent,
  type IdentityInput,
  type RenderedFlag,
  type ServerEvent,
} from "./internal/collection.ts"
export { observeLegacyFlag } from "./internal/collection.ts"
export type * from "./internal/collection.ts"
export type * from "./internal/types.ts"
export { evaluate, validateConfig, validateContext }

export type Evaluation = { version: number; decisions: Record<string, Decision>; development?: true }

/** Only call for the keys actually shown. A raw fallback may have the same key as control. */
export function renderedFlags(evaluation: Evaluation, keys: readonly string[]): RenderedFlag[] {
  if (evaluation.development) return []
  const rendered: RenderedFlag[] = []
  for (const key of new Set(keys)) {
    if (!Object.hasOwn(evaluation.decisions, key)) continue
    const decision = evaluation.decisions[key]
    if (decision.rule) rendered.push({ key, variant: decision.variant, version: evaluation.version })
  }
  return rendered
}

export type VariableValue = boolean | number | string | Record<string, Json>
export type Widen<T extends VariableValue> = T extends boolean
  ? boolean
  : T extends number
    ? number
    : T extends string
      ? string
      : Record<string, Json>

export type VariableResult<T extends VariableValue> = {
  key: string
  value: Widen<T>
  isDefaulted: boolean
  reason: "assigned" | "type-mismatch" | "not-served" | "unavailable"
  flagKey?: string
  variant?: string
  rule?: string
}

/** Read several variables from one decision set, with no further evaluation or I/O. */
export function variablesFor(evaluation: Evaluation | undefined) {
  const assigned = new Map<string, { flagKey: string; decision: Decision; value: VariableValue }>()
  for (const [flagKey, decision] of Object.entries(evaluation?.decisions ?? {})) {
    // Only variables from a matched rule are eligible. Never flatten an arbitrary JSON payload.
    const payload = decision.value
    if (
      !decision.rule ||
      !decision.variableKeys ||
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    )
      continue
    for (const key of decision.variableKeys) {
      const value = payload[key]
      if (Object.hasOwn(payload, key) && value !== null && !Array.isArray(value))
        assigned.set(key, { flagKey, decision, value })
    }
  }

  function variable<T extends VariableValue>(key: string, fallback: T): VariableResult<T>
  function variable(key: string, fallback: VariableValue): VariableResult<VariableValue> {
    const match = assigned.get(key)
    if (!match)
      return {
        key,
        value: fallback,
        isDefaulted: true,
        reason: evaluation ? "not-served" : "unavailable",
      }
    const { flagKey, decision, value } = match
    const correctType = typeof fallback === typeof value
    return {
      key,
      flagKey,
      variant: decision.variant,
      rule: decision.rule,
      value: correctType ? structuredClone(value) : fallback,
      isDefaulted: !correctType,
      reason: correctType ? "assigned" : "type-mismatch",
    }
  }
  function variableValue<T extends VariableValue>(key: string, fallback: T): Widen<T> {
    return variable(key, fallback).value
  }
  function allVariables(): Record<string, VariableValue> {
    return Object.fromEntries(Array.from(assigned, ([key, entry]) => [key, structuredClone(entry.value)]))
  }
  return { variable, variableValue, allVariables }
}

export type Options = { keys?: string[]; explain?: boolean }
export type EvaluateOptions = Options & { fresh?: boolean; allowEvents?: boolean }
export type LocalOptions = Options & { maxAgeMs?: number }
export type Measurement = { value?: number; eventId?: string }
export type BrowserSessionOptions = {
  origin: string
  keys: string[]
  ttlSeconds?: number
  allowEvents?: boolean
}
export type BrowserSession = { token: string; expiresAt: number; development?: true }
export type ClientOptions = {
  origin: string
  environment: string
  key: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  binding?: { fetch(request: Request): Promise<Response> }
  timeoutMs?: number
  /** Select variants for one subject in a dedicated read-only development client. */
  developmentOverrides?: DevelopmentOverrides
}

export class FlagstoneError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "FlagstoneError"
    this.status = status
  }
}

/** One client per environment in a trusted backend. No timers or background requests. */
export function createClient(options: ClientOptions) {
  const url = new URL(options.origin)
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Use HTTPS outside local development")
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(options.environment) || !options.key.startsWith("fs_"))
    throw new Error("Expected an environment and its server SDK key")
  const development =
    options.developmentOverrides === undefined
      ? undefined
      : developmentScope(options.environment, options.developmentOverrides)
  const base = url.origin + "/v1/" + options.environment + "/"
  const authorization = "Bearer " + options.key
  const send =
    options.fetch ??
    ((url: string, init: RequestInit) =>
      options.binding ? options.binding.fetch(new Request(url, init)) : globalThis.fetch(url, init))
  const timeout = options.timeoutMs ?? 3000
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error("timeoutMs must be an integer between 1 and 2147483647")
  let snapshot:
    | {
        config: Config
        preview?: Config
        owners: Map<string, string>
        version: number
        etag: string
        checked: number
      }
    | undefined

  function current(maxAgeMs = 30_000) {
    if (snapshot && Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && Date.now() - snapshot.checked <= maxAgeMs)
      return snapshot
  }

  function localVariables(context: Context, key?: string) {
    const release = current()
    if (!release) return variablesFor(undefined)
    const owner = key === undefined ? undefined : release.owners.get(key)
    const keys = key === undefined ? undefined : owner ? [owner] : []
    const subject = validateContext(context)
    const config = development?.subject === subject.id ? release.preview! : release.config
    const decisions = evaluate(config, subject, { keys })
    return variablesFor({ version: release.version, decisions })
  }

  async function request(path: string, body?: unknown, tag?: string, signal?: AbortSignal) {
    if (development && path !== "snapshot" && path !== "context" && path !== "sessiontoken")
      throw new FlagstoneError(403, "Development override clients are read-only")
    const deadline = AbortSignal.timeout(timeout)
    const response = await send(base + path, {
      headers: {
        Authorization: authorization,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(tag ? { "If-None-Match": tag } : {}),
      },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    if (!response.ok && !(tag && response.status === 304)) {
      const failure = (await response.json().catch(() => null)) as { error?: string } | null
      throw new FlagstoneError(response.status, failure?.error ?? "Flagstone request failed")
    }
    return response
  }

  async function record(path: string, body: unknown, signal?: AbortSignal) {
    if (development) return false
    const result = (await (await request(path, body, undefined, signal)).json()) as { recorded: boolean }
    if (typeof result.recorded !== "boolean") throw new Error("Invalid measurement response")
    return result.recorded
  }

  async function capture(context: Context, input: ServerEvent, signal?: AbortSignal) {
    const event = productEvent(input)
    const response = await request("capture", { context, ...event, sample: input.sample }, undefined, signal)
    return captureResult(await response.json(), event.uuid)
  }

  let revalidation: Promise<number> | undefined
  const client = {
    async cached(
      context: Context,
      options: LocalOptions & { staleMs?: number; waitUntil?: (work: Promise<unknown>) => void } = {},
    ): Promise<Evaluation> {
      const { maxAgeMs = 30000, staleMs = 60000, waitUntil } = options
      if (![maxAgeMs, staleMs, maxAgeMs + staleMs].every((n) => Number.isSafeInteger(n) && n >= 0))
        throw Error("Invalid cache age")
      if (!current(maxAgeMs)) {
        revalidation ??= client.refresh().finally(() => {
          revalidation = undefined
        })
        if (!current(maxAgeMs + staleMs)) await revalidation
        else {
          const work = revalidation.catch(() => undefined)
          waitUntil?.(work)
        }
      }
      return client.local(context, { ...options, maxAgeMs: maxAgeMs + staleMs })
    },
    capture,
    /** Apply your application's verified consent decision to this environment and distinct ID. */
    async setConsent(id: string, allowEvents: boolean, signal?: AbortSignal) {
      const response = await request("consent", { id, allowEvents }, undefined, signal)
      const result = (await response.json()) as { allowEvents: boolean }
      if (result.allowEvents !== allowEvents) throw new Error("Invalid consent response")
      return allowEvents
    },
    /** Link a verified account to its previous anonymous ID without trusting browser-supplied traits. */
    identify(context: Context, input: IdentityInput = {}, signal?: AbortSignal) {
      const { uuid, anonymousId, set, setOnce } = input
      const properties: Record<string, Json> = {}
      if (anonymousId !== undefined) properties.$anon_distinct_id = anonymousId
      if (set !== undefined) properties.$set = set
      if (setOnce !== undefined) properties.$set_once = setOnce
      return capture(context, { uuid, event: "$identify", properties }, signal)
    },
    /**
     * Fetch materialized targeting data once. Local evaluations remain synchronous.
     * Pass `fresh` right after a capture that changes it. The nearest copy can be a moment behind.
     */
    async context(context: Context, signal?: AbortSignal, fresh = false): Promise<Context> {
      const response = await request("context", { context, ...(fresh && { fresh }) }, undefined, signal)
      const result = (await response.json()) as { context: unknown }
      const enriched = validateContext(result.context)
      if (enriched.id !== context.id) throw new Error("Context response belongs to another subject")
      return enriched
    },
    async evaluate(
      context: Context,
      options: EvaluateOptions = {},
      signal?: AbortSignal,
    ): Promise<Evaluation> {
      if (development) {
        if (options.fresh || !current()) await client.refresh(signal)
        return client.local(context, { keys: options.keys, explain: options.explain })
      }
      const response = await request("evaluate", { ...options, context }, undefined, signal)
      const evaluation = (await response.json()) as Evaluation
      if (
        !Number.isSafeInteger(evaluation?.version) ||
        evaluation.version < 0 ||
        !evaluation.decisions ||
        typeof evaluation.decisions !== "object" ||
        Array.isArray(evaluation.decisions)
      )
        throw new Error("Invalid evaluation response")
      return evaluation
    },
    /** Issue a limited browser credential for a trusted, server-verified context. */
    async browserSession(
      context: Context,
      options: BrowserSessionOptions,
      signal?: AbortSignal,
    ): Promise<BrowserSession> {
      const developmentOverrides = development?.browserGrant(context.id, options.origin, options.allowEvents)
      const response = await request(
        "sessiontoken",
        { ...options, context, developmentOverrides },
        undefined,
        signal,
      )
      const session = (await response.json()) as BrowserSession
      if (!session?.token || typeof session.token !== "string" || !Number.isSafeInteger(session.expiresAt))
        throw new Error("Invalid browser session response")
      if (development && session.development !== true)
        throw new Error("The Worker did not confirm a development grant")
      return session
    },
    /** Revalidate the private snapshot. An older overlapping request cannot overwrite a newer release. */
    async refresh(signal?: AbortSignal) {
      const previous = snapshot
      const checked = Date.now()
      const response = await request("snapshot", undefined, previous?.etag, signal)
      if (response.status === 304 && previous) {
        previous.checked = Math.max(previous.checked, checked)
      } else {
        const { config, version } = (await response.json()) as { config: unknown; version: number }
        if (!Number.isSafeInteger(version) || version < 0) throw new Error("Invalid release version")
        if (
          !snapshot ||
          snapshot.version < version ||
          (snapshot.version === version && snapshot.checked < checked)
        ) {
          const validated = validateConfig(config)
          const owners = new Map<string, string>()
          for (const flag of validated.flags) {
            for (const v of flag.variables ?? []) owners.set(v.key, flag.key)
          }
          snapshot = {
            config: validated,
            preview: development?.preview(validated),
            owners,
            version,
            checked,
            etag: response.headers.get("etag") ?? "",
          }
        }
      }
      return snapshot!.version
    },
    /** Locate the flag providing a named variable in the current private snapshot. */
    variableOwner(key: string) {
      return current()?.owners.get(key)
    },
    /** Explicit age limit keeps emergency controls from silently using stale values. */
    local(context: Context, options: LocalOptions = {}): Evaluation {
      const release = current(options.maxAgeMs)
      if (!release) throw new Error("Missing or expired flag snapshot. Call refresh() first.")
      const subject = validateContext(context)
      const personal = development?.subject === subject.id
      const decisions = evaluate(personal ? release.preview! : release.config, subject, options)
      if (development) {
        // Even an unmodified experiment can depend on a forced prerequisite.
        for (const [key, decision] of Object.entries(decisions)) {
          delete decision.experiment
          delete decision.unit
          if (personal && development.overrides(key)) decision.reason = "override"
        }
        return { version: release.version, decisions: structuredClone(decisions), development: true }
      }
      // Return copies so an application mutating JSON payloads cannot corrupt later assignments.
      return { version: release.version, decisions: structuredClone(decisions) }
    },
    /** Resolve a variable from a fresh local snapshot. Missing or stale data uses the caller's default. */
    variable<T extends VariableValue>(context: Context, key: string, fallback: T): VariableResult<T> {
      return localVariables(context, key).variable(key, fallback)
    },
    variableValue<T extends VariableValue>(context: Context, key: string, fallback: T): Widen<T> {
      return localVariables(context, key).variableValue(key, fallback)
    },
    allVariables(context: Context) {
      return localVariables(context).allVariables()
    },
    /** Call at the point where the unit actually receives its assigned experience. */
    async expose(key: string, context: Context, decision: Decision, signal?: AbortSignal) {
      if (!decision.experiment) return false
      return record(
        "exposures",
        { key, context, experiment: decision.experiment, variant: decision.variant },
        signal,
      )
    },
    /** Use the same randomization unit as the exposure (a group id for group experiments). */
    async track(
      experiment: string,
      metric: string,
      unit: string,
      measurement: Measurement = {},
      signal?: AbortSignal,
    ) {
      const { value, eventId } = measurement
      return record("events", { experiment, metric, unit, value, eventId }, signal)
    },
  }
  return client
}

/** Pin an immutable release in a trusted process. Render receipts stay explicit. */
export function inProcess(snapshot: { version: number; config: Config }) {
  const { version } = snapshot
  if (!Number.isSafeInteger(version) || version < 1) throw Error("Invalid release version")
  const config = validateConfig(structuredClone(snapshot.config))
  return {
    evaluate(context: Context, options: Options = {}): Evaluation {
      const decisions = evaluate(config, validateContext(context), options)
      return { version, decisions: structuredClone(decisions) }
    },
  }
}
