import type { Json } from "@waystone/core/types"
import {
  captureResult,
  productEvent,
  type CaptureResult,
  type EventInput,
  type RenderedFlag,
} from "@waystone/core/collection"
export { observeLegacyFlag } from "@waystone/core/collection"
export type { CaptureResult, EventInput, LegacyFlagMap, RenderedFlag } from "@waystone/core/collection"

/** Bind the first-party collector for this project. Its capture transport is never called here. */
export type WaymarkIdentity = {
  has_opted_out_capturing(): boolean
  opt_in_capturing(): void
  opt_out_capturing(): void
  get_session_id(): string | null
  adopt(verifiedAccountId: string): boolean
  reset(): void
  onIdentityChange(listener: () => void): () => void
}

export type BrowserAssignment = {
  overridden?: true
  variant: string
  value: Json
  experiment?: string
  variableKeys?: string[]
}
export type BrowserEvaluation = {
  development?: true
  version: number
  decisions: Record<string, BrowserAssignment>
  expiresAt: number
}
export type BrowserOptions = {
  origin: string
  environment: string
  /** Called for initialization and again before expiration. Authenticate this call with your application's session. */
  session: () => Promise<{ token: string; expiresAt: number; development?: true }>
  waymark?: WaymarkIdentity
  /** Initial consent when operating without the first-party collector. */
  optOut?: boolean
  fetch?: typeof globalThis.fetch
  pollMs?: number
  onError?: (error: unknown) => void
}
type Variable = boolean | string | number | Record<string, Json>
type Wide<T> = T extends boolean
  ? boolean
  : T extends number
    ? number
    : T extends string
      ? string
      : Record<string, Json>
export class BrowserError extends Error {
  readonly status: number
  constructor(status: number) {
    super("Browser evaluation failed (" + status + ")")
    this.status = status
  }
}

