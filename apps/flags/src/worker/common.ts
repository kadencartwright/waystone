import { readUpload } from "./body.js"
import type { LakeEnv } from "./lake.js"
import type { Profiles } from "./profiles.js"
import type { SubtleCrypto as WorkerCrypto } from "@cloudflare/workers-types"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"

export interface Env extends LakeEnv {
  DB: D1Database
  STUDIO?: DurableObjectNamespace
  PROFILES?: Profiles
  PRODUCT_DB?: D1Database
  PRODUCT_ALARMS?: DurableObjectNamespace<import("./productAlarm.js").ProductAlarm>
  events_v1?: { send(rows: unknown[]): Promise<void> }
  changes_v1?: { send(rows: unknown[]): Promise<void> }
  WAREHOUSE?: string
  SQL_TOKEN?: string
  WAYSTONE_SOURCES?: string
  ADMIN_TOKEN: string
  UNIT_SECRET: string
  WAYSTONE_DELIVERY?: string
  WEBHOOK_HOSTS?: string
  BRIDGES?: string
}

// Where a read goes. `Env` itself reads the primary databases.
export interface Reads {
  DB: Pick<D1Database, "prepare">
  PRODUCT_DB?: Pick<D1Database, "prepare">
}

// The closest replicas. They are usually a fraction of a second behind, with no
// promise of it. Use one value for a whole request: later reads then never see
// an older database than earlier ones.
export const nearest = (env: Env): Reads => ({
  DB: env.DB.withSession("first-unconstrained"),
  PRODUCT_DB: env.PRODUCT_DB?.withSession("first-unconstrained"),
})

export class Fault extends Data.TaggedError("Fault")<{
  status: number
  message: string
}> {}

export const fault = (status: number, message: string) => new Fault({ status, message })
export const conflict = () => fault(409, "The release has changed. Reload the latest version and retry.")
export const dbCall = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: () => fault(503, "Storage unavailable") })

export const validated = <T>(run: () => T) =>
  Effect.try({ try: run, catch: (e) => fault(400, e instanceof Error ? e.message : "Invalid input") })

export function mac(secret: string, parts: string[]) {
  return bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(JSON.stringify(parts))))
}

export const sdkKey = (env: Env, name: string) => "fs_" + mac(env.ADMIN_TOKEN, ["sdk-v1", name])
export const unitHash = (env: Env, name: string, id: string, unit: string) =>
  mac(env.UNIT_SECRET, ["unit-v1", name, id, unit])

export function authenticated(request: Request, token: string) {
  const header = request.headers.get("Authorization")
  if (!header || header.length > 512) return false
  const provided = utf8ToBytes(header)
  const expected = utf8ToBytes("Bearer " + token)
  return (
    provided.length === expected.length &&
    (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(provided, expected)
  )
}

export const json = (data: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", ...headers },
  })

export const readBody = (request: Request, max = 64 * 1024) =>
  Effect.gen(function* () {
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      return yield* fault(415, "Expected application/json")
    const tooLarge = fault(413, "Request too large")
    if (Number(request.headers.get("Content-Length")) > max) return yield* tooLarge
    if (!request.body) return yield* fault(400, "Expected a JSON object")
    const invalid = fault(400, "Expected a valid JSON object")
    const text = yield* readUpload(request, { bytes: max }).pipe(
      Effect.mapError((reason) => (reason === "oversized" ? tooLarge : invalid)),
    )
    const data: unknown = yield* Effect.try({ try: () => JSON.parse(text), catch: () => invalid })
    if (!data || typeof data !== "object" || Array.isArray(data)) return yield* invalid
    return data as Record<string, unknown>
  })
