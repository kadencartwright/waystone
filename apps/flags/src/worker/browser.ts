import * as Effect from "effect/Effect"
import { developmentScope, type DevelopmentOverrides } from "@waystone/core/development"
import { evaluate, validateContext } from "@waystone/core/engine"
import type { Context } from "@waystone/core/types"
import { fault, json, mac, nearest, readBody, validated, type Env } from "./common.js"
import { convert, expose } from "./experiments.js"
import { latest } from "./releases.js"
import { capture } from "./capture.js"
import { withRelease } from "./audiences.js"
import { record } from "./analytics.js"

type Scope = {
  origin: string
  keys: string[]
  context: Context
  expiresAt: number
  allowEvents: boolean
  developmentOverrides?: DevelopmentOverrides
}
const encoder = new TextEncoder()
const secret = (env: Env, name: string) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(mac(env.ADMIN_TOKEN, ["browser-session-v1", name])).subarray(0, 32),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  )
function validOrigin(input: unknown): input is string {
  if (typeof input !== "string") return false
  try {
    const u = new URL(input)
    return (
      input === u.origin &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    )
  } catch {
    return false
  }
}
const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
export const mintSession = (env: Env, name: string, body: Record<string, unknown>) =>
  Effect.gen(function* () {
    const context = yield* validated(() => validateContext(body.context))
    const { origin, keys, ttlSeconds = 900, allowEvents = false } = body
    if (!validOrigin(origin))
      return yield* fault(400, "Provide the exact HTTPS application origin or a loopback origin")
    if (
      !Array.isArray(keys) ||
      !keys.length ||
      keys.length > 100 ||
      keys.some((k) => typeof k !== "string" || !k || k.length > 96)
    )
      return yield* fault(400, "Supply 1–100 permitted flag keys")
    if (
      typeof ttlSeconds !== "number" ||
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > 3600 ||
      typeof allowEvents !== "boolean"
    )
      return yield* fault(400, "Expected ttlSeconds from 1 to 3600 and boolean allowEvents")
    // Only the authenticated server endpoint can add a preview. Seal the exact
    // account and variants using the same origin- and environment-bound token.
    let developmentOverrides: DevelopmentOverrides | undefined
    if (body.developmentOverrides !== undefined) {
      const preview = yield* validated(() =>
        developmentScope(name, body.developmentOverrides as DevelopmentOverrides),
      )
      developmentOverrides = yield* validated(() => preview.browserGrant(context.id, origin, allowEvents))
      const { config } = yield* latest(env.DB, name)
      yield* validated(() => preview.preview(config, keys))
    }
    const expiresAt = Date.now() + 1000 * ttlSeconds
    const message = encoder.encode(
      JSON.stringify({ context, origin, keys, expiresAt, allowEvents, developmentOverrides } satisfies Scope),
    )
    if (message.length > 8192) return yield* fault(413, "Reduce browser session context to 8 KiB")
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const key = yield* Effect.promise(() => secret(env, name))
    const cipher = yield* Effect.promise(() => crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, message))
    const token = "fb1." + encode(iv) + "." + encode(new Uint8Array(cipher))
    return json({ token, expiresAt, development: developmentOverrides ? true : undefined })
  })

const openSession = Effect.fn("Browser.openSession")(function* (env: Env, name: string, request: Request) {
  const invalid = () => fault(401, "Invalid or expired browser session")
  const match = /^Bearer fb1\.([\w-]{16})\.([\w-]{20,11000})$/.exec(
    request.headers.get("Authorization") ?? "",
  )
  if (!match) return yield* invalid()
  const bytes = (s: string) =>
    Effect.try({
      try: () => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
      catch: invalid,
    })
  const iv = yield* bytes(match[1])
  const cipher = yield* bytes(match[2])
  if (encode(cipher) !== match[2]) return yield* invalid()
  const key = yield* Effect.tryPromise({ try: () => secret(env, name), catch: invalid })
  const plain = yield* Effect.tryPromise({
    try: () => crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher),
    catch: invalid,
  })
  const scope = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder().decode(plain)) as Scope,
    catch: invalid,
  })
  if (scope.origin !== request.headers.get("Origin") || scope.expiresAt <= Date.now()) return yield* invalid()
  return scope
})

