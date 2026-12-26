import * as Effect from "effect/Effect"
import { basinLayer, type BasinSql } from "./basinSql.js"
import { review } from "./studioReviews.js"
import { DashboardStore, admin, controls, type RemoteSpecs } from "./dashboards.js"
import { compileInsight, compileDrill, isEventMetric } from "@waystone/core/insights"
import type { Actor } from "./governance.js"
import { icebergTables } from "./icebergRelations.js"
import { Lake, lakes, type LakeEnv, type LakeConfig } from "./lake.js"
import { changedRows, WarehousePrivacy, type Erase } from "./warehousePrivacy.js"
import { metricQueries, type MetricSpec, type PublishedMetric } from "@waystone/core/metrics"
import { membership } from "@waystone/core/membership"
import { metricKey, verifyPins, type Pin } from "./metrics.js"
import type { CaptureRow, Fact } from "@waystone/protocol"
import type {
  Columns,
  TileRequest,
  DashboardFilters,
  QuerySpec,
  Result,
  Row,
  StudioAction,
  StudioChange,
  StudioCatalog,
  TableInfo,
  Values,
  Versioned,
} from "@waystone/core/studio"
import {
  byteLength,
  check,
  definition,
  identifier,
  physical,
  revision,
  select,
  snapshot,
  sqlPlan,
  StudioError,
  validateValues,
  type Pins,
  type Plan,
} from "@waystone/core/studioSql"

type Entry = CaptureRow | Fact
type Source = StudioCatalog["sources"][number]
type StoredQuery = { spec: QuerySpec; pins: Pins; lakePin?: string } & Versioned
type Model = TableInfo & {
  inputs: string[]
  revisions?: Record<string, number>
  dataAt: number
  kind: "model"
  pins: Pins
  sql: string
  version: number
  everyMinutes: number
  order: number
}
type Sync = { token: string; started: number; lastSuccess?: number; everyMinutes: number; error?: string }
type Point = { label: string; series?: string }
type Report = {
  name: string
  version: number
  values: Values
  effective: DashboardFilters
  refresh: boolean
  point?: Point
}
export type RemoteTile = { remoteEnvironment: string; report: Report }
export type Task = (
  | { op: "shared"; key: string; password?: string; index?: number }
  | { op: "remoteReport"; report: Report }
  | { op: "remoteSpec"; name: string; version: number }
  | Erase
  | StudioAction
  | { op: "lakeTick"; name: string }
  | { op: "warmLake" }
  | { op: "clearLakeCache" }
  | { op: "verifyMetrics"; pins: Pin[] }
  | { op: "catalog"; admin: boolean; sources: Source[] }
  | { op: "project"; entries: Entry[]; through?: number }
  | { op: "tick" }
  | { op: "begin"; source: Source; manual: boolean }
  | { op: "replace"; source: Source; token: string; columns: Columns; rows: Row[] }
  | { op: "failed"; source: Source; token: string; error: string }
) & { actor?: Actor; remote?: RemoteSpecs; shareDigest?: string }
const events: Columns = {
  uuid: "TEXT",
  source: "TEXT",
  user_id: "TEXT",
  event: "TEXT",
  timestamp: "INTEGER",
  properties: "TEXT",
  session_id: "TEXT",
}
const factColumns: Columns = {
  fact_id: "TEXT",
  kind: "TEXT",
  unit: "TEXT",
  flag: "TEXT",
  variant: "TEXT",
  experiment: "TEXT",
  metric: "TEXT",
  event_uuid: "TEXT",
  source: "TEXT",
  design: "TEXT",
  version: "INTEGER",
  occurred_at_ms: "INTEGER",
  value: "REAL",
}
const horizon = 90 * 86400000
const maxRows = 1000
const interval = (minutes: number) => minutes * 60000
const tableKey = (name: string) => "table/" + name
const modelKey = (name: string, v: number) => "model/" + name + "/" + v
const queryKey = (name: string, v: number) => "query/" + name + "/" + v
function next(version: number | undefined, expected: number) {
  check((version ?? 0) === expected, "Definition changed. Reload and retry.", 409)
  return expected + 1
}

// Keep the same allowlist for SQLite diagnostics across sync transactions,
// request decoding and asynchronous reads. SQL and private bindings stay local.
function warehouseError(error: unknown) {
  if (error instanceof StudioError) return error
  const message = error instanceof Error ? error.message : ""
  const reason = /no such (?:column|table|function): [\w.]+|near "[\w.]+": syntax error/i.exec(message)
  return new StudioError(reason?.[0] ?? "Invalid SQL or warehouse operation. Check names, types and limits.")
}

const operation = <A>(run: () => A) => Effect.try({ try: run, catch: warehouseError })
const alarmCall = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: warehouseError })