export function createBrowserClient(options: BrowserOptions) {
  const url = new URL(options.origin)
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Use HTTPS or a local development origin")
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(options.environment)) throw new Error("Invalid environment")
  if (options.pollMs !== undefined && (!Number.isSafeInteger(options.pollMs) || options.pollMs < 1000))
    throw new Error("Poll at intervals of at least 1000 ms")
  const endpoint = url.origin + "/v1/" + options.environment + "/browser"
  let token: Awaited<ReturnType<BrowserOptions["session"]>> | undefined
  let data: BrowserEvaluation | undefined
  let preview = false
  let pending: Promise<number> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let generation = 0
  const { waymark } = options
  let optedOut = options.optOut ?? false
  const disabled = () => optedOut || (waymark?.has_opted_out_capturing() ?? false)
  const unsubscribeIdentity = waymark?.onIdentityChange(invalidate)
  // Do not retain a bearer credential on the objects returned to the application.
  let scope = Symbol()
  const scopes = new WeakMap<BrowserAssignment | RenderedFlag, symbol>()
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const listeners = new Set<(evaluation: BrowserEvaluation) => void>()
  const current = () => (data && data.expiresAt > Date.now() ? data : undefined)
  function snapshot() {
    const copy = structuredClone(current())
    if (copy) for (const item of Object.values(copy.decisions)) scopes.set(item, scope)
    return copy
  }
  async function request<T>(session: NonNullable<typeof token>, path: string, body: unknown) {
    const response = await send(endpoint + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      if (response.status === 401 && session === token) {
        token = undefined
        data = undefined
      }
      throw new BrowserError(response.status)
    }
    return (await response.json()) as T
  }
  async function load(epoch: number) {
    const session = token && token.expiresAt > Date.now() + 5000 ? token : await options.session()
    if (!session.token.startsWith("fb1.") || session.expiresAt <= Date.now()) throw new BrowserError(401)
    if (epoch !== generation) throw new BrowserError(409)
    // A renewal must never silently turn preview traffic into measured traffic.
    if (session !== token && (preview || session.development)) {
      data = undefined
      token = undefined
      if (!session.development) throw new BrowserError(409)
      preview = true
    }
    const next = await request<BrowserEvaluation>(session, "", {
      allowEvents: !preview && !disabled(),
    })
    if (epoch !== generation) throw new BrowserError(409)
    if (preview && next.development !== true) {
      data = undefined
      token = undefined
      throw new BrowserError(409)
    }
    if (next.development) preview = true
    const changed =
      !data ||
      data.development !== next.development ||
      next.version !== data.version ||
      JSON.stringify(data.decisions) !== JSON.stringify(next.decisions)
    if (token?.token !== session.token) scope = Symbol()
    token = session
    data = next
    if (changed)
      for (const notify of listeners) {
        const copy = snapshot()
        if (copy) notify(copy)
      }
    return next.version
  }
  function refresh() {
    if (!pending) {
      const epoch = generation
      pending = load(epoch).finally(() => {
        if (epoch === generation) pending = undefined
      })
    }
    return pending
  }
  function invalidate() {
    generation++
    preview = false
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    data = undefined
    pending = undefined
    token = undefined
  }
  function decision(key: string) {
    const values = current()?.decisions
    if (!values || !Object.hasOwn(values, key)) return undefined
    const copy = structuredClone(values[key])
    scopes.set(copy, scope)
    return copy
  }
  function rendered(keys: readonly string[]): RenderedFlag[] {
    const evaluation = current()
    if (!evaluation || evaluation.development) return []
    const flags: RenderedFlag[] = []
    // Scoped browser responses only include assigned rules, never fallbacks.
    for (const key of new Set(keys)) {
      if (!Object.hasOwn(evaluation.decisions, key)) continue
      const flag = { key, variant: evaluation.decisions[key].variant, version: evaluation.version }
      scopes.set(flag, scope)
      flags.push(flag)
    }
    return flags
  }
  function flag<T extends Json>(key: string, fallback: T) {
    const value = decision(key)?.value
    const assigned =
      value !== undefined &&
      value !== null &&
      typeof value === typeof fallback &&
      Array.isArray(value) === Array.isArray(fallback)
    return {
      value: (assigned ? value : fallback) as T extends Variable ? Wide<T> : Json,
      isDefaulted: !assigned,
      rendered: assigned ? rendered([key]) : [],
    }
  }
  async function capture(input: EventInput): Promise<CaptureResult | false> {
    const evaluation = current()
    if (disabled() || !token || !evaluation || evaluation.development) return false
    for (const item of input.rendered ?? []) {
      if (
        scopes.get(item) !== scope ||
        item.version !== evaluation.version ||
        !Object.hasOwn(evaluation.decisions, item.key) ||
        evaluation.decisions[item.key].variant !== item.variant
      )
        return false
    }
    const event = productEvent(input)
    // Preserve attribution without sending search parameters, fragments or referrer tokens.
    if (typeof location !== "undefined" && location.pathname && event.properties?.$pathname === undefined)
      event.properties = { ...event.properties, $pathname: location.pathname }
    const session = waymark?.get_session_id()
    if (session) event.properties = { ...event.properties, $session_id: session }
    return captureResult(await request(token, "/capture", event), event.uuid)
  }
  function variable(key: string) {
    for (const [flag, d] of Object.entries(current()?.decisions ?? {})) {
      if (d.variableKeys?.includes(key))
        return {
          flag,
          ...(d.overridden && { overridden: true }),
          variant: d.variant,
          value: structuredClone((d.value as Record<string, Variable>)[key]),
        }
    }
  }
  async function measure(
    path: string,
    key: string,
    assignment: BrowserAssignment,
    fields: Record<string, unknown> = {},
  ) {
    const evaluation = current()
    if (
      disabled() ||
      !evaluation ||
      evaluation.development ||
      !token ||
      (scopes.has(assignment) && scopes.get(assignment) !== scope) ||
      !assignment.experiment ||
      decision(key)?.experiment !== assignment.experiment ||
      decision(key)?.variant !== assignment.variant
    )
      return false
    return (
      await request<{ recorded: boolean }>(token, path, {
        ...fields,
        key,
        experiment: assignment.experiment,
        variant: assignment.variant,
      })
    ).recorded
  }
  return {
    refresh,
    capture,
    rendered,
    flag,
    decision,
    variable,
    snapshot,
    flagValue<T extends Json>(key: string, fallback: T): T extends Variable ? Wide<T> : Json {
      return flag(key, fallback).value
    },
    variableValue<T extends Variable>(key: string, fallback: T): Wide<T> {
      const value = variable(key)?.value
      return (typeof value === typeof fallback ? value : fallback) as Wide<T>
    },
    subscribe(listener: (evaluation: BrowserEvaluation) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async start() {
      const epoch = generation
      const version = await refresh()
      if (epoch === generation && options.pollMs && timer === undefined)
        timer = setInterval(() => {
          void refresh().catch((e) => options.onError?.(e))
        }, options.pollMs)
      return version
    },
    invalidate,
    reset() {
      invalidate()
      waymark?.reset()
    },
    /** Call only after the backend has verified the account. Call start() to obtain a new session. */
    adopt(verifiedAccountId: string) {
      invalidate()
      return waymark?.adopt(verifiedAccountId) ?? !disabled()
    },
    optOut() {
      optedOut = true
      invalidate()
      waymark?.opt_out_capturing()
    },
    optIn() {
      optedOut = false
      invalidate()
      waymark?.opt_in_capturing()
    },
    close() {
      invalidate()
      unsubscribeIdentity?.()
      listeners.clear()
    },
    expose: (key: string, assignment: BrowserAssignment) => measure("/exposures", key, assignment),
    track: (
      key: string,
      assignment: BrowserAssignment,
      metric: string,
      measurement?: { eventId: string; value: number },
    ) => measure("/events", key, assignment, { ...measurement, metric }),
  }
}
export type BrowserClient = ReturnType<typeof createBrowserClient>
export { browser } from "@waystone/alchemy-product/Browser"
