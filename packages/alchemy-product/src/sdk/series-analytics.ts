import { createQueryClient, type QueryResult } from "./queries.ts"
import type { Row } from "../internal/studio.ts"

export const seriesEndpoints = Object.freeze([
  "series_analytics_unique_monthly_listeners",
  "series_analytics_related_resource_clicks",
  "series_analytics_weekly_active_listeners",
  "series_analytics_unique_daily_listeners",
] as const)
const [monthly, clicks, weekly] = seriesEndpoints
export type SeriesEndpoint = (typeof seriesEndpoints)[number]
export type SeriesCredentials = Record<SeriesEndpoint, { key: string; version: number }>
export type SeriesRequest<N extends SeriesEndpoint = SeriesEndpoint> = {
  refresh: "cache" | "force"
  variables: N extends typeof clicks ? { pathname: string } : { series_id: string }
}
export type SeriesResponse<N extends SeriesEndpoint = SeriesEndpoint> = N extends typeof monthly
  ? { columns: ["value"]; results: [[number]]; hasMore: false }
  : { columns: ["date", "value"]; results: [string, number][]; hasMore: false }

type Scope = Readonly<{ productionSeriesId: string; productionSeriesPathname: string }>
const chicago = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})
const expectedDates = (asOf: number, weeks: boolean) => {
  const parts = Object.fromEntries(chicago.formatToParts(asOf).map(({ type, value }) => [type, value]))
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))
  const dates = new Set<string>()
  for (let offset = weeks ? 30 : 7; offset >= 0; offset--) {
    const date = new Date(today - offset * 86400000)
    if (weeks) date.setUTCDate(date.getUTCDate() - date.getUTCDay())
    dates.add(date.toISOString().slice(0, 10))
  }
  return [...dates]
}

function normalize(name: SeriesEndpoint, result: QueryResult<Row>, force: boolean): SeriesResponse {
  const { columns, rows, dataAt, executedAt, cached, stale, truncated } = result
  const now = Date.now()
  const maxAge = (name === clicks ? 30 : 20) * 60_000
  if (
    truncated ||
    stale !== false ||
    (force && cached) ||
    dataAt <= 0 ||
    dataAt > executedAt ||
    executedAt > now ||
    now - dataAt > maxAge ||
    chicago.format(executedAt) !== chicago.format(now)
  )
    throw Error("Series report is incomplete or stale")

  const fields = name === monthly ? ["value"] : ["date", "value"]
  if (columns.length !== fields.length || !fields.every((field) => columns.includes(field)))
    throw Error("Unexpected series result columns")
  function count(row: Row) {
    if (typeof row?.value !== "number" || !Number.isSafeInteger(row.value) || row.value < 0)
      throw Error("Expected a nonnegative series count")
    return row.value
  }
  if (name === monthly) {
    if (rows.length !== 1) throw Error("Expected one monthly count")
    return { columns: ["value"], results: [[count(rows[0])]], hasMore: false }
  }
  const dates = expectedDates(now, name === weekly)
  if (rows.length !== dates.length || !dates.every((date, i) => rows[i]?.date === date))
    throw Error("Expected all series dates in chronological order")
  return {
    columns: ["date", "value"],
    results: dates.map((date, i): [string, number] => [date, count(rows[i])]),
    hasMore: false,
  }
}

class AccessDenied extends Error {}

/** Bind to one authorized server request. The host application must also check
 * access before any in-process card cache and supply the canonical ID/path. */
export function createSeriesAnalyticsAdapter(options: {
  origin: string
  environment: string
  credentials: SeriesCredentials
  projectId: string
  scope: Scope
  authorize: (scope: Scope, endpoint: SeriesEndpoint) => boolean | Promise<boolean>
  fetch?: typeof globalThis.fetch
}) {
  const { projectId, authorize } = options
  const { productionSeriesId, productionSeriesPathname } = options.scope
  const scope = Object.freeze({ productionSeriesId, productionSeriesPathname })
  if (
    typeof projectId !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(projectId) ||
    typeof authorize !== "function" ||
    ![productionSeriesId, productionSeriesPathname].every(
      (v) => typeof v === "string" && v.trim().length && v.trim() === v,
    ) ||
    !/^\/[^/?#][^?#]*$/.test(productionSeriesPathname)
  )
    throw Error("Expected an authorized project, series ID and canonical series pathname")
  const queries = new Map(
    seriesEndpoints.map((name) => {
      const { key, version } = options.credentials[name]
      const param = name === clicks ? "pathname" : "series_id"
      return [
        name,
        createQueryClient({
          origin: options.origin,
          environment: options.environment,
          name,
          key,
          version,
          params: { [param]: "text" },
          timeoutMs: 5000,
          fetch: options.fetch,
        }),
      ]
    }),
  )

  async function run<N extends SeriesEndpoint>(
    name: N,
    request: SeriesRequest<N>,
    signal?: AbortSignal,
  ): Promise<SeriesResponse<N>> {
    const query = queries.get(name)
    const param = name === clicks ? "pathname" : "series_id"
    const expected = name === clicks ? productionSeriesPathname : productionSeriesId
    if (
      !query ||
      !request ||
      !["cache", "force"].includes(request.refresh) ||
      Object.keys(request).length !== 2 ||
      !request.variables ||
      Object.keys(request.variables).length !== 1 ||
      !Object.hasOwn(request.variables, param) ||
      Reflect.get(request.variables, param) !== expected
    )
      throw new AccessDenied("Invalid series request")
    const force = request.refresh === "force"
    signal?.throwIfAborted()
    if ((await authorize(scope, name)) !== true) throw new AccessDenied("Series access denied")
    signal?.throwIfAborted()
    // Reconstruct values from the immutable server scope after authorization.
    const response = await query({ [param]: expected }, signal, force)
    return normalize(name, response, force) as SeriesResponse<N>
  }

  // In-process compatibility with Series Analytics's fetchImpl. Never proxy the
  // original URL, Authorization header, SQL, or metadata requests.
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const endpoint = seriesEndpoints.find(
      (name) => url.pathname === `/api/projects/${projectId}/endpoints/${name}/run`,
    )
    if (request.method !== "POST" || !endpoint || url.search)
      return Response.json({ error: "Unknown series endpoint" }, { status: 404 })
    try {
      const body: SeriesRequest = await request.json()
      return Response.json(await run(endpoint, body, request.signal))
    } catch (cause) {
      request.signal.throwIfAborted()
      return Response.json(
        { error: "Series analytics unavailable" },
        { status: cause instanceof AccessDenied ? 403 : 503 },
      )
    }
  }
  return { run, fetchImpl }
}
