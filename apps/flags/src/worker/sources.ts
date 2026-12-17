import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { BasinSql } from "./basinSql.js"
import { factColumns } from "./icebergRelations.js"
import { readWarehouseText, type WarehouseReadError } from "./warehouseRead.js"
import type { Columns, Row } from "@waystone/core/studio"
import { byteLength, identifier, object, snapshot, StudioError } from "@waystone/core/studioSql"

// Operator-owned destinations. The control plane only receives names, kinds and cadences.
// A pull returns one complete replacement or throws. Failed pages are never published.
type Snapshot = { rows: Row[]; columns: Columns }
type Common = { columns: Columns; everyMinutes: number }
type Http = Common & { kind: "json" | "csv"; url: string; token?: string }
type Lake = Common & {
  kind: "lake-events" | "lake-identities" | "lake-facts" | "iceberg"
  warehouse: string
  token: string
  table?: string
  lookbackHours?: number
  fromMs?: number
  toMs?: number
}
type Source = Http | Lake
type Registry = Map<string, Map<string, Source>>

const maxRows = 10_000
const maxBytes = 3 * 1024 * 1024
const maxPages = 12
const environment = /^[a-z][a-z0-9-]{0,47}$/
const lakeColumns = {
  "lake-events": {
    uuid: "TEXT",
    source: "TEXT",
    user_id: "TEXT",
    event: "TEXT",
    timestamp: "INTEGER",
    properties: "TEXT",
    session_id: "TEXT",
  },
  "lake-identities": {
    distinct_id: "TEXT",
    user_id: "TEXT",
    kind: "TEXT",
    properties: "TEXT",
    version: "INTEGER",
  },
  "lake-facts": {
    fact_id: "TEXT",
    kind: "TEXT",
    subject: "TEXT",
    unit: "TEXT",
    flag: "TEXT",
    variant: "TEXT",
    experiment: "TEXT",
    metric: "TEXT",
    event_uuid: "TEXT",
    source: "TEXT",
    design: "TEXT",
    detail: "TEXT",
    version: "INTEGER",
    occurred_at_ms: "INTEGER",
    value: "REAL",
  },
} as const

function schema(v: unknown): Columns {
  snapshot(v as Columns, [])
  return v as Columns
}

function config(v: unknown): Source {
  if (!object(v)) throw Error()
  const { kind, everyMinutes = 15, token } = v
  if (
    typeof everyMinutes !== "number" ||
    !Number.isInteger(everyMinutes) ||
    everyMinutes < 5 ||
    everyMinutes > 1440
  )
    throw Error()
  if (token !== undefined && (typeof token !== "string" || !/^[!-~]{1,2048}$/.test(token))) throw Error()
  const keys = Object.keys(v)
  function fields(...extra: string[]) {
    if (keys.some((k) => !["kind", "token", "everyMinutes", ...extra].includes(k))) throw Error()
  }
  if (kind === "json" || kind === "csv") {
    fields("url", "columns")
    if (typeof v.url !== "string" || v.url.length > 4096) throw Error()
    const url = new URL(v.url)
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.has("cursor")
    )
      throw Error()
    return { kind, url: url.href, token, everyMinutes, columns: schema(v.columns) }
  }

  const { warehouse, table, lookbackHours, fromMs, toMs } = v
  if (
    !token ||
    typeof warehouse !== "string" ||
    !/^[a-f0-9]{32}_(?:eu_|fedramp_)?[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(warehouse)
  )
    throw Error()
  const lake = { warehouse, token, everyMinutes }
  if (kind === "iceberg") {
    fields("warehouse", "table", "columns")
    if (typeof table !== "string" || table.split(".").length !== 2) throw Error()
    for (const part of table.split(".")) identifier(part)
    return { kind, ...lake, table, columns: schema(v.columns) }
  }
  if (kind === "lake-identities") {
    fields("warehouse")
    return { kind, ...lake, columns: lakeColumns[kind] }
  }
  if (kind !== "lake-events" && kind !== "lake-facts") throw Error()
  fields("warehouse", "lookbackHours", "fromMs", "toMs")
  const base = { kind, ...lake, columns: lakeColumns[kind] } as const
  if (fromMs !== undefined || toMs !== undefined) {
    if (
      lookbackHours !== undefined ||
      typeof fromMs !== "number" ||
      typeof toMs !== "number" ||
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      fromMs < 0 ||
      toMs <= fromMs
    )
      throw Error()
    return { ...base, fromMs, toMs }
  }
  const hours = lookbackHours === undefined ? 24 : lookbackHours
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 24 * 365) throw Error()
  return { ...base, lookbackHours: hours }
}

function registry(raw?: string): Registry {
  const sources: Registry = new Map()
  try {
    const envs: unknown = JSON.parse(raw || "{}")
    if (!object(envs)) throw Error()
    for (const [env, entries] of Object.entries(envs)) {
      if (!environment.test(env) || !object(entries)) throw Error()
      const tables = new Map<string, Source>()
      for (const [name, options] of Object.entries(entries)) {
        const source = config(options)
        identifier(name)
        if (name === "events" && source.kind !== "lake-events") throw Error()
        tables.set(name, source)
      }
      if (tables.size) sources.set(env, tables)
    }
    return sources
  } catch {
    throw Error("Invalid warehouse source configuration")
  }
}

