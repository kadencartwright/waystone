import { scheduledDatasets } from "./listenerRun.js"
import { Lake, lakes, type LakeEnv, type LakeConfig } from "./lake.js"
import { changedRows, WarehousePrivacy, type Erase } from "./warehousePrivacy.js"
import { metricQueries, type MetricSpec, type PublishedMetric } from "../core/metrics.js"
import { membership, metricKey, verifyPins, type Pin } from "./metrics.js"
import type { CaptureRow, Fact } from "../../../../packages/protocol/index.js"
import type {
  Columns,
  Dashboard,
  QuerySpec,
  Result,
  Row,
  StudioAction,
  StudioCatalog,
  TableInfo,
  Values,
  Versioned,
} from "../core/studio.js"
import {
  byteLength,
  chart,
  check,
  definition,
  identifier,
  object,
  physical,
  revision,
  select,
  snapshot,
  sqlPlan,
  StudioError,
  title,
  validateValues,
  type Pins,
  type Plan,
} from "./studioSql.js"

type Entry = CaptureRow | Fact | { confirmedLink: string; distinct_id: string; subject: string }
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
export type Task =
  | Erase
  | StudioAction
  | { op: "lakeTick"; name: string }
  | { op: "verifyMetrics"; pins: Pin[] }
  | { op: "catalog"; admin: boolean; sources: Source[] }
  | { op: "project"; entries: Entry[]; through?: number }
  | { op: "tick" }
  | { op: "begin"; source: Source; manual: boolean }
  | { op: "replace"; source: Source; token: string; columns: Columns; rows: Row[] }
  | { op: "failed"; source: Source; token: string; error: string }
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
const dashboardKey = (name: string) => "dashboard/" + name
function next(version: number | undefined, expected: number) {
  check((version ?? 0) === expected, "Definition changed. Reload and retry.", 409)
  return expected + 1
}

