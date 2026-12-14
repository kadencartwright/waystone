import { membership } from "./metrics.js"
import { listenerProfiles, listenerRow, type ListenerProfile } from "./listenerSources.js"
import * as Effect from "effect/Effect"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { LakeInfo, Columns, Params, QuerySpec, Result, Row, Values } from "../core/studio.js"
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
} from "./studioSql.js"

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
  DB?: D1Database
  WAYSTONE_LAKE?: string
  DATASETS?: { send(rows: LakeRecord[]): Promise<void> }
  LANDING?: Pick<R2Bucket, "get">
}

type Base = { columns: Columns; key: string; everyMinutes: number; profile?: ListenerProfile }
type Reader = Base &
  (
    | { kind: "cursor"; url: string; token?: string }
    | { kind: "r2"; prefix: string }
    | { kind: "model"; inputs: string[]; sql: string; pageSize?: number }
  )
type Report = { sql: string; inputs: string[]; params: Params }
export type LakeConfig = {
  warehouse: string
  token: string
  datasets: Record<string, Reader>
  reports: Record<string, Report>
}
type Head = {
  generations: string[]
  watermark: string
  at: number
  published: number
  hash: string
  inputs: Record<string, string>
}
type Job = {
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
type Pending = { records: LakeRecord[]; after: Job }
type State = Pick<SyncKvStorage, "get" | "put" | "delete">
const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'"
const hash = (x: unknown) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(x))))
function signature(config: LakeConfig, name: string, memo = new Map<string, string>()): string {
  const existing = memo.get(name)
  if (existing) return existing
  const spec = config.datasets[name]
  const inputs = spec.kind === "model" ? spec.inputs.map((k) => signature(config, k, memo)) : []
  const digest = hash([
    config.warehouse,
    spec.kind === "cursor" ? { ...spec, token: undefined } : spec,
    inputs,
  ])
  memo.set(name, digest)
  return digest
}
const last = (head: Head) => head.generations[head.generations.length - 1]
const scope = (env: string, name: string) => `project_id=${quote(env)} AND dataset=${quote(name)}`
const validKey = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= 1024 && !v.includes("\0")
const headKey = (name: string) => "lake/head/" + name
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
          object(config.datasets) &&
          object(config.reports),
        invalid,
      )
      const known = new Set<string>()
      for (const [name, source] of Object.entries(config.datasets)) {
        identifier(name)
        if (source.profile !== undefined) {
          check(source.kind !== "model" && Object.hasOwn(listenerProfiles, source.profile), invalid)
          Object.assign(source, listenerProfiles[source.profile])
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
        if (source.kind === "model") {
          checkInputs(source.inputs, known)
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

async function decode(res: Response, max: number): Promise<unknown> {
  check(res.ok && res.body, "Iceberg source request failed", 502)
  const reader = res.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    max -= value.byteLength
    if (max < 0) {
      await reader.cancel()
      throw new StudioError("Use smaller Iceberg pages", 413)
    }
    text += decoder.decode(value, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

export async function basin(config: LakeConfig, sql: string) {
  const [account, ...bucket] = config.warehouse.split("_")
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket.join("_")}`
  const payload = await decode(
    await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: config.warehouse, query: sql }),
    }),
    4 * 1024 * 1024,
  )
  check(
    object(payload) &&
      payload.success === true &&
      object(payload.result) &&
      Array.isArray(payload.result.rows) &&
      payload.result.truncated !== true,
    "Incomplete Basin SQL response",
    502,
  )
  return payload.result.rows as Row[]
}

// Restrict every dataset to a verified set of immutable generations. A lost
// acknowledgement can repeat a page. Latest key wins, including tombstones.
export function relation(env: string, name: string, source: Base, head: Pick<Head, "generations">) {
  const fields = Object.entries(source.columns).map(
    ([column, type]) =>
      `json_get_${type === "INTEGER" ? "int" : type === "REAL" ? "float" : "str"}(payload_json,'${column}') AS "${column}"`,
  )
  const priority = head.generations.map((id, i) => "WHEN " + quote(id) + " THEN " + i).join(" ")
  return `"${name}" AS (SELECT ${fields.join(",")} FROM (
    SELECT payload_json,deleted,ROW_NUMBER() OVER (PARTITION BY row_key ORDER BY
      CASE generation ${priority} END DESC,ordinal DESC) AS recency
    FROM waymark.datasets WHERE ${scope(env, name)} AND generation IN (${head.generations.map(quote).join(",")})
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

type SourceRequest = { env: string; config: LakeConfig; source: Reader; bindings: LakeEnv; job: Job }
async function page({ env, config, source, bindings, job }: SourceRequest): Promise<Page> {
  if (source.kind === "model") {
    // Inputs are pinned at the start of a run, even if an upstream refresh wins mid-page.
    const key = '"' + source.key + '"'
    const size = source.pageSize ?? 1000
    const cursor = job.cursor ? " WHERE " + key + ">" + quote(job.cursor) : ""
    const rows = await basin(
      config,
      withInputs(env, config, job.inputs) +
        `SELECT * FROM (${source.sql}) AS model${cursor} ORDER BY ${key} LIMIT ${size + 1}`,
    )
    const more = rows.length === size + 1
    const batch = rows.slice(0, size)
    let previous = job.cursor
    for (const row of rows) {
      const value = row[source.key]
      check(validKey(value) && (!previous || value > previous), "Model keys must be unique and ordered")
      previous = value
    }
    return { snapshot: job.generation, rows: batch, next: more ? String(batch[size - 1][source.key]) : null }
  }
  let data: unknown
  if (source.kind === "r2") {
    const path = job.cursor ?? "latest.json"
    check(/^[a-zA-Z0-9_./-]+$/.test(path) && !path.includes(".."), "Invalid object cursor")
    const file = await bindings.LANDING?.get(source.prefix + path)
    check(file && file.size <= 2 * 1024 * 1024, "Missing or oversized source object", 502)
    data = await file.json()
  } else {
    const url = new URL(source.url)
    if (job.cursor) url.searchParams.set("cursor", job.cursor)
    if (job.since) url.searchParams.set("since", job.since)
    if (job.snapshot) url.searchParams.set("snapshot", job.snapshot)
    data = await decode(
      await fetch(url, {
        signal: AbortSignal.timeout(15000),
        redirect: "manual",
        headers: source.token ? { Authorization: "Bearer " + source.token } : {},
      }),
      2 * 1024 * 1024,
    )
  }
  check(object(data) && Array.isArray(data.rows), "Invalid source page", 502)
  if (source.profile) data.rows = data.rows.map((row) => listenerRow(source.profile!, row))
  return data as Page
}

// Every adapter shares the same cursor and validation contract. No writes
// occur until the full page has passed validation.
export function extract(request: SourceRequest) {
  return Effect.tryPromise({
    try: () => page(request),
    catch: () => new StudioError("Could not read an Iceberg source page", 502),
  })
}

function stage(env: string, name: string, source: Reader, job: Job, data: Page): Pending {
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
  check(!data.next || records.length > 0, "Empty non-final page")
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
    for (const name of Object.keys(config.datasets)) {
      this.state.delete(headKey(name))
      this.state.delete(jobKey(name))
      this.state.delete(pageKey(name))
    }
  }
  private async available(env: string, epoch: number) {
    if (this.bindings.DB) {
      const blocked = await this.bindings.DB.prepare(
        "SELECT 1 FROM erasures WHERE env=? AND scope='historical' AND reconciled IS NULL LIMIT 1",
      )
        .bind(env)
        .first()
      check(!blocked, "Complete external erasure before rebuilding Iceberg data", 409)
    }
    check(epoch === this.epoch, "Iceberg state invalidated by erasure", 409)
  }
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
      Date.now() - h.at > (spec.everyMinutes + 2) * 60_000 ||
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
        j = this.job(name)
      return {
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
  async step(env: string, config: LakeConfig, name: string, manual = false, reset = false) {
    check(Object.hasOwn(config.datasets, name), "Unknown Iceberg dataset", 404)
    check(!this.running.has(name), "Iceberg sync already active", 409)
    this.running.add(name)
    const epoch = this.epoch
    const current = () => check(this.epoch === epoch, "Iceberg state invalidated by erasure", 409)
    try {
      await this.available(env, epoch)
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
          return "ready"
        const heads = source.kind === "model" ? this.inputs(config, source.inputs) : {}
        check(
          !Object.entries(heads).some(([k, h]) => this.stale(config, k, h)),
          "Refresh upstream datasets",
          409,
        )
        const sig = signature(config, name)
        job = {
          generation: crypto.randomUUID(),
          started: Date.now(),
          hash: sig,
          offset: 0,
          pages: 0,
          inputs: heads,
          since: !reset && old?.hash === sig && old.generations.length < 32 ? old.watermark : undefined,
        }
        this.state.put(jobKey(name), job)
      }
      check(job.hash === signature(config, name), "Restart the backfill after changing a definition", 409)
      for (let i = 0; i < 16 && !job.complete; i++) {
        // Persist the exact payload before sending. Even a restart between
        // send and checkpoint replays identical rows with identical ordinals.
        let pending = this.state.get<Pending>(pageKey(name))
        if (!pending) {
          const data = await Effect.runPromise(extract({ env, config, source, bindings: this.bindings, job }))
          current()
          pending = stage(env, name, source, job, data)
          this.state.put(pageKey(name), pending)
        }
        if (pending.records.length) await stream.send(pending.records)
        current()
        job = pending.after
        this.state.put(jobKey(name), job)
        this.state.delete(pageKey(name))
      }
      if (!job.complete) return "staging"
      if (job.offset) {
        const [proof] = await basin(
          config,
          `SELECT COUNT(DISTINCT ordinal) AS received FROM waymark.datasets
          WHERE ${scope(env, name)} AND generation=${quote(job.generation)} AND ordinal>=0 AND ordinal<${job.offset}`,
        )
        current()
        if (Number(proof?.received) !== job.offset) return "verifying"
      }
      const entries = Object.entries(job.inputs)
      const generations =
        job.delta && !job.offset ? old!.generations : [...(job.delta ? old!.generations : []), job.generation]
      const published: Head = {
        generations,
        watermark: job.snapshot!,
        at: Math.min(job.started, ...entries.map(([, h]) => h.at)),
        published: Date.now(),
        hash: job.hash,
        inputs: Object.fromEntries(entries.map(([k, h]) => [k, last(h)])),
      }
      this.state.put(headKey(name), published)
      this.state.delete(jobKey(name))
      this.cache.clear()
      return this.stale(config, name, published) ? "stale" : "ready"
    } catch (e) {
      const j = this.job(name)
      if (j) this.state.put(jobKey(name), { ...j, error: true })
      if (e instanceof StudioError) throw e
      throw new StudioError("Iceberg refresh failed. Last verified generation retained.", 502)
    } finally {
      this.running.delete(name)
    }
  }
  pin(config: LakeConfig | undefined, spec: QuerySpec) {
    const name = spec.membershipReport ?? spec.name
    identifier(name)
    const report = config?.reports[name]
    check(
      config && Object.hasOwn(config.reports, name) && report && hash(report.params) === hash(spec.params),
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
    return hash([config.warehouse, report, expected, report.inputs.map((i) => signature(config, i))])
  }
  async query(
    env: string,
    config: LakeConfig,
    spec: QuerySpec,
    version: number,
    values: Values,
    pin: string,
    refresh: boolean,
  ): Promise<Result> {
    check(this.pin(config, spec) === pin, "Basin query definition changed. Publish a new version.", 409)
    const epoch = this.epoch
    await this.available(env, epoch)
    validateValues(spec.params, values)
    const plan = definition(spec)
    const heads = this.inputs(config, config.reports[spec.membershipReport ?? spec.name].inputs)
    const status = () =>
      Object.entries(heads).some(
        ([n, h]) => !!this.job(n) || this.stale(config, n, h) || last(this.read(n)!) !== last(h),
      )
    const key = hash([version, pin, heads, values])
    const cached = this.cache.get(key)
    if (!refresh && cached && Date.now() - cached.executedAt < spec.ttlSeconds * 1000)
      return { ...cached, cached: true, stale: status() }
    let index = 0
    const sql = plan.text.replace(/\?/g, () => {
      const part = plan.args[index++]
      const v = typeof part === "string" ? values[part] : part.literal
      if (typeof v !== "string") return String(v)
      check(!/[\\\0]/.test(v), "Backslashes and NUL are not supported in Basin parameters")
      return quote(v)
    })
    const rows = await basin(
      config,
      withInputs(env, config, heads) + "SELECT * FROM (" + sql + ") AS report LIMIT 1001",
    )
    await this.available(env, epoch)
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
      columns,
      rows: rows.slice(0, 1000),
      truncated: rows.length > 1000,
      cached: false,
      version: version || undefined,
      executedAt: Date.now(),
      stale: status(),
      dataAt: Math.min(...Object.values(heads).map((h) => h.at)),
    }
    if (version && spec.ttlSeconds) {
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, result)
    }
    return result
  }
}
