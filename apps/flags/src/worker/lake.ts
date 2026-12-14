import { compileIceberg } from "./icebergSql.js"
import { datasetAliases, icebergTables, ingestionRelations } from "./icebergRelations.js"
import { BasinSql } from "./basinSql.js"
import { readWarehouseText } from "./warehouseRead.js"
import { canIncrement, keyedPage, validateKeyedModel } from "./keyedModels.js"
import { listenerModels, type ListenerModel } from "./listenerIncremental.js"
import { groupFor, ListenerRun, validateListeners, listenerState } from "./listenerRun.js"
import { membership } from "@waystone/core/membership"
import { listenerProfiles, listenerRow, type ListenerProfile } from "./listenerSources.js"
import * as Effect from "effect/Effect"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { LakeInfo, Columns, Params, QuerySpec, Result, Row, Values } from "@waystone/core/studio"
import {
  byteLength,
  check,
  definition,
  identifier,
  object,
  snapshot,
  sqlPlan,
  StudioError,
  validateValues,
} from "@waystone/core/studioSql"

export type LakeRecord = {
  project_id: string
  dataset: string
  generation: string
  ordinal: number
  row_key: string
  payload_json: string
  deleted: boolean
}
export type LakeEnv = {
  BASIN_SQL?: Fetcher
  DB?: D1Database
  LISTENER_INDEX?: DurableObjectNamespace
  WAYSTONE_LAKE?: string
  DATASETS?: { send(rows: LakeRecord[]): Promise<void> }
  LANDING?: Pick<R2Bucket, "get">
}

type Base = { columns: Columns; key: string; everyMinutes: number; profile?: ListenerProfile }
export type Reader = Base &
  (
    | { kind: "cursor"; url: string; token?: string }
    | { kind: "r2"; prefix: string }
    | { kind: "model"; inputs: string[]; sql: string; pageSize?: number; incremental?: "keyed" }
    | { kind: "listener"; inputs: string[]; model: ListenerModel; compactAfterRows?: number }
  )
type Report = { sql: string; inputs: string[]; params: Params }
export type LakeConfig = {
  logUsage?: boolean
  warehouse: string
  token: string
  datasets: Record<string, Reader>
  reports: Record<string, Report>
}
export type Head = {
  // Only the recent IDs are needed for keyed model ancestry. The verified
  // range below includes the entire chain, even past the ancestry window.
  first?: string
  partitions?: Record<string, { start?: string; size: number; writes: number }>
  rowsPublished?: number
  compacted?: number
  mode?: "full" | "incremental"
  generations: string[]
  watermark: string
  at: number
  published: number
  hash: string
  inputs: Record<string, string>
}
export type Job = {
  previousInputs?: Record<string, string>
  generation: string
  hash: string
  started: number
  offset: number
  pages: number
  recent?: string[]
  cursor?: string
  snapshot?: string
  delta?: boolean
  since?: string
  complete?: boolean
  inputs: Record<string, Head>
  error?: boolean
}
export type Page = {
  snapshot: string
  base?: string
  rows: Row[]
  deleted?: string[]
  next?: string | null
  delta?: boolean
}
export type Pending = { records: LakeRecord[]; after: Job }
export type State = Pick<SyncKvStorage, "get" | "put" | "delete">
export const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'"
const hash = (x: unknown) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(x))))
export function signature(config: LakeConfig, name: string, memo = new Map<string, string>()): string {
  const existing = memo.get(name)
  if (existing) return existing
  const spec = config.datasets[name]
  const inputs = "inputs" in spec ? spec.inputs.map((k) => signature(config, k, memo)) : []
  const digest = hash([
    config.warehouse,
    ...(groupFor(config, name) ? ["listener-group", groupFor(config, name)] : []),
    spec.kind === "cursor" ? { ...spec, token: undefined } : spec,
    inputs,
  ])
  memo.set(name, digest)
  return digest
}
export const last = (head: Head) => head.generations[head.generations.length - 1]
export const scope = (env: string, name: string) => `project_id=${quote(env)} AND dataset=${quote(name)}`
export const validKey = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= 1024 && !v.includes("\0")
export const headKey = (name: string) => "lake/head/" + name
const jobKey = (name: string) => "lake/job/" + name
const pageKey = (name: string) => "lake/page/" + name
const invalid = "Invalid Iceberg registry"
const checkInputs = (inputs: string[], known: Set<string>) =>
  check(
    Array.isArray(inputs) &&
      inputs.length > 0 &&
      inputs.every((i) => known.has(i)) &&
      new Set(inputs).size === inputs.length,
    invalid,
  )