// One SQLite Durable Object per environment. All mutations below are synchronous
// transactions. Control-plane state, credentials and source URLs never enter SQL.
export class Warehouse {
  private store: DurableObjectStorage
  private db: SqlStorage
  private privacy: WarehousePrivacy
  private kv: SyncKvStorage
  private cache = new Map<string, { result: Result; inputs: string[] }>()
  private lake: Lake
  private lakeConfig?: LakeConfig
  private environment = ""
  constructor(
    state: DurableObjectState,
    private bindings: LakeEnv,
  ) {
    this.lake = new Lake(state.storage.kv, bindings)
    this.store = state.storage
    this.db = this.store.sql
    this.kv = this.store.kv
    this.db.exec(`CREATE TABLE IF NOT EXISTS ws_events(
      uuid TEXT NOT NULL, source TEXT NOT NULL, user_id TEXT NOT NULL, event TEXT NOT NULL,
      timestamp INTEGER NOT NULL, properties TEXT NOT NULL CHECK(json_valid(properties)), session_id TEXT,
      PRIMARY KEY(source, uuid))`)
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_event_time ON ws_events(event,timestamp,user_id)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_time ON ws_events(timestamp)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_user ON ws_events(user_id)")
    // Use the ingestion journal's accepted identity snapshot when available.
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
  private catalog(admin: boolean, sources: Source[]): StudioCatalog {
    const dashboards = this.list<Dashboard & Versioned>("dashboard/")
    if (!admin)
      return {
        admin,
        dashboards: dashboards.map((d) => ({ ...d, tiles: d.tiles.map((t) => ({ ...t, values: {} })) })),
        metrics: [],
        sources: [],
        tables: [],
        queries: [],
      }
    return {
      admin,
      dashboards,
      lake: this.lakeConfig ? this.lake.info(this.lakeConfig) : [],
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
      if ("confirmedLink" in row) {
        if (!denied(row.confirmedLink)) {
          this.db.exec(
            "INSERT OR REPLACE INTO ws_identity_map VALUES (?,?)",
            row.confirmedLink,
            row.distinct_id,
          )
          hasEvents = true
        }
        continue
      }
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
      // A raw mutation is never relationship evidence. Only a journal
      // acknowledgement or the trusted lake identity table can supply a link.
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
      // Journal-acknowledged links can be newer than the latest Iceberg snapshot.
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
  private run(q: StoredQuery, values: Values, refresh = false): Result | Promise<Result> {
    const spec = q.spec
    if (spec.engine === "basin") {
      const config = this.lakeConfig
      check(config, "Iceberg is not configured", 503)
      return this.lake.query(
        this.environment,
        config,
        spec,
        q.version,
        values,
        q.lakePin ?? this.lake.pin(config, spec),
        refresh,
      )
    }
    validateValues(spec.params, values)
    const key = JSON.stringify([spec.name, q.version, Object.keys(spec.params).map((k) => values[k])])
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
    const pins = query.engine === "basin" ? {} : this.pins(plan)
    const lakePin = query.engine === "basin" ? this.lake.pin(this.lakeConfig, query) : undefined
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
  private dashboard(d: Dashboard, expected: number, now: number) {
    check(object(d), "Provide a dashboard")
    identifier(d.name)
    title(d.title)
    check(Array.isArray(d.tiles) && d.tiles.length > 0 && d.tiles.length <= 24, "Choose 1–24 tiles")
    const tiles = d.tiles.map((t) => {
      const q = this.query(t.name, t.version)
      chart(t.chart)
      validateValues(q.spec.params, t.values)
      return { name: t.name, title: q.spec.title, version: t.version, chart: t.chart, values: t.values }
    })
    const key = dashboardKey(d.name)
    const version = next(this.kv.get<Dashboard & Versioned>(key)?.version, expected)
    this.kv.put(key, { name: d.name, title: d.title, tiles, version, createdAt: now })
    return { ok: true, version }
  }
  private erase(t: Erase, now: number) {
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
  private dispatch(t: Task, now: number) {
    switch (t.op) {
      case "erase":
        return this.erase(t, now)
      case "catalog":
        return this.catalog(t.admin, t.sources)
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
        return this.dashboard(t.dashboard, t.expected, now)
      case "preview":
        return this.run(
          { spec: t.query, pins: this.pins(definition(t.query)), createdAt: now, version: 0 },
          t.values,
          true,
        )
      case "tile": {
        identifier(t.dashboard)
        const d = this.kv.get<Dashboard & Versioned>(dashboardKey(t.dashboard))
        check(d && t.version === d.version, "Dashboard changed. Reload to see the current revision.", 409)
        const tile = d.tiles[t.index]
        check(Number.isInteger(t.index) && tile, "Invalid tile")
        return this.run(this.query(tile.name, tile.version), tile.values)
      }
      case "freeze":
      case "run":
        return this.run(this.query(t.name, t.version), t.values, t.op === "freeze" || t.refresh === true)
      case "key":
        this.query(t.name, t.version)
        return { ok: true }
      case "metric": {
        const { insight } = this.query(t.name, t.version).spec
        check(
          insight?.kind === "trend" &&
            (insight.source ?? "events") === "events" &&
            insight.measure !== "events" &&
            !insight.breakdown &&
            !insight.filters?.length,
          "Only unfiltered single-event people trends map to binary experiment rules",
        )
        return { ref: t.name + "_v" + t.version, rule: { event: insight.events[0], source: "either" } }
      }
      default:
        throw new StudioError("Unknown operation")
    }
  }
  // Continue large jobs independently of the one-minute discovery cron. A
  // verification pass stays on cron to avoid busy-polling an Iceberg commit.
  async alarm() {
    const env = this.kv.get<string>("lake/environment")
    if (!env) return
    const config = lakes(this.bindings.WAYSTONE_LAKE).get(env)
    if (!config) return
    const scheduled = new Set(scheduledDatasets(config))
    for (const info of this.lake.info(config)) {
      if (!scheduled.has(info.name) || info.status !== "staging") continue
      try {
        const status = await this.lake.step(env, config, info.name)
        if (status === "staging") await this.store.setAlarm(Date.now() + 1000)
      } catch {
        // On failure the job remains checkpointed. The next cron retries.
      }
    }
  }
  async fetch(request: Request) {
    try {
      const task = await request.json<Task>()
      const now = Date.now()
      const env = request.headers.get("x-waystone-project") ?? ""
      if (env && !this.environment) {
        this.lakeConfig = lakes(this.bindings.WAYSTONE_LAKE).get(env)
        this.environment = env
      }
      if (env) check(this.environment === env, "Invalid warehouse route", 403)
      if (task.op === "syncLake" || task.op === "lakeTick") {
        check(this.lakeConfig, "Iceberg is not configured", 503)
        const status = await this.lake.step(
          this.environment,
          this.lakeConfig,
          task.name,
          task.op === "syncLake",
          task.op === "syncLake" && task.reset === true,
        )
        if (status === "staging") {
          this.kv.put("lake/environment", this.environment)
          if ((await this.store.getAlarm()) === null) await this.store.setAlarm(Date.now() + 1000)
        }
        return Response.json({ status })
      }
      if (["preview", "run", "tile", "freeze"].includes(task.op))
        return Response.json(await this.dispatch(task, now))
      if (task.op === "tick") this.reconcileCounts(now)
      if (task.op === "tick" || task.op === "refresh")
        return Response.json(this.refresh(now, task.op === "refresh" ? task.name : undefined))
      return Response.json(this.store.transactionSync(() => this.dispatch(task, now)))
    } catch (e) {
      if (e instanceof StudioError) return Response.json({ error: e.message }, { status: e.status })
      const message = e instanceof Error ? e.message : ""
      const reason = /no such (?:column|table|function): [\w.]+|near "[\w.]+": syntax error/i.exec(message)
      return Response.json(
        { error: reason?.[0] ?? "Invalid SQL or warehouse operation. Check names, types and limits." },
        { status: 400 },
      )
    }
  }
}