export function cors(request: Request, response: Response) {
  const origin = request.headers.get("Origin")
  if (!validOrigin(origin)) return response
  const h = response.headers
  h.set("Access-Control-Allow-Origin", origin)
  h.set("Vary", "Origin")
  h.set("Access-Control-Allow-Methods", "POST")
  h.set("Access-Control-Allow-Headers", "Authorization, Content-Type")
  h.set("Access-Control-Max-Age", "600")
  return response
}

export const browser = (request: Request, env: Env, name: string, action?: string) =>
  Effect.gen(function* () {
    if (request.method === "OPTIONS") return new Response(null, { status: 204 })
    if (request.method !== "POST") return yield* fault(404, "Not found")
    const scope = yield* openSession(env, name, request)
    if (scope.developmentOverrides && action) return yield* fault(403, "Development sessions are read-only")
    const body = yield* readBody(request, 4096)
    if (action === "capture") {
      if (!scope.allowEvents || body.allowEvents === false)
        return yield* fault(403, "This session cannot record events")
      const properties = body.properties === undefined ? {} : body.properties
      if (!properties || typeof properties !== "object" || Array.isArray(properties))
        return yield* fault(400, "Expected event properties")
      body.properties = {
        ...properties,
        $host: new URL(scope.origin).host,
        is_internal: scope.context.attributes?.is_internal === true,
      }
      return json(yield* capture(env, name, scope.context, body, scope.keys))
    }
    // Only a plain flag check may be answered by a replica.
    const reads = action ? env : nearest(env)
    const { config, version, enrich } = yield* withRelease(
      env,
      name,
      scope.context,
      latest(reads.DB, name),
      reads,
    )
    const keys = config.flags.filter((f) => f.browser && scope.keys.includes(f.key)).map((f) => f.key)
    // Check the current release on every read. Removing browser visibility or
    // a selected variant invalidates the credential and the SDK's local snapshot.
    const preview = scope.developmentOverrides
      ? yield* Effect.try({
          try: () => {
            const choices = developmentScope(name, scope.developmentOverrides!)
            choices.browserGrant(scope.context.id, scope.origin, scope.allowEvents)
            return { choices, config: choices.preview(config, keys) }
          },
          catch: () => fault(401, "Development session is no longer valid"),
        })
      : undefined
    const active = preview?.config ?? config
    const decisions = evaluate(active, yield* enrich(active), { keys })
    if (!action) {
      // A client can reduce a grant, never expand one. Read-only sessions are
      // also read-only for optional diagnostic evaluation history.
      if (body.allowEvents !== undefined && typeof body.allowEvents !== "boolean")
        return yield* fault(400, "allowEvents must be boolean")
      if (!preview && scope.allowEvents && body.allowEvents !== false)
        yield* record(env, name, { config, version }, scope.context, decisions, "browser")
      // Never expose targeting logic, evaluated context, randomization IDs or unassigned payloads.
      const safe = Object.fromEntries(
        Object.entries(decisions)
          .filter(([, d]) => d.rule)
          .map(([key, d]) => [
            key,
            {
              variant: d.variant,
              value: d.value,
              experiment: preview ? undefined : d.experiment,
              overridden: preview?.choices.overrides(key) || undefined,
              variableKeys: d.variableKeys,
            },
          ]),
      )
      return json({
        version,
        decisions: safe,
        expiresAt: scope.expiresAt,
        development: preview ? true : undefined,
      })
    }
    if (!scope.allowEvents || body.allowEvents === false)
      return yield* fault(403, "This session cannot record events")
    const d = typeof body.key === "string" ? decisions[body.key] : undefined
    if (!d?.experiment || d.experiment !== body.experiment || d.variant !== body.variant)
      return yield* fault(409, "Assignment no longer available")
    if (action === "exposures") return json(yield* expose(env, name, { ...body, context: scope.context }))
    if (action === "events")
      return json(yield* convert(env, name, { ...body, unit: d.unit }, scope.context.id))
    return yield* fault(404, "Not found")
  })