export function lakes(raw?: string) {
  const registry = new Map<string, LakeConfig>()
  try {
    const configs = JSON.parse(raw || "{}") as Record<string, LakeConfig>
    check(object(configs), invalid)
    for (const [env, config] of Object.entries(configs)) {
      check(
        /^[a-z][a-z0-9-]{0,47}$/.test(env) &&
          /^[a-f0-9]{32}_(?:eu_|fedramp_)?[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.warehouse) &&
          validKey(config.token) &&
          (config.logUsage === undefined || typeof config.logUsage === "boolean") &&
          object(config.datasets) &&
          object(config.reports),
        invalid,
      )
      const known = new Set<string>()
      for (const [name, source] of Object.entries(config.datasets)) {
        identifier(name)
        check(source.kind === "model" || !("incremental" in source), invalid)
        if (source.profile !== undefined) {
          check(
            source.kind !== "model" &&
              source.kind !== "listener" &&
              Object.hasOwn(listenerProfiles, source.profile),
            invalid,
          )
          Object.assign(source, listenerProfiles[source.profile])
        }
        if (source.kind === "listener") {
          checkInputs(source.inputs, known)
          check(Object.hasOwn(listenerModels, source.model), invalid)
          Object.assign(source, listenerModels[source.model])
        }
        snapshot(source.columns, [])
        check(
          Object.hasOwn(source.columns, source.key) &&
            source.columns[source.key] === "TEXT" &&
            Number.isInteger(source.everyMinutes) &&
            source.everyMinutes >= 5 &&
            source.everyMinutes <= 1440,
          invalid,
        )
        if (source.kind === "listener") {
          check(
            source.compactAfterRows === undefined ||
              (Number.isSafeInteger(source.compactAfterRows) && source.compactAfterRows > 0),
            invalid,
          )
        } else if (source.kind === "model") {
          checkInputs(source.inputs, known)
          check(source.incremental === undefined || source.incremental === "keyed", invalid)
          if (source.incremental) validateKeyedModel(source, config)
          if (source.pageSize !== undefined)
            check(
              Number.isInteger(source.pageSize) && source.pageSize >= 1 && source.pageSize <= 2000,
              invalid,
            )
          sqlPlan(source.sql, {})
        } else if (source.kind === "cursor") {
          const url = new URL(source.url)
          check(
            url.protocol === "https:" &&
              !url.username &&
              !url.password &&
              !url.hash &&
              !["cursor", "since", "snapshot"].some((k) => url.searchParams.has(k)),
            invalid,
          )
        } else check(source.kind === "r2" && /^[a-zA-Z0-9_/-]+\/$/.test(source.prefix), invalid)
        known.add(name)
      }
      validateListeners(config)
      for (const [name, spec] of Object.entries(config.reports)) {
        identifier(name)
        checkInputs(spec.inputs, known)
        sqlPlan(spec.sql, spec.params)
      }
      registry.set(env, config)
    }
  } catch {
    throw new StudioError(invalid, 503)
  }
  return registry
}

export const basin = Effect.fn("Lake.queryBasin")(function* (config: LakeConfig, sql: string) {
  const client = yield* BasinSql
  return yield* client.query(config, sql).pipe(
    Effect.mapError((error) => {
      switch (error.reason) {
        case "oversized":
          return new StudioError("Use smaller Iceberg pages", 413)
        case "incomplete":
          return new StudioError("Incomplete Basin SQL response", 502)
        case "http":
        case "empty":
          return new StudioError("Iceberg source request failed", 502)
        default:
          return new StudioError("Basin SQL request failed. Check the warehouse connection and retry.", 502)
      }
    }),
  )
})

const unavailable = () => new StudioError("Iceberg refresh failed. Last verified generation retained.", 502)
const invalidPage = () => new StudioError("Could not read an Iceberg source page", 502)

// Convert synchronous validation failures only at the parser/storage boundary.
export const lakeOperation = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => (cause instanceof StudioError ? cause : unavailable()),
  })

