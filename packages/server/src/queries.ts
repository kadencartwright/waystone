import type { Params, Result, Row } from "@waystone/core/studio"

export type QueryInputs<P extends Params> = {
  [K in keyof P]: P[K] extends "text" ? string : P[K] extends "number" ? number : boolean
}
export type QueryResult<R> = Omit<Result, "rows" | "version"> & { rows: R[]; version: number }

/** A server credential is scoped to a single environment, query and revision.
 * Resolve station, tenant and other application-specific access before invoking.
 */
export function createQueryClient<const P extends Params, R = Row>(options: {
  origin: string
  environment: string
  name: string
  version: number
  key: string
  params: P
  decode?: (row: Row) => R
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}) {
  const { environment, name, version, key, params, decode, timeoutMs = 15000 } = options
  const url = new URL(options.origin)
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw Error("Use HTTPS outside local development")
  if (
    !/^[a-z][a-z0-9-]{0,47}$/.test(environment) ||
    !/^[a-z][a-z0-9_]{0,47}$/.test(name) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !/^wq_[0-9a-f]{64}$/.test(key)
  )
    throw Error("Expected an environment, named query, positive version and query key")
  const path = url.origin + "/v1/" + environment + "/queries/" + name
  const send = options.fetch ?? globalThis.fetch
  return async (values: QueryInputs<P>, signal?: AbortSignal, refresh = false): Promise<QueryResult<R>> => {
    if (
      Object.keys(values).length !== Object.keys(params).length ||
      Object.entries(params).some(
        ([k, t]) =>
          !Object.hasOwn(values, k) ||
          typeof values[k] !== (t === "text" ? "string" : t) ||
          (t === "number" && !Number.isFinite(values[k])),
      )
    )
      throw Error("Query input does not match its parameter contract")
    const deadline = AbortSignal.timeout(timeoutMs)
    const response = await send(path, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ version, values, ...(refresh && { refresh: true }) }),
    })
    if (!response.ok) throw Error("Query request failed with status " + response.status)
    const data = (await response.json()) as Result
    if (
      data?.version !== version ||
      !Array.isArray(data.rows) ||
      !Array.isArray(data.columns) ||
      !Number.isSafeInteger(data.dataAt) ||
      !Number.isSafeInteger(data.executedAt) ||
      typeof data.cached !== "boolean" ||
      typeof data.truncated !== "boolean"
    )
      throw Error("Invalid query response")
    return { ...data, version, rows: decode ? data.rows.map(decode) : (data.rows as R[]) }
  }
}
