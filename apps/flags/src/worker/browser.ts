import * as Effect from "effect/Effect"
import { evaluate, validateContext } from "../core/engine.js"
import type { Context } from "../core/types.js"
import { fault, json, mac, readBody, validated, type Env } from "./common.js"
import { convert, expose } from "./experiments.js"
import { latest } from "./releases.js"
import { capture } from "./capture.js"
import { enrich } from "./audiences.js"
import { record } from "./analytics.js"

type Scope = { origin: string; keys: string[]; context: Context; expiresAt: number; allowEvents: boolean }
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
    const expiresAt = Date.now() + 1000 * ttlSeconds
    const message = encoder.encode(
      JSON.stringify({ context, origin, keys, expiresAt, allowEvents } satisfies Scope),
    )
    if (message.length > 8192) return yield* fault(413, "Reduce browser session context to 8 KiB")
    const token = yield* Effect.promise(async () => {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await secret(env, name), message)
      return "fb1." + encode(iv) + "." + encode(new Uint8Array(cipher))
    })
    return json({ token, expiresAt })
  })

function openSession(env: Env, name: string, request: Request) {
  return Effect.tryPromise({
    try: async () => {
      const match = /^Bearer fb1\.([\w-]{16})\.([\w-]{20,11000})$/.exec(
        request.headers.get("Authorization") ?? "",
      )
      if (!match) throw new Error()
      const bytes = (s: string) =>
        Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
      const iv = bytes(match[1]),
        cipher = bytes(match[2])
      if (encode(cipher) !== match[2]) throw new Error()
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await secret(env, name), cipher)
      const scope = JSON.parse(new TextDecoder().decode(plain)) as Scope
      if (scope.origin !== request.headers.get("Origin") || scope.expiresAt <= Date.now()) throw new Error()
      return scope
    },
    catch: () => fault(401, "Invalid or expired browser session"),
  })
}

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
    const body = yield* readBody(request, 4096)
    if (action === "capture") {
      if (!scope.allowEvents) return yield* fault(403, "This session cannot record events")
      return json(yield* capture(env, name, scope.context, body, scope.keys))
    }
    const { config, version } = yield* latest(env.DB, name)
    const keys = config.flags.filter((f) => f.browser && scope.keys.includes(f.key)).map((f) => f.key)
    const decisions = evaluate(config, yield* enrich(env, name, scope.context), { keys })
    if (!action) {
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
              experiment: d.experiment,
              variableKeys: d.variableKeys,
            },
          ]),
      )
      return json({ version, decisions: safe, expiresAt: scope.expiresAt })
    }
    if (!scope.allowEvents) return yield* fault(403, "This session cannot record events")
    const d = typeof body.key === "string" ? decisions[body.key] : undefined
    if (!d?.experiment || d.experiment !== body.experiment || d.variant !== body.variant)
      return yield* fault(409, "Assignment no longer available")
    if (action === "exposures") return json(yield* expose(env, name, { ...body, context: scope.context }))
    if (action === "events") return json(yield* convert(env, name, { ...body, unit: d.unit }))
    return yield* fault(404, "Not found")
  })