// A new UUID starts each baseline. One writer advances its zero-padded
// sequence only after verifying the whole generation. A reset MUST use
// a fresh prefix, so abandoned stream records can never enter a range.
export function nextGeneration(old?: Head): string {
  if (!old?.first) return crypto.randomUUID() + ":000000000000"
  const [id, seq] = last(old).split(":")
  return id + ":" + String(Number(seq) + 1).padStart(12, "0")
}

export function chain(old: Head | undefined, job: Job, force = false): Pick<Head, "generations" | "first"> {
  if (!job.delta || !old) {
    // A job already in flight before the sequence rollout has a plain UUID.
    return {
      first: /:[0-9]{12}$/.test(job.generation) ? job.generation : undefined,
      generations: [job.generation],
    }
  }
  if (!job.offset && !force) return { first: old.first, generations: old.generations }
  const generations = [...old.generations, job.generation]
  return { first: old.first, generations: old.first ? generations.slice(-32) : generations }
}

export function relation(
  env: string,
  name: string,
  source: Base,
  head: Pick<Head, "generations" | "first" | "partitions">,
  keys?: string[],
  alias = name,
) {
  const fields = Object.entries(source.columns).map(
    ([column, type]) =>
      `json_get_${type === "INTEGER" ? "int" : type === "REAL" ? "float" : "str"}(payload_json,'${column}') AS "${column}"`,
  )
  const order = head.first
    ? "generation"
    : "CASE generation " +
      head.generations.map((id, i) => "WHEN " + quote(id) + " THEN " + i).join(" ") +
      " END"
  const range = head.first
    ? "generation BETWEEN " + quote(head.first) + " AND " + quote(head.generations.at(-1)!)
    : "generation IN (" + head.generations.map(quote).join(",") + ")"
  const partitions = Object.entries(head.partitions ?? {})
    .filter(([, p]) => p.start)
    .map(
      ([bucket, p]) =>
        " AND (row_key NOT LIKE " + quote(bucket + "/%") + " OR generation>=" + quote(p.start!) + ")",
    )
    .join("")
  const filter = keys
    ? keys.length
      ? " AND row_key IN (" + keys.map(quote).join(",") + ")"
      : " AND 1=0"
    : ""
  return `"${alias}" AS (SELECT ${fields.join(",")} FROM (
    SELECT payload_json,deleted,ROW_NUMBER() OVER (PARTITION BY row_key ORDER BY
      ${order} DESC,ordinal DESC) AS recency
    FROM waymark.datasets WHERE ${scope(env, name)} AND ${range}${partitions}${filter}
    ) AS changes WHERE recency=1 AND NOT deleted)`
}

function withInputs(env: string, config: LakeConfig, heads: Record<string, Head>) {
  return (
    "WITH " +
    Object.entries(heads)
      .map(([name, h]) => relation(env, name, config.datasets[name], h))
      .join(",") +
    " "
  )
}