export function configuredEnvironments(raw: string | undefined) {
  return [...registry(raw).keys()]
}

export function listSources(raw: string | undefined, env: string) {
  return [...(registry(raw).get(env) ?? [])].map(([name, { kind, everyMinutes }]) => ({
    name,
    kind,
    everyMinutes,
  }))
}

// Identifiers originate in the validated operator schema. Each base table is restricted
// to the authenticated environment. Project scoping precedes window functions and joins.
function query(lake: Lake, env: string) {
  const scope = `project_id = '${env}'`
  const fields = Object.keys(lake.columns)
    .map((name) => `"${name}"`)
    .join(", ")
  const limit = `LIMIT ${maxRows + 1}`
  if (lake.kind === "iceberg") return `SELECT ${fields} FROM ${lake.table} WHERE ${scope} ${limit}`
  const identities = `decisions AS (
      SELECT distinct_id, reason, denied, at_ms,
        LEAD(at_ms) OVER (PARTITION BY distinct_id, reason ORDER BY revision) AS until_ms
      FROM waymark.denials WHERE ${scope}
    ), erased AS (
      SELECT DISTINCT distinct_id FROM decisions WHERE reason = 'erasure' AND denied
    ), ranked_ids AS (
      SELECT distinct_id, person_id, kind, properties_json, version,
        ROW_NUMBER() OVER (PARTITION BY distinct_id ORDER BY version DESC) AS link_rank
      FROM waymark.identities WHERE ${scope} AND kind <> 'decision'
      ${lake.kind === "lake-events" ? "AND distinct_id IN (SELECT distinct_id FROM candidates)" : ""}
    )`
  const kept = (id: string) => `NOT EXISTS (SELECT 1 FROM erased x WHERE x.distinct_id = ${id})`
  if (lake.kind === "lake-identities")
    return `WITH ${identities}
    SELECT i.distinct_id, i.person_id AS user_id, i.kind, i.properties_json AS properties, i.version
    FROM ranked_ids i WHERE i.link_rank = 1 AND ${kept("i.distinct_id")} AND ${kept("i.person_id")} ${limit}`

  const end = lake.toMs ?? Date.now()
  const start = lake.fromMs ?? end - lake.lookbackHours! * 3_600_000
  // A payload with a conflicting ID can be outside the requested fact range.
  const dates = `occurred_at_ms >= ${start} AND occurred_at_ms < ${end}`
  if (lake.kind === "lake-facts")
    return `WITH payloads AS (
      SELECT DISTINCT ${factColumns} FROM waymark.facts WHERE ${scope}
    ), checked AS (
      SELECT p.*, COUNT(*) OVER (PARTITION BY fact_id) AS copies FROM payloads p
    )
    SELECT ${fields} FROM checked WHERE copies = 1 AND ${dates} ${limit}`

  // An opt-out hides what arrived between it and the next decision. Captures
  // through the flags Worker were checked when they were accepted.
  const measured = (id: string) => `${kept(id)}
      AND NOT EXISTS (SELECT 1 FROM decisions d
        WHERE d.distinct_id = ${id} AND d.reason = 'consent' AND d.denied
          AND e.source NOT IN ('server', 'browser')
          AND e.received_at_ms >= d.at_ms AND (d.until_ms IS NULL OR e.received_at_ms < d.until_ms))`

  // Limit the wide payload scan and the identity window to this interval's candidates.
  // Check the winning copy against the entire project using only the key and clock,
  // so UUID reuse cannot move an event into an interval where it was never accepted.
  return `WITH candidates AS (
      SELECT uuid, source, event, distinct_id, session_id, properties_json, occurred_at_ms, received_at_ms,
        ROW_NUMBER() OVER (PARTITION BY source, uuid ORDER BY received_at_ms, occurred_at_ms) AS event_rank
      FROM waymark.events WHERE ${scope} AND ${dates}
    ), winners AS (
      SELECT h.source, h.uuid, MIN(h.received_at_ms) AS first_received
      FROM waymark.events h
      JOIN (SELECT source, uuid FROM candidates WHERE event_rank = 1) k ON h.uuid = k.uuid AND h.source = k.source
      WHERE h.${scope} GROUP BY h.source, h.uuid
    ), ${identities}, resolved AS (
      SELECT e.*, COALESCE(i.person_id, e.distinct_id) AS user_id
      FROM candidates e
      JOIN winners w ON w.uuid = e.uuid AND w.source = e.source AND w.first_received = e.received_at_ms
      LEFT JOIN ranked_ids i ON i.distinct_id = e.distinct_id AND i.link_rank = 1
      WHERE e.event_rank = 1
    )
    SELECT e.uuid, e.source, e.user_id, e.event, e.occurred_at_ms AS "timestamp",
      e.properties_json AS properties, e.session_id
    FROM resolved e
    WHERE ${measured("e.distinct_id")}
      AND ${measured("e.user_id")} ${limit}`
}