// One SQLite Durable Object per environment. All mutations below are synchronous
// transactions. Control-plane state, credentials and source URLs never enter SQL.
export class Warehouse {
  private store: DurableObjectStorage
  private db: SqlStorage
  private privacy: WarehousePrivacy
  private kv: SyncKvStorage
  private boards: DashboardStore
  private cache = new Map<string, { result: Result; inputs: string[] }>()
  private lake: Lake
  private lakeConfig?: LakeConfig
  private environment = ""
  constructor(
    state: DurableObjectState,
    private bindings: LakeEnv,
  ) {
    this.lake = new Lake(state.storage.kv, bindings, state.storage.sql)
    this.store = state.storage
    this.db = this.store.sql
    this.kv = this.store.kv
    this.boards = new DashboardStore(this.kv, (name, v) => this.query(name, v).spec)
    this.db.exec(`CREATE TABLE IF NOT EXISTS ws_events(
      uuid TEXT NOT NULL, source TEXT NOT NULL, user_id TEXT NOT NULL, event TEXT NOT NULL,
      timestamp INTEGER NOT NULL, properties TEXT NOT NULL CHECK(json_valid(properties)), session_id TEXT,
      PRIMARY KEY(source, uuid))`)
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_event_time ON ws_events(event,timestamp,user_id)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_time ON ws_events(timestamp)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_user ON ws_events(user_id)")
    // Use the folded identity snapshot when available.
    // A late link changes current reporting without changing recorded experiment units.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS ws_identity_map(distinct_id TEXT PRIMARY KEY,user_id TEXT NOT NULL)",
    )
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_person ON ws_identity_map(user_id)")
    this.db.exec(`CREATE VIEW IF NOT EXISTS events AS
      SELECT e.uuid,e.source,COALESCE(i.user_id,e.user_id) AS user_id,e.event,e.timestamp,e.properties,e.session_id
      FROM ws_events e LEFT JOIN ws_identity_map i ON e.user_id=i.distinct_id`)
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS experiment_facts(" +
        Object.entries(factColumns)
          .map(([k, v]) => k + " " + v)
          .join(",") +
        ",PRIMARY KEY(fact_id))",
    )
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_fact_time ON experiment_facts(occurred_at_ms)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_fact_unit ON experiment_facts(unit)")
    this.privacy = new WarehousePrivacy(this.db, this.kv)
    if (!this.table("experiment_facts"))
      this.kv.put(tableKey("experiment_facts"), {
        name: "experiment_facts",
        kind: "events",
        rows: this.countRows("experiment_facts"),
        columns: factColumns,
        updatedAt: 0,
      })
    if (!this.table("events"))
      this.kv.put(tableKey("events"), {
        name: "events",
        kind: "events",
        rows: this.countRows("events"),
        columns: events,
        updatedAt: 0,
      })
  }
  private list<T>(prefix: string): T[] {
    return Array.from(this.kv.list<T>({ prefix }), (entry) => entry[1])
  }
  private table(name: string) {
    return this.kv.get<TableInfo>(tableKey(name))
  }
  private query(name: string, version: number) {
    identifier(name)
    revision(version)
    const q = this.kv.get<StoredQuery>(queryKey(name, version))
    check(q, "Query version not found", 404)
    return q
  }
  private pins(plan: Plan) {
    const pins: Pins = {}
    for (const t of this.list<TableInfo>("table/")) {
      if (t.kind === "model" && plan.identifiers.has(t.name)) pins[t.name] = t.version!
    }
    return pins
  }
  private inputs(plan: Plan, pins: Pins) {
    return this.list<TableInfo>("table/")
      .filter((t) => plan.identifiers.has(t.name))
      .map((t) => (pins[t.name] ? modelKey(t.name, pins[t.name]) : tableKey(t.name)))
  }
  private health(inputs: string[], now: number) {
    let stale = false,
      dataAt = now
    const seen = new Set<string>()
    let projectedInput = false
    const visit = (key: string, direct: boolean) => {
      const t = this.kv.get<
        TableInfo & { inputs?: string[]; dataAt?: number; revisions?: Record<string, number> }
      >(key)
      if (!t) {
        stale = true
        return
      }
      if (t.kind === "events") projectedInput = true
      if (t.inputs?.some((input) => t.revisions?.[input] !== this.revision(input))) stale = true
      if (direct) dataAt = Math.min(dataAt, t.dataAt ?? t.updatedAt)
      if (seen.has(key)) return
      seen.add(key)
      const sync = this.kv.get<Sync>("sync/" + t.name)
      if (
        sync?.error ||
        t.error ||
        (sync && (!sync.lastSuccess || now - sync.lastSuccess > interval(sync.everyMinutes + 2))) ||
        (t.everyMinutes && now - t.updatedAt > interval(t.everyMinutes + 2))
      )
        stale = true
      if (t.name === "events" && this.kv.get("linked")) visit(tableKey("identities"), direct)
      for (const dep of t.inputs ?? []) visit(dep, false)
    }
    inputs.forEach((i) => visit(i, true))
    return { stale, dataAt, projected: projectedInput ? (this.kv.get<number>("projected") ?? 0) : undefined }
  }
  private revision(input: string) {
    return this.kv.get<number>("revision/" + input) ?? 0
  }
  private bump(name: string) {
    this.invalidate(tableKey(name))
  }
  private invalidate(input: string) {
    this.kv.put("revision/" + input, this.revision(input) + 1)
    for (const [key, entry] of this.cache) if (entry.inputs.includes(input)) this.cache.delete(key)
  }
  private catalog(admin: boolean, sources: Source[], actor?: Actor): StudioCatalog {
    const dashboards = this.boards.list(actor)
    if (!admin)
      return {
        admin,
        dashboards,
        metrics: [],
        sources: [],
        tables: [],
        queries: [],
      }
    return {
      admin,
      dashboards,
      cohorts: this.list<PublishedMetric>("metric/")
        .map((m) => "members_" + m.key + "@" + m.revision)
        .filter((ref) => {
          const [name, v] = ref.split("@")
          return !this.query(name, Number(v)).spec.engine
        }),
      lake: this.lakeConfig ? this.lake.info(this.lakeConfig) : [],
      iceberg: this.lakeConfig ? icebergTables(this.lakeConfig.datasets) : undefined,
      lakeReports: Object.entries(this.lakeConfig?.reports ?? {}).map(([name, { sql, params }]) => ({
        name,
        params,
        sql,
        title: name,
        ttlSeconds: 60,
        chart: "table",
        engine: "basin",
      })),
      metrics: this.list<PublishedMetric>("metric/").sort((a, b) => b.revision - a.revision),
      tables: this.list<TableInfo>("table/"),
      sources: sources.map((source) => ({
        ...source,
        error: this.kv.get<Sync>("sync/" + source.name)?.error,
      })),
      queries: this.list<StoredQuery>("query/")
        .map(({ spec, version, createdAt }) => ({ ...spec, version, createdAt }))
        .sort((a, b) => b.createdAt - a.createdAt),
    }
  }
  private countRows(name: string) {
    identifier(name)
    const table = name === "events" ? "ws_events" : name
    return this.db.exec<{ n: number }>('SELECT count(*) AS n FROM "' + table + '"').one().n
  }
  // The existing catalog is the counter store. One update per affected table
  // commits alongside the actual SQL changes and the projection checkpoint.
  private adjustRows(name: string, delta: number, now?: number) {
    const table = this.table(name)!
    const rows = table.rows + delta
    this.kv.put(tableKey(name), {
      ...table,
      rows: rows < 0 ? this.countRows(name) : rows,
      updatedAt: now ?? table.updatedAt,
    })
    // Replacements and identity links can change results with zero net rows.
    this.bump(name)
  }
  private reconcileCounts(now: number) {
    if (now - (this.kv.get<number>("countAudit") ?? 0) < interval(7 * 24 * 60)) return
    this.store.transactionSync(() => {
      for (const name of ["events", "experiment_facts"]) {
        const table = this.table(name)!
        const rows = this.countRows(name)
        if (rows !== table.rows) this.kv.put(tableKey(name), { ...table, rows })
      }
      this.kv.put("countAudit", now)
    })
  }
  private project(entries: Entry[], now: number) {
    let addedFacts = 0,
      addedEvents = 0
    let hasFacts = false,
      hasEvents = false
    const denied = this.privacy.denied()
    for (const row of entries) {
      if (denied("distinct_id" in row ? row.distinct_id : null, row.subject)) continue
      if ("fact_id" in row) {
        if (row.occurred_at_ms >= now - horizon) {
          addedFacts += changedRows(
            this.db,
            "INSERT OR IGNORE INTO experiment_facts VALUES (" +
              Object.keys(factColumns)
                .map(() => "?")
                .join(",") +
              ")",
            ...Object.keys(factColumns).map((k) => row[k as keyof Fact]),
          )
          if (row.subject)
            this.db.exec("INSERT OR IGNORE INTO ws_fact_owner VALUES(?,?)", row.fact_id, row.subject)
          hasFacts = true
        }
        continue
      }
      if (row.timestamp < now - horizon) continue
      hasEvents = true
      const { $set, $set_once, $unset, ...properties } = row.properties
      // A raw mutation is never relationship evidence. Only the folded
      // identity table can supply a link.
      if (row.event === "$identify" || row.event === "$create_alias")
        for (const key of ["$anon_distinct_id", "anon_distinct_id", "$alias", "alias"]) delete properties[key]
      const session = properties.$session_id
      addedEvents += changedRows(
        this.db,
        "INSERT OR IGNORE INTO ws_events VALUES (?,?,?,?,?,?,?)",
        row.uuid,
        row.source,
        row.distinct_id,
        row.event,
        row.timestamp,
        JSON.stringify(properties),
        typeof session === "string" ? session : null,
      )
    }
    const dropped = changedRows(this.db, "DELETE FROM experiment_facts WHERE occurred_at_ms<?", now - horizon)
    if (hasFacts || dropped) this.adjustRows("experiment_facts", addedFacts - dropped, now)
    const removed = changedRows(this.db, "DELETE FROM ws_events WHERE timestamp<?", now - horizon)
    if (hasEvents || removed) this.adjustRows("events", addedEvents - removed, now)
    return { ok: true }
  }
  private replace(name: string, columns: Columns, rows: Row[], now: number, source?: Source) {
    identifier(name)
    const cols = snapshot(columns, rows)
    const prior = this.table(name)
    if (source?.kind.startsWith("lake-")) {
      const denied = this.privacy.denied()
      rows = rows.filter((r) => !denied(r.user_id, r.subject) && !denied(r.distinct_id))
    }
    if (name === "events") {
      check(source?.kind === "lake-events", "The events table is managed by capture")
      // SQLite REPLACE reports one change even on an overwrite. Only a
      // successful first insert contributes to the count.
      let added = 0
      for (const row of rows) {
        if (typeof row.timestamp !== "number" || row.timestamp < now - horizon) continue
        const values = Object.keys(events).map((k) => row[k])
        if (
          changedRows(
            this.db,
            "INSERT INTO ws_events VALUES (?,?,?,?,?,?,?) ON CONFLICT(source,uuid) DO NOTHING",
            ...values,
          )
        ) {
          added++
        } else {
          this.db.exec(
            `UPDATE ws_events SET user_id=?3,event=?4,timestamp=?5,properties=?6,session_id=?7
             WHERE source=?2 AND uuid=?1
             AND (user_id,event,timestamp,properties,session_id) IS NOT (?3,?4,?5,?6,?7)`,
            ...values,
          )
        }
      }
      this.adjustRows("events", added, now)
      return { ok: true }
    }
    const kind = source ? "source" : "import"
    check(!prior || prior.kind === kind, "Table name already in use", 409)
    check(
      !prior ||
        (cols.length === Object.keys(prior.columns).length &&
          cols.every((c) => columns[c] === prior.columns[c])),
      "Column changes require a new table name",
      409,
    )
    if (!prior)
      this.db.exec(
        'CREATE TABLE "' + name + '" (' + cols.map((c) => '"' + c + '" ' + columns[c]).join(",") + ")",
      )
    else this.db.exec('DELETE FROM "' + name + '"')
    const insert =
      'INSERT INTO "' +
      name +
      '" (' +
      cols.map((c) => '"' + c + '"').join(",") +
      ") VALUES (" +
      cols.map(() => "?").join(",") +
      ")"
    for (const row of rows) this.db.exec(insert, ...cols.map((c) => row[c]))
    if (name === "identities" && source?.kind === "lake-identities") {
      // A missing row never revokes a link. The erasure path explicitly removes it.
      this.db.exec(
        "INSERT OR REPLACE INTO ws_identity_map SELECT distinct_id,user_id FROM identities WHERE distinct_id<>user_id",
      )
      this.invalidate(tableKey("events"))
      this.kv.put("linked", true)
    }
    this.kv.put(tableKey(name), {
      name,
      kind,
      columns,
      rows: rows.length,
      updatedAt: now,
      everyMinutes: source?.everyMinutes,
    })
    this.invalidate(tableKey(name))
    return { ok: true }
  }
  private materialize(model: Model, now: number) {
    const physicalName = physical(model.name, model.version)
    const state = this.health(model.inputs, now)
    check(!state.stale, "Wait for upstream sources and models to refresh", 409)
    const { sql, bindings } = select(sqlPlan(model.sql, {}), model.pins, {}, 10001)
    this.db.exec('DROP TABLE IF EXISTS "' + physicalName + '"')
    this.db.exec('CREATE TABLE "' + physicalName + '" AS ' + sql, ...bindings)
    const rows = Number(this.db.exec('SELECT count(*) AS n FROM "' + physicalName + '"').one().n)
    check(rows <= 10000, "Model exceeds 10,000 rows. Narrow its source or group the data.", 413)
    const columns: Columns = {}
    for (const col of this.db.exec('PRAGMA table_info("' + physicalName + '")')) {
      identifier(col.name)
      columns[col.name] =
        col.type === "INT" || col.type === "INTEGER"
          ? "INTEGER"
          : col.type === "REAL" || col.type === "NUM"
            ? "REAL"
            : "TEXT"
    }
    check(Object.keys(columns).length <= 40, "Select at most 40 columns")
    const revisions = Object.fromEntries(model.inputs.map((i) => [i, this.revision(i)]))
    const updated = {
      ...model,
      revisions,
      columns,
      rows,
      updatedAt: now,
      dataAt: state.dataAt,
      error: undefined,
    }
    this.kv.put(modelKey(model.name, model.version), updated)
    if ((this.table(model.name)?.version ?? 0) <= model.version) this.kv.put(tableKey(model.name), updated)
    this.invalidate(modelKey(model.name, model.version))
    return { ok: true, version: model.version }
  }
  private publishModel(task: Extract<Task, { op: "model" }>, now: number) {
    const { name, sql, everyMinutes, expected } = task
    identifier(name)
    check(
      Number.isInteger(everyMinutes) && everyMinutes >= 5 && everyMinutes <= 1440,
      "Refresh every 5–1440 minutes",
    )
    const current = this.table(name)
    check(!current || current.kind === "model", "Table name already in use", 409)
    const version = next(current?.version, expected)
    const plan = sqlPlan(sql, {})
    const pins = this.pins(plan)
    check(!Object.hasOwn(pins, name), "A model cannot reference itself")
    const order = (this.kv.get<number>("sequence") ?? 0) + 1
    this.kv.put("sequence", order)
    return this.materialize(
      {
        name,
        kind: "model",
        version,
        sql,
        pins,
        order,
        inputs: this.inputs(plan, pins),
        dataAt: 0,
        everyMinutes,
        columns: {},
        rows: 0,
        updatedAt: 0,
      },
      now,
    )
  }
  private refresh(now: number, name?: string) {
    // An immutable model version only refers to earlier versions, so insertion
    // order is topological. Keep old definitions fresh for pinned endpoints.
    const models = this.list<Model>("model/").sort((a, b) => a.order - b.order)
    if (name !== undefined) {
      identifier(name)
      check(this.table(name)?.kind === "model", "Model not found", 404)
    }
    const failed = new Set<string>()
    for (const m of models) {
      if (
        name !== undefined
          ? m.name !== name || m.version !== this.table(name)?.version
          : now - m.updatedAt < interval(m.everyMinutes)
      )
        continue
      try {
        check(
          Object.entries(m.pins).every(([n, v]) => !failed.has(modelKey(n, v))),
          "Upstream refresh failed",
        )
        this.store.transactionSync(() => this.materialize(m, now))
      } catch (e) {
        failed.add(modelKey(m.name, m.version))
        const error = "Refresh failed. Serving the last successful snapshot."
        this.kv.put(modelKey(m.name, m.version), { ...m, error })
        if (this.table(m.name)?.version === m.version) this.kv.put(tableKey(m.name), { ...m, error })
        if (name !== undefined) throw e
      }
    }
    return { ok: !failed.size }
  }
  private run(
    q: StoredQuery,
    values: Values,
    refresh = false,
    cacheVariant?: unknown,
    allowStale = false,
  ): Effect.Effect<Result, StudioError, BasinSql> {
    const spec = q.spec
    if (spec.engine === "basin" || spec.engine === "iceberg") {
      const config = this.lakeConfig
      check(config, "Iceberg is not configured", 503)
      const onStale = allowStale ? () => this.enqueueWarm(q.spec.name, q.version, values) : undefined
      return this.lake
        .query(this.environment, config, spec, q.version, values, q.lakePin, refresh, {
          allowStale,
          onStale,
        })
        .pipe(
          Effect.tap(() => {
            if (!this.pendingWarm) return Effect.void
            this.pendingWarm = false
            return this.wake()
          }),
        )
    }
    return operation(() => this.runLocal(q, values, refresh, cacheVariant))
  }
  private pendingWarm = false
  private enqueueWarm(name: string, version: number, values: Values) {
    const key = "lake/warm/" + JSON.stringify([name, version, values])
    if (this.kv.get(key)) return
    const existing = Array.from(this.kv.list({ prefix: "lake/warm/" }))
    if (existing.length >= 32) return
    this.kv.put(key, { name, version, values })
    this.pendingWarm = true
  }
  private readonly drainWarm = Effect.fn("Warehouse.drainWarm")(
    { self: this },
    function* (env: string, config: LakeConfig) {
      this.pendingWarm = false
      const items = Array.from(
        this.kv.list<{ name: string; version: number; values: Values }>({ prefix: "lake/warm/" }),
      )
      for (const [key, item] of items.slice(0, 4)) {
        this.kv.delete(key)
        const q = yield* operation(() => this.query(item.name, item.version)).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        if (!q || (q.spec.engine !== "iceberg" && q.spec.engine !== "basin")) continue
        yield* this.lake
          .query(env, config, q.spec, q.version, item.values, q.lakePin, true)
          .pipe(Effect.ignore)
      }
      if (items.length > 4) yield* alarmCall(() => this.store.setAlarm(Date.now() + 1000))
    },
  )
  private readonly warmPinned = Effect.fn("Warehouse.warmPinned")({ self: this }, function* () {
    const config = this.lakeConfig
    if (!config) return { warmed: 0 }
    const candidates: { q: StoredQuery; values: Values }[] = []
    const seen = new Set<string>()
    for (const board of this.boards.list()) {
      if (board.archived || !board.pinned) continue
      for (const tile of board.tiles) {
        if (tile.kind !== "query" || tile.environment) continue
        let q: StoredQuery
        try {
          q = this.query(tile.name, tile.version)
        } catch {
          continue
        }
        if (
          (q.spec.engine !== "iceberg" && q.spec.engine !== "basin") ||
          q.spec.insight ||
          !q.spec.ttlSeconds
        )
          continue
        let values: Values
        try {
          values = controls(board, tile, {}).values
        } catch {
          continue
        }
        const id = JSON.stringify([q.spec.name, q.version, values])
        if (seen.has(id)) continue
        seen.add(id)
        if (this.lake.needsWarm(this.environment, config, q.spec, q.version, values, q.lakePin))
          candidates.push({ q, values })
      }
    }
    let warmed = 0
    for (const { q, values } of candidates.slice(0, 4)) {
      const ok = yield* this.lake
        .query(this.environment, config, q.spec, q.version, values, q.lakePin, true)
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      if (ok) warmed++
    }
    return { warmed }
  })
  private runLocal(q: StoredQuery, values: Values, refresh: boolean, cacheVariant?: unknown): Result {
    const spec = q.spec
    validateValues(spec.params, values)
    const key = JSON.stringify([
      spec.name,
      q.version,
      cacheVariant,
      Object.keys(spec.params).map((k) => values[k]),
    ])
    const cached = this.cache.get(key)
    const now = Date.now()
    if (!refresh && cached && now - cached.result.executedAt < spec.ttlSeconds * 1000)
      return { ...cached.result, cached: true, stale: this.health(cached.inputs, now).stale }
    const plan = definition(spec)
    const { sql, bindings } = select(plan, q.pins, values, maxRows + 1)
    const cursor = this.db.exec<Row>(sql, ...bindings)
    const columns = cursor.columnNames
    const rows: Row[] = []
    let truncated = false
    try {
      check(columns.length <= 64, "Return at most 64 columns")
      let bytes = 0
      for (const row of cursor) {
        if (rows.length === maxRows) {
          truncated = true
          break
        }
        for (const v of Object.values(row))
          check(v === null || typeof v === "string" || Number.isFinite(v), "Return JSON scalars only")
        bytes += byteLength(JSON.stringify(row))
        check(bytes <= 512 * 1024, "Result exceeds 512 KiB. Select fewer fields or rows.", 413)
        rows.push(row)
      }
    } finally {
      cursor.close()
    }
    const inputs = this.inputs(plan, q.pins)
    const { dataAt, stale, projected } = this.health(inputs, now)
    const result = {
      columns,
      rows,
      truncated,
      projected,
      executedAt: now,
      dataAt,
      stale,
      cached: false,
      version: q.version || undefined,
    }
    if (q.version && spec.ttlSeconds) {
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, { result, inputs })
    }
    return result
  }
  private defineMetric(metric: MetricSpec, expected: number, now: number) {
    const sql = membership(metric)
    const latest = "currentMetric/" + metric.key
    const revision = next(this.kv.get<number>(latest), expected)
    const queries = metricQueries({ key: metric.key, revision })
    const base = {
      title: metric.title,
      ttlSeconds: 0,
      params: {},
      ...(metric.kind === "sql" && metric.report
        ? { engine: "basin" as const, membershipReport: metric.report }
        : metric.kind === "sql" && metric.engine
          ? { engine: metric.engine }
          : {}),
    }
    this.save(
      { ...base, chart: "table", name: queries.members.name, title: metric.title + " · Members", sql },
      expected,
      now,
      true,
    )
    this.save(
      {
        ...base,
        chart: "number",
        name: queries.count.name,
        sql: "SELECT count(*) AS value FROM (" + sql + ") AS people",
      },
      expected,
      now,
      true,
    )
    const published: PublishedMetric = {
      ...metric,
      revision,
      createdAt: now,
      models: this.query(queries.members.name, revision).pins,
    }
    this.kv.put(latest, revision)
    this.kv.put(metricKey(metric.key, revision), published)
    return published
  }
  private save(query: QuerySpec, expected: number, now: number, generated = false) {
    if (!generated && /^(metric|members)_/.test(query.name)) {
      const metric = query.name.slice(query.name.indexOf("_") + 1)
      check(
        !this.kv.get("currentMetric/" + metric),
        "Publish a new metric revision to change this report",
        409,
      )
    }
    const plan = definition(query)
    const pins = query.engine ? {} : this.pins(plan)
    const lakePin = query.engine ? this.lake.pin(this.lakeConfig, query) : undefined
    if (!lakePin) {
      const { sql } = select(plan, pins, {}, 0)
      this.db.exec(sql, ...plan.args.map(() => null)).toArray()
    }
    const key = "latest/" + query.name
    const version = next(this.kv.get<number>(key), expected)
    this.kv.put(key, version)
    this.kv.put(queryKey(query.name, version), { spec: query, pins, lakePin, version, createdAt: now })
    return { ok: true, version }
  }
  private report({ name, version, values, effective, refresh, point }: Report, allowStale = false) {
    const q = this.query(name, version)
    const insight = q.spec.insight
    if (!insight) {
      check(!point, "Point inspection requires a visual report")
      const ignored = Object.keys(effective)
      return this.run(q, values, refresh, undefined, allowStale).pipe(
        Effect.map((result) => ({ ...result, ignored })),
      )
    }
    const { cohort, filters, ...overrides } = effective
    const visual = {
      ...insight,
      ...overrides,
      ...(overrides.days ? { allHistory: false } : {}),
      dashboardFilters: [...(insight.dashboardFilters ?? []), ...(filters ?? [])],
    }
    const pins = { ...q.pins }
    let membership: string | undefined
    if (cohort) {
      const [member, v] = cohort.split("@")
      check(
        member.startsWith("members_") && this.kv.get(metricKey(member.slice(8), Number(v))),
        "Choose a published metric cohort",
      )
      const m = this.query(member, Number(v))
      check(!m.spec.engine && m.spec.sql, "Choose a local metric")
      for (const [key, revision] of Object.entries(m.pins)) {
        check(!pins[key] || pins[key] === revision, "Cohort and report pin different model revisions")
        pins[key] = revision
      }
      membership = m.spec.sql
    }
    if (!point && !membership)
      return this.run(
        { ...q, spec: { ...q.spec, insight: visual, sql: undefined } },
        values,
        refresh,
        effective,
      )
    let sql: string
    try {
      sql = point
        ? compileDrill(visual, point.label, point.series, membership)
        : compileInsight(visual, membership)
    } catch (e) {
      throw new StudioError(e instanceof Error ? e.message : "Invalid filters")
    }
    return this.run({ ...q, pins, spec: { ...q.spec, insight: undefined, sql } }, values, refresh, [
      effective,
      point,
    ])
  }
  private tile(t: TileRequest, actor?: Actor, point?: Point) {
    revision(t.version)
    const board = this.boards.read(t.dashboard, actor, t.version)
    check(!board.archived, "Dashboard archived", 409)
    const tile = board.tiles[t.index]
    check(
      Number.isInteger(t.index) && tile && tile.kind !== "text" && tile.kind !== "image",
      "Invalid report tile",
    )
    const { values, effective } = controls(board, tile, t, actor)
    if (tile.kind === "experiments") {
      check(!point, "Select a visual report")
      const { days, asOf, ...other } = effective
      const end = asOf ?? Date.now()
      const start = days ? end - days * 86400000 : 0
      const sql =
        "SELECT experiment, sum(kind='exposure') AS exposures, sum(kind='outcome') AS outcomes, max(occurred_at_ms) AS last_activity FROM experiment_facts WHERE experiment IS NOT NULL AND occurred_at_ms BETWEEN :start AND :end GROUP BY experiment ORDER BY last_activity DESC"
      const spec: QuerySpec = {
        name: "experiments",
        title: "Experiments",
        chart: "table",
        params: { start: "number", end: "number" },
        sql,
        ttlSeconds: 0,
      }
      return this.run({ spec, version: 0, pins: {}, createdAt: 0 }, { start, end }, true).pipe(
        Effect.map((result) => ({ ...result, ignored: Object.keys(other) })),
      )
    }
    const report = {
      name: tile.name,
      version: tile.version,
      values,
      effective,
      refresh: t.refresh === true && admin(actor),
      point,
    }
    if (tile.environment) return Effect.succeed({ remoteEnvironment: tile.environment, report })
    return this.report(report, true)
  }
  private erase(t: Erase, now: number) {
    this.lake.clearCache("ingestion")
    if (this.lakeConfig && t.scope !== "operational") this.lake.invalidate(this.lakeConfig)
    const affected = this.privacy.purge(t)
    this.cache.clear()
    const invalid = new Set<string>()
    for (const [name, removed] of affected) {
      this.adjustRows(name, -removed)
      invalid.add(tableKey(name))
    }
    // A stale model is still directly queryable. Remove all affected snapshots
    // before refreshing, including historical revisions and downstream models.
    for (const m of this.list<Model>("model/").sort((a, b) => a.order - b.order)) {
      if (!m.inputs.some((input) => invalid.has(input))) continue
      this.db.exec('DELETE FROM "' + physical(m.name, m.version) + '"')
      const key = modelKey(m.name, m.version)
      invalid.add(key)
      this.invalidate(key)
      const pending = { ...m, rows: 0, updatedAt: 0, dataAt: 0, error: "Awaiting refresh after erasure" }
      this.kv.put(key, pending)
      if (this.table(m.name)?.version === m.version) this.kv.put(tableKey(m.name), pending)
    }
    if (invalid.size > affected.size) this.refresh(now)
    return { ok: true }
  }
  private prepareChange(change: StudioChange, actor: Actor) {
    check(change?.op === "dashboard" || change?.op === "save", "Choose a query or dashboard")
    const { expected } = change
    check(Number.isSafeInteger(expected) && expected >= 0, "Supply an expected revision")
    if (change.op === "dashboard") {
      const { board, current } = this.boards.prepare(change.dashboard, expected, actor)
      check(
        !board.tiles.some((t) => t.environment) && !current?.tiles.some((t) => t.environment),
        "Use local reports for reviewed changes",
      )
      // Reviewed editing has no authority to grant access.
      board.access = current?.access ?? (current ? "team" : "private")
      board.viewers = current?.viewers ?? []
      board.editors = current?.editors ?? []
      return {
        before: current,
        change: { op: "dashboard" as const, dashboard: board, expected },
        dependencies: {},
      }
    }
    const { query } = change
    check(
      !query.engine && !query.membershipReport && !/^(metric|members)_/.test(query.name),
      "Choose a local report",
    )
    const plan = definition(query)
    const pins = this.pins(plan)
    const { sql } = select(plan, pins, {}, 0)
    this.db.exec(sql, ...plan.args.map(() => null)).toArray()
    next(this.kv.get<number>("latest/" + query.name), expected)
    const before = expected ? this.query(query.name, expected).spec : undefined
    check(!before?.engine, "Choose a local report")
    return { before, change: { op: "save" as const, query, expected }, dependencies: pins }
  }
  private dispatchSync(t: Task, now: number) {
    switch (t.op) {
      case "erase":
        return this.erase(t, now)
      case "clearLakeCache":
        this.lake.clearCache("ingestion")
        this.cache.clear()
        return { ok: true }
      case "catalog":
        return this.catalog(t.admin, t.sources, t.actor)
      case "project":
        if (t.through !== undefined)
          this.kv.put("projected", Math.max(t.through, this.kv.get<number>("projected") ?? 0))
        return this.project(t.entries, now)
      case "begin": {
        const key = "sync/" + t.source.name
        const previous = this.kv.get<Sync>(key)
        if (
          previous &&
          now - previous.started < (t.manual ? (previous.token ? 30000 : 0) : interval(t.source.everyMinutes))
        )
          return { token: null }
        const token = crypto.randomUUID()
        this.kv.put(key, { ...previous, token, started: now, everyMinutes: t.source.everyMinutes })
        return { token }
      }
      case "failed":
      case "replace": {
        const key = "sync/" + t.source.name
        const state = this.kv.get<Sync>(key)
        check(state && t.token === state.token, "Source sync superseded", 409)
        if (t.op === "replace") this.replace(t.source.name, t.columns, t.rows, now, t.source)
        this.kv.put(key, {
          ...state,
          started: now,
          token: "",
          lastSuccess: t.op === "failed" ? state.lastSuccess : now,
          error: t.op === "failed" ? t.error : undefined,
        })
        return { ok: true }
      }
      case "import":
        return this.replace(t.name, t.columns, t.rows, now)
      case "model":
        return this.publishModel(t, now)
      case "verifyMetrics":
        return verifyPins(this.kv, t.pins)
      case "defineMetric":
        return this.defineMetric(t.metric, t.expected, now)
      case "save":
        return this.save(t.query, t.expected, now)
      case "dashboard":
        return this.boards.save(t.dashboard, t.expected, t.actor, t.remote)
      case "dashboardArchive":
        check(
          Array.isArray(t.boards) && t.boards.length > 0 && t.boards.length <= 100,
          "Choose up to 100 dashboards",
        )
        return { archived: t.boards.map((b) => this.boards.restore(b.name, b.expected, undefined, t.actor)) }
      case "studioPropose":
      case "studioReviews":
      case "studioProposal":
      case "studioReview":
      case "studioApply": {
        const actor = t.actor
        check(actor, "Sign in to review changes", 403)
        return review(
          this.kv,
          this.environment,
          actor,
          t,
          now,
          (change) => this.prepareChange(change, actor),
          (change) =>
            change.op === "dashboard"
              ? this.boards.save(change.dashboard, change.expected, actor)
              : this.save(change.query, change.expected, now),
        )
      }
      case "dashboardHistory":
        return this.boards.history(t.name, t.actor)
      case "dashboardDelete":
        return this.boards.restore(t.name, t.expected, undefined, t.actor)
      case "dashboardRestore":
        revision(t.version)
        return this.boards.restore(t.name, t.expected, t.version, t.actor)
      case "dashboardShare":
        check(t.shareDigest, "Missing share key")
        return this.boards.share(t.name, t.expected, t.actor, {
          key: t.shareDigest,
          password: t.password,
          expiresAt: t.expiresAt,
        })
      case "dashboardUnshare":
        return this.boards.share(t.name, t.expected, t.actor)
      case "remoteSpec":
        return this.query(t.name, t.version).spec
      case "key":
        this.query(t.name, t.version)
        return { ok: true }
      case "metric": {
        const { insight } = this.query(t.name, t.version).spec
        check(
          isEventMetric(insight),
          "Only unfiltered single-event people trends map to binary experiment rules",
        )
        return { ref: t.name + "_v" + t.version, rule: { event: insight.events[0], source: "either" } }
      }
      default:
        throw new StudioError("Unknown operation")
    }
  }
  // Resolve all checks and pins together before starting any external read.
  // The synchronous dispatcher can never return a pending Effect to transactionSync.
  private dispatch(t: Task, now: number): Effect.Effect<unknown, StudioError, BasinSql> {
    switch (t.op) {
      case "shared": {
        const board = this.boards.shared(t.key, t.password)
        return t.index === undefined
          ? Effect.succeed(this.boards.publicView(board))
          : this.tile({ dashboard: board.name, version: board.version, index: t.index })
      }
      case "remoteReport":
        return this.report(t.report)
      case "preview": {
        const plan = definition(t.query)
        const pins = t.query.engine ? {} : this.pins(plan)
        return this.run({ spec: t.query, pins, createdAt: now, version: 0 }, t.values, true)
      }
      case "tile":
        return this.tile(t, t.actor)
      case "drill":
        return this.tile(t, t.actor, { label: t.label, series: t.series })
      case "freeze":
      case "run":
        return this.run(this.query(t.name, t.version), t.values, t.op === "freeze" || t.refresh === true)
      case "syncLake":
      case "lakeTick": {
        const config = this.lakeConfig
        check(config, "Iceberg is not configured", 503)
        return this.lake
          .step(
            this.environment,
            config,
            t.name,
            t.op === "syncLake",
            t.op === "syncLake" && t.reset === true,
          )
          .pipe(
            Effect.tap((status) => (status === "staging" ? this.wake() : Effect.void)),
            Effect.map((status) => ({ status })),
          )
      }
      case "warmLake":
        return this.warmPinned()
      case "tick":
      case "refresh":
        return operation(() => {
          if (t.op === "tick") this.reconcileCounts(now)
          return this.refresh(now, t.op === "refresh" ? t.name : undefined)
        })
      default:
        return operation(() => this.store.transactionSync(() => this.dispatchSync(t, now)))
    }
  }

  private readonly wake = Effect.fn("Warehouse.wake")({ self: this }, function* () {
    yield* operation(() => this.kv.put("lake/environment", this.environment))
    if ((yield* alarmCall(() => this.store.getAlarm())) === null)
      yield* alarmCall(() => this.store.setAlarm(Date.now() + 1000))
  })

  // Provide the request's service binding at the two Durable Object boundaries.
  private execute<A, E>(program: Effect.Effect<A, E, BasinSql>) {
    return Effect.runPromise(
      program.pipe(Effect.provide(basinLayer(this.bindings.BASIN_SQL, this.bindings.WAREHOUSE))),
    )
  }

  // Continue large jobs independently of the one-minute discovery cron. A
  // verification pass stays on cron to avoid busy-polling an Iceberg commit.
  alarm() {
    return this.execute(
      Effect.gen({ self: this }, function* () {
        const env = this.kv.get<string>("lake/environment")
        if (!env) return
        const config = yield* operation(() => lakes(this.bindings.WAYSTONE_LAKE).get(env))
        if (!config) return
        yield* this.drainWarm(env, config)
        for (const info of this.lake.info(config)) {
          if (info.status !== "staging") continue
          yield* this.lake.step(env, config, info.name).pipe(
            Effect.flatMap((status) =>
              status === "staging" ? alarmCall(() => this.store.setAlarm(Date.now() + 1000)) : Effect.void,
            ),
            // On failure the job remains checkpointed. The next cron retries.
            Effect.ignore,
          )
        }
      }),
    )
  }

  fetch(request: Request) {
    return this.execute(
      Effect.gen({ self: this }, function* () {
        const task = yield* Effect.tryPromise({ try: () => request.json<Task>(), catch: warehouseError })
        const action = yield* operation(() => {
          const now = Date.now()
          const env = request.headers.get("x-waystone-project") ?? ""
          if (env && !this.environment) {
            this.lakeConfig = lakes(this.bindings.WAYSTONE_LAKE).get(env)
            this.environment = env
          }
          if (env) check(this.environment === env, "Invalid warehouse route", 403)
          return this.dispatch(task, now)
        })
        const result = yield* action
        const db = this.bindings.DB
        if (
          db &&
          this.environment &&
          [
            "model",
            "tick",
            "dashboard",
            "dashboardArchive",
            "dashboardDelete",
            "dashboardRestore",
            "studioApply",
          ].includes(task.op)
        ) {
          const models = this.list<Model>("model/")
          const next = models.length
            ? Math.min(...models.map((m) => m.updatedAt + interval(m.everyMinutes)))
            : null
          const pinned = this.boards.list().some((board) => board.pinned && !board.archived)
          yield* Effect.tryPromise({
            try: () =>
              db
                .prepare("INSERT OR REPLACE INTO studio_demand(env,next_model,pinned) VALUES(?,?,?)")
                .bind(this.environment, next, Number(pinned))
                .run(),
            catch: warehouseError,
          })
        }
        return yield* operation(() => Response.json(result))
      }).pipe(
        Effect.catchDefect((defect) => Effect.fail(warehouseError(defect))),
        Effect.catch((error) =>
          Effect.succeed(Response.json({ error: error.message }, { status: error.status })),
        ),
      ),
    )
  }
}