export type SourceRequest = { env: string; config: LakeConfig; source: Reader; bindings: LakeEnv; job: Job }
// No writes occur until the full page has passed validation.
export const extract = Effect.fn("Lake.extract")(function* (request: SourceRequest) {
  const { env, config, source, bindings, job } = request
  if (source.kind === "listener") return yield* Effect.fail(invalidPage())
  if (source.kind === "model") {
    if (source.incremental === "keyed" && job.since && job.previousInputs) return yield* keyedPage(request)
    // Inputs are pinned at the start of a run, even if an upstream refresh wins mid-page.
    const key = '"' + source.key + '"'
    const size = source.pageSize ?? 1000
    const cursor = job.cursor ? " WHERE " + key + ">" + quote(job.cursor) : ""
    const rows = yield* basin(
      config,
      withInputs(env, config, job.inputs) +
        `SELECT * FROM (${source.sql}) AS model${cursor} ORDER BY ${key} LIMIT ${size + 1}`,
    )
    const more = rows.length === size + 1
    const batch = rows.slice(0, size)
    let previous = job.cursor
    for (const row of rows) {
      const value = row[source.key]
      if (!validKey(value) || (previous && value <= previous)) return yield* Effect.fail(invalidPage())
      previous = value
    }
    return { snapshot: job.generation, rows: batch, next: more ? String(batch[size - 1][source.key]) : null }
  }
  let data: unknown
  if (source.kind === "r2") {
    const path = job.cursor ?? "latest.json"
    const landing = bindings.LANDING
    if (!landing || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.includes(".."))
      return yield* Effect.fail(invalidPage())
    const file = yield* Effect.tryPromise({
      try: () => landing.get(source.prefix + path),
      catch: invalidPage,
    })
    if (!file || file.size > 2 * 1024 * 1024) return yield* Effect.fail(invalidPage())
    data = yield* Effect.tryPromise({ try: () => file.json(), catch: invalidPage })
  } else {
    const url = new URL(source.url)
    if (job.cursor) url.searchParams.set("cursor", job.cursor)
    if (job.since) url.searchParams.set("since", job.since)
    if (job.snapshot) url.searchParams.set("snapshot", job.snapshot)
    const text = yield* readWarehouseText(
      url,
      {
        headers: source.token ? { Authorization: "Bearer " + source.token } : {},
      },
      { bytes: 2 * 1024 * 1024 },
    ).pipe(Effect.timeout("15 seconds"), Effect.mapError(invalidPage))
    data = yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: invalidPage })
  }
  return yield* Effect.try({
    try: () => {
      check(object(data) && Array.isArray(data.rows), "Invalid source page", 502)
      if (source.profile) data.rows = data.rows.map((row) => listenerRow(source.profile!, row))
      return data as Page
    },
    catch: invalidPage,
  })
}, Effect.mapError(invalidPage))

export function stage(env: string, name: string, source: Reader, job: Job, data: Page): Pending {
  const delta = data.delta ?? false
  check(
    typeof delta === "boolean" &&
      (!delta || (job.since && data.base === job.since)) &&
      validKey(data.snapshot) &&
      (job.snapshot === undefined || (job.snapshot === data.snapshot && job.delta === delta)),
    "Inconsistent snapshot",
  )
  const recent = job.recent ?? []
  check(
    job.pages < 100_000 && (data.next == null || (validKey(data.next) && !recent.includes(hash(data.next)))),
    "Invalid cursor or page budget exceeded",
  )
  snapshot(source.columns, data.rows)
  const deleted = data.deleted ?? []
  check(
    Array.isArray(deleted) && (delta || !deleted.length) && deleted.length <= 10000,
    "Unexpected tombstones",
  )
  const records: LakeRecord[] = []
  const push = (key: unknown, row?: Row) => {
    check(validKey(key), "Invalid row key")
    records.push({
      project_id: env,
      dataset: name,
      generation: job.generation,
      ordinal: job.offset + records.length,
      row_key: key,
      payload_json: JSON.stringify(row ?? {}),
      deleted: !row,
    })
  }
  for (const row of data.rows) push(row[source.key], row)
  for (const key of deleted) push(key)
  check(
    !data.next ||
      records.length > 0 ||
      source.kind === "listener" ||
      (source.kind === "model" && source.incremental === "keyed"),
    "Empty non-final page",
  )
  check(byteLength(JSON.stringify(records)) <= 768 * 1024, "Iceberg page exceeds 768 KiB", 413)
  return {
    records,
    after: {
      ...job,
      delta,
      snapshot: data.snapshot,
      offset: job.offset + records.length,
      pages: job.pages + 1,
      recent: data.next ? [...recent.slice(-63), hash(data.next)] : [],
      cursor: data.next ?? undefined,
      complete: !data.next,
      error: false,
    },
  }
}