export class SourceError extends Data.TaggedError("SourceError")<{ readonly message: string }> {}
const malformed = () => new SourceError({ message: "Source response does not match its schema" })
const oversized = () => new SourceError({ message: "Source snapshot exceeds the import limit" })
const unreadable = () => new SourceError({ message: "Could not read source snapshot" })

function sourceFailure(error: WarehouseReadError) {
  switch (error.reason) {
    case "transport":
    case "timeout":
      return new SourceError({ message: "Source request failed" })
    case "http":
      return new SourceError({ message: `Source returned HTTP ${error.status}` })
    case "oversized":
      return oversized()
    case "decode":
      return unreadable()
    case "empty":
    case "incomplete":
      return malformed()
  }
}

// Parse diagnostics can include private data. Retain only safe validation messages.
const validateSource = <A>(parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (cause) =>
      cause instanceof SourceError ? cause : cause instanceof StudioError ? malformed() : unreadable(),
  })

function csvValue(value: string, type: Columns[string]) {
  if (type === "TEXT") return value
  if (!value) return null
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) throw malformed()
  return Number(value)
}

function parseCsv(text: string, data: Snapshot) {
  // One header plus RFC 4180-style fields. Preserve embedded newlines and doubled quotes.
  let header: string[] | undefined
  let fields: string[] = []
  const count = Object.keys(data.columns).length
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|$)/y
  if (!text) throw malformed()
  do {
    const match = cell.exec(text)
    if (!match || fields.length === count) throw malformed()
    fields.push(match[2] ?? match[1].replaceAll('""', '"'))
    if (match[3] === ",") continue
    if (fields.length !== count) throw malformed()
    if (!header) {
      if (new Set(fields).size !== count || fields.some((f) => !Object.hasOwn(data.columns, f)))
        throw malformed()
      header = fields
    } else {
      if (data.rows.length >= maxRows) throw oversized()
      data.rows.push(
        Object.fromEntries(header.map((key, i) => [key, csvValue(fields[i], data.columns[key])])),
      )
    }
    fields = []
    if (!match[3] || cell.lastIndex === text.length) break
  } while (true)
}

function appendPage(text: string, data: Snapshot, seen: Set<string>) {
  const payload: unknown = JSON.parse(text)
  let rows: unknown, next: unknown
  if (Array.isArray(payload)) rows = payload
  else {
    if (!object(payload) || Object.keys(payload).some((k) => k !== "rows" && k !== "nextCursor"))
      throw malformed()
    rows = payload.rows
    next = payload.nextCursor
  }
  if (!Array.isArray(rows)) throw malformed()
  if (rows.length + data.rows.length > maxRows) throw oversized()
  data.rows.push(...rows)
  if (next == null) return
  if (
    typeof next !== "string" ||
    !next.length ||
    next.length > 1024 ||
    seen.has(next) ||
    seen.size >= maxPages - 1
  )
    throw new SourceError({ message: "Invalid or incomplete source pagination" })
  seen.add(next)
  return next
}

const readHttp = Effect.fn("Sources.readHttp")(function* (source: Http, data: Snapshot) {
  const budget = { bytes: 4 * 1024 * 1024 }
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const url = new URL(source.url)
    if (cursor) url.searchParams.set("cursor", cursor)
    const headers = source.token ? { Authorization: "Bearer " + source.token } : undefined
    const text = yield* readWarehouseText(url, { method: "GET", headers }, budget, { retry: true }).pipe(
      Effect.mapError(sourceFailure),
    )
    if (source.kind === "csv") return yield* validateSource(() => parseCsv(text, data))
    cursor = yield* validateSource(() => appendPage(text, data, seen))
  } while (cursor)
})

export const pullSourceEffect = Effect.fn("Sources.pull")(
  function* (raw: string | undefined, env: string, name: string) {
    const source = yield* Effect.try({
      try: () => registry(raw).get(env)?.get(name),
      catch: () => new SourceError({ message: "Invalid warehouse source configuration" }),
    })
    if (!source) return yield* Effect.fail(new SourceError({ message: "Unknown warehouse source" }))
    const data: Snapshot = { rows: [], columns: { ...source.columns } }
    if ("url" in source) {
      yield* readHttp(source, data)
    } else {
      const sql = yield* BasinSql
      data.rows = yield* sql
        .query(source, query(source, env), { retry: true })
        .pipe(Effect.mapError(sourceFailure))
    }
    return yield* validateSource(() => {
      if (data.rows.length > maxRows) throw oversized()
      snapshot(data.columns, data.rows)
      if (source.kind === "lake-events") {
        for (const event of data.rows) {
          if (
            !event.uuid ||
            !event.source ||
            !event.user_id ||
            !event.event ||
            event.timestamp === null ||
            typeof event.properties !== "string" ||
            !object(JSON.parse(event.properties))
          )
            throw malformed()
        }
      }
      if (byteLength(JSON.stringify(data)) > maxBytes) throw oversized()
      return data
    })
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(new SourceError({ message: "Source request failed" })),
  }),
)