export class Lake {
  private epoch = 0
  invalidate(config: LakeConfig) {
    this.epoch++
    this.cache.clear()
    listenerState.clear(this.state)
    for (const name of Object.keys(config.datasets)) {
      this.state.delete(headKey(name))
      this.state.delete(jobKey(name))
      this.state.delete(pageKey(name))
    }
  }
  private readonly available = Effect.fn("Lake.available")(
    { self: this },
    function* (env: string, epoch: number) {
      const db = this.bindings.DB
      if (db) {
        const blocked = yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "SELECT 1 FROM erasures WHERE env=? AND scope='historical' AND reconciled IS NULL LIMIT 1",
              )
              .bind(env)
              .first(),
          catch: () => new StudioError("Could not verify Iceberg availability", 503),
        })
        if (blocked)
          return yield* Effect.fail(
            new StudioError("Complete external erasure before rebuilding Iceberg data", 409),
          )
      }
      if (epoch !== this.epoch)
        return yield* Effect.fail(new StudioError("Iceberg state invalidated by erasure", 409))
    },
  )
  private running = new Set<string>()
  private cache = new Map<string, Result>()
  constructor(
    private state: State,
    private bindings: LakeEnv,
  ) {}
  private read(name: string) {
    return this.state.get<Head>(headKey(name))
  }
  private job(name: string) {
    return this.state.get<Job>(jobKey(name))
  }
  private stale(config: LakeConfig, name: string, h: Head): boolean {
    const spec = config.datasets[name]
    return (
      !spec ||
      signature(config, name) !== h.hash ||
      !!this.job(name)?.error ||
      !!(groupFor(config, name) && listenerState.info(this.state, name)?.error) ||
      Date.now() - h.at > (spec.everyMinutes + (groupFor(config, name) ? 5 : 2)) * 60_000 ||
      Object.entries(h.inputs).some(([key, id]) => {
        const upstream = this.read(key)
        return !upstream || last(upstream) !== id || this.stale(config, key, upstream)
      })
    )
  }
  private inputs(config: LakeConfig, names: string[]) {
    return Object.fromEntries(
      names.map((name) => {
        const h = this.read(name)
        check(h && signature(config, name) === h.hash, "Awaiting a compatible Iceberg snapshot", 409)
        return [name, h]
      }),
    ) as Record<string, Head>
  }
  info(config: LakeConfig): LakeInfo[] {
    return Object.entries(config.datasets).map(([name, spec]) => {
      const h = this.read(name),
        j = groupFor(config, name) ? listenerState.info(this.state, name) : this.job(name)
      return {
        mode: h?.mode,
        rowsPublished: h?.rowsPublished,
        compacted: h?.compacted,
        name,
        kind: spec.kind,
        everyMinutes: spec.everyMinutes,
        updatedAt: h?.published,
        rowsStaged: j?.offset,
        status: j?.error
          ? "failed"
          : j?.complete
            ? "verifying"
            : j
              ? "staging"
              : !h
                ? "pending"
                : this.stale(config, name, h)
                  ? "stale"
                  : "ready",
      }
    })
  }
  private begin(config: LakeConfig, name: string, manual: boolean, reset: boolean) {
    const source = config.datasets[name],
      old = this.read(name)
    const stream = this.bindings.DATASETS
    check(stream, "Missing dataset stream", 503)
    let job = this.job(name)
    if (reset) {
      this.state.delete(pageKey(name))
      this.state.delete(jobKey(name))
      job = undefined
    }
    if (!job) {
      if (
        !manual &&
        old &&
        !this.stale(config, name, old) &&
        Date.now() - old.published < source.everyMinutes * 60000
      )
        return
      const heads = source.kind === "model" ? this.inputs(config, source.inputs) : {}
      check(
        !Object.entries(heads).some(([k, h]) => this.stale(config, k, h)),
        "Refresh upstream datasets",
        409,
      )
      const sig = signature(config, name)
      const compatible = !reset && old?.hash === sig && (!!old.first || old.generations.length < 32)
      const delta =
        compatible &&
        (source.kind !== "model" || (source.incremental === "keyed" && canIncrement(heads, old!.inputs)))
      job = {
        generation: nextGeneration(delta ? old : undefined),
        previousInputs: delta && source.kind === "model" ? old!.inputs : undefined,
        started: Date.now(),
        hash: sig,
        offset: 0,
        pages: 0,
        inputs: heads,
        since: delta ? old!.watermark : undefined,
      }
      this.state.put(jobKey(name), job)
    }
    check(job.hash === signature(config, name), "Restart the backfill after changing a definition", 409)
    return { stream, source, old, job }
  }
  readonly step = Effect.fn("Lake.step")(
    { self: this },
    function* (env: string, config: LakeConfig, name: string, manual = false, reset = false) {
      if (!Object.hasOwn(config.datasets, name))
        return yield* Effect.fail(new StudioError("Unknown Iceberg dataset", 404))
      const group = groupFor(config, name)
      const lock = group ? "listener/run" : name
      return yield* Effect.acquireUseRelease(
        lakeOperation(() => {
          check(!this.running.has(lock), "Iceberg sync already active", 409)
          this.running.add(lock)
          return this.epoch
        }),
        (epoch) =>
          Effect.gen({ self: this }, function* () {
            const current = () => this.epoch === epoch
            const verifyEpoch = lakeOperation(() =>
              check(current(), "Iceberg state invalidated by erasure", 409),
            )
            yield* this.available(env, epoch)
            if (group) {
              for (const n of [...group.inputs, ...group.outputs]) {
                if (reset) {
                  this.state.delete(jobKey(n))
                  this.state.delete(pageKey(n))
                } else if (this.job(n))
                  return yield* Effect.fail(
                    new StudioError("Restart the backfill before grouping an active source", 409),
                  )
              }
              const run = new ListenerRun(this.state, this.bindings, config, env, group, current)
              return yield* run.step(manual, reset)
            }
            const active = yield* lakeOperation(() => this.begin(config, name, manual, reset))
            if (!active) return "ready"
            const { stream, source, old } = active
            let job = active.job
            for (let i = 0; i < 16 && !job.complete; i++) {
              // Persist the exact payload before sending. Even a restart between
              // send and checkpoint replays identical rows with identical ordinals.
              let pending = this.state.get<Pending>(pageKey(name))
              if (!pending) {
                const data = yield* extract({ env, config, source, bindings: this.bindings, job })
                yield* verifyEpoch
                pending = yield* lakeOperation(() => stage(env, name, source, job, data))
                this.state.put(pageKey(name), pending)
              }
              const records = pending.records
              if (records.length)
                yield* Effect.tryPromise({ try: () => stream.send(records), catch: unavailable })
              yield* verifyEpoch
              job = pending.after
              this.state.put(jobKey(name), job)
              this.state.delete(pageKey(name))
            }
            if (!job.complete) return "staging"
            if (job.offset) {
              const [proof] = yield* basin(
                config,
                `SELECT COUNT(DISTINCT ordinal) AS received FROM waymark.datasets
          WHERE ${scope(env, name)} AND generation=${quote(job.generation)} AND ordinal>=0 AND ordinal<${job.offset}`,
              )
              yield* verifyEpoch
              if (Number(proof?.received) !== job.offset) return "verifying"
            }
            const entries = Object.entries(job.inputs)
            const published: Head = {
              ...chain(old, job),
              mode: job.delta ? "incremental" : "full",
              rowsPublished: job.offset,
              watermark: job.snapshot!,
              at: Math.min(job.started, ...entries.map(([, h]) => h.at)),
              published: Date.now(),
              hash: job.hash,
              inputs: Object.fromEntries(entries.map(([k, h]) => [k, last(h)])),
            }
            this.state.put(headKey(name), published)
            this.state.delete(jobKey(name))
            return this.stale(config, name, published) ? "stale" : "ready"
          }).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                const j = this.job(name)
                if (j && this.epoch === epoch) this.state.put(jobKey(name), { ...j, error: true })
              }),
            ),
          ),
        () => Effect.sync(() => this.running.delete(lock)),
      )
    },
  )
  pin(config: LakeConfig | undefined, spec: QuerySpec) {
    return this.prepare(config, spec).pin
  }
  private prepare(config: LakeConfig | undefined, spec: QuerySpec) {
    check(config, "Iceberg is not configured for this environment", 503)
    if (spec.engine === "iceberg") {
      const plan = definition(spec)
      const names = new Set(icebergTables(config.datasets).map((t) => t.name))
      const compiled = compileIceberg(plan, names)
      const aliases = datasetAliases(config.datasets)
      const datasets = [...compiled.tables]
        .filter((t) => aliases.has(t))
        .map((t) => [aliases.get(t)!, t] as const)
      const pin = hash([
        "iceberg-v1",
        config.warehouse,
        spec.sql,
        spec.params,
        datasets.map(([key, alias]) => [key, alias, signature(config, key)]),
      ])
      return { pin, plan: compiled, datasets, tables: compiled.tables }
    }
    const name = spec.membershipReport ?? spec.name
    identifier(name)
    const report = config.reports[name]
    check(
      Object.hasOwn(config.reports, name) && report && hash(report.params) === hash(spec.params),
      "Select an operator-approved Basin query",
      403,
    )
    let expected = report.sql
    if (spec.membershipReport !== undefined) {
      const sql = membership({ kind: "sql", key: "report", title: "Report", sql: report.sql })
      expected = spec.name.startsWith("metric_")
        ? "SELECT count(*) AS value FROM (" + sql + ") AS people"
        : sql
    }
    check(expected === spec.sql, "Select an operator-approved Basin query", 403)
    const pin = hash([config.warehouse, report, expected, report.inputs.map((i) => signature(config, i))])
    return {
      pin,
      plan: definition(spec),
      datasets: report.inputs.map((i) => [i, i] as const),
      tables: new Set<string>(),
    }
  }
  readonly query = Effect.fn("Lake.query")(
    { self: this },
    function* (
      env: string,
      config: LakeConfig,
      spec: QuerySpec,
      version: number,
      values: Values,
      savedPin: string | undefined,
      refresh: boolean,
    ) {
      const { pin, plan, datasets, tables } = yield* lakeOperation(() => this.prepare(config, spec))
      if (version && savedPin !== pin)
        return yield* Effect.fail(
          new StudioError("Basin query definition changed. Publish a new version.", 409),
        )
      const epoch = this.epoch
      yield* this.available(env, epoch)
      const heads = yield* lakeOperation(() => {
        validateValues(spec.params, values)
        return this.inputs(
          config,
          datasets.map(([name]) => name),
        )
      })
      const streams = ingestionRelations(env, tables)
      const status = () =>
        Object.entries(heads).some(
          ([n, h]) =>
            !!this.job(n) ||
            !!(groupFor(config, n) && listenerState.info(this.state, n)) ||
            this.stale(config, n, h) ||
            last(this.read(n)!) !== last(h),
        )
      // Verified datasets have watermarks. Independent ingestion sinks have no
      // shared cutoff, so never report a synthetic freshness date for them.
      const key = hash([env, version, pin, Object.entries(heads).map(([n, h]) => [n, last(h)]), values])
      const dataAt = streams.length ? 0 : Math.min(...Object.values(heads).map((h) => h.at))
      const cached = this.cache.get(key)
      if (!refresh && cached && Date.now() - cached.executedAt < spec.ttlSeconds * 1000)
        return { ...cached, dataAt, cached: true, stale: status() }
      let index = 0
      const sql = yield* lakeOperation(() =>
        plan.text.replace(/\?/g, () => {
          const part = plan.args[index++]
          const v = typeof part === "string" ? values[part] : part.literal
          if (typeof v !== "string") return String(v)
          check(!/[\\\0]/.test(v), "Backslashes and NUL are not supported in Basin parameters")
          return quote(v)
        }),
      )
      const relations = [
        ...streams,
        ...datasets.map(([key, alias]) =>
          relation(env, key, config.datasets[key], heads[key], undefined, alias),
        ),
      ]
      // Limit output only. Applying a row or time cap to a source changes counts.
      const statement = "WITH " + relations.join(", ") + " SELECT * FROM (" + sql + ") AS report LIMIT 1001"
      const rows = yield* basin(config, statement)
      yield* this.available(env, epoch)
      return yield* lakeOperation(() => {
        // Studio cells use the same 1/0 representation as the local boolean fields.
        for (const row of rows) {
          check(object(row), "Invalid Basin result row", 502)
          for (const [k, v] of Object.entries(row)) if (typeof v === "boolean") row[k] = Number(v)
        }
        const columns = rows.length ? Object.keys(rows[0]) : spec.membershipReport ? ["user_id"] : []
        check(
          columns.length <= 64 &&
            rows.every(
              (r) =>
                object(r) &&
                Object.values(r).every((v) => v === null || typeof v === "string" || Number.isFinite(v)),
            ),
          "Basin queries must return scalar rows",
        )
        check(byteLength(JSON.stringify(rows)) <= 512 * 1024, "Return fewer columns or rows", 413)
        const result = {
          engine: spec.engine,
          columns,
          rows: rows.slice(0, 1000),
          truncated: rows.length > 1000,
          cached: false,
          version: version || undefined,
          executedAt: Date.now(),
          stale: status(),
          dataAt,
        }
        if (version && spec.ttlSeconds) {
          if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!)
          this.cache.set(key, result)
        }
        return result
      })
    },
  )
}
