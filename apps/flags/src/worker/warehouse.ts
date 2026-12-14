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

type Source = StudioCatalog["sources"][number]
type StoredQuery = { spec: QuerySpec; pins: Pins } & Versioned
type Model = TableInfo & {
  inputs: string[]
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
  | StudioAction
  | { op: "catalog"; admin: boolean; sources: Source[] }
  | { op: "project"; entries: (CaptureRow | Fact)[] }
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
  private kv: SyncKvStorage
  private cache = new Map<string, { result: Result; inputs: string[] }>()
  constructor(state: DurableObjectState) {
    this.store = state.storage
    this.db = this.store.sql
    this.kv = this.store.kv
    this.db.exec(`CREATE TABLE IF NOT EXISTS ws_events(
      uuid TEXT NOT NULL, source TEXT NOT NULL, user_id TEXT NOT NULL, event TEXT NOT NULL,
      timestamp INTEGER NOT NULL, properties TEXT NOT NULL CHECK(json_valid(properties)), session_id TEXT,
      PRIMARY KEY(source, uuid))`)
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_event_time ON ws_events(event,timestamp,user_id)")
    this.db.exec("CREATE INDEX IF NOT EXISTS ws_time ON ws_events(timestamp)")
    // Use the ingestion journal's accepted identity snapshot when available.
    // A late link changes current reporting without changing recorded experiment units.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS ws_identity_map(distinct_id TEXT PRIMARY KEY,user_id TEXT NOT NULL)",
    )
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
    if (!this.table("experiment_facts"))
      this.kv.put(tableKey("experiment_facts"), {
        name: "experiment_facts",
        kind: "events",
        rows: 0,
        columns: factColumns,
        updatedAt: 0,
      })
    if (!this.table("events"))
      this.kv.put(tableKey("events"), {
        name: "events",
        kind: "events",
        rows: 0,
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
    const visit = (key: string, direct: boolean) => {
      const t = this.kv.get<TableInfo & { inputs?: string[]; dataAt?: number }>(key)
      if (!t) {
        stale = true
        return
      }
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
    return { stale, dataAt }
  }
  private invalidate(input: string) {
    for (const [key, entry] of this.cache) if (entry.inputs.includes(input)) this.cache.delete(key)
  }
  private catalog(admin: boolean, sources: Source[]): StudioCatalog {
    const dashboards = this.list<Dashboard & Versioned>("dashboard/")
    if (!admin)
      return {
        admin,
        dashboards: dashboards.map((d) => ({ ...d, tiles: d.tiles.map((t) => ({ ...t, values: {} })) })),
        sources: [],
        tables: [],
        queries: [],
      }
    return {
      admin,
      dashboards,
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
  private project(entries: (CaptureRow | Fact)[], now: number) {
    let hasFacts = false,
      hasEvents = false
    for (const row of entries) {
      if ("fact_id" in row) {
        if (row.occurred_at_ms >= now - horizon) {
          this.db.exec(
            "INSERT OR IGNORE INTO experiment_facts VALUES (" +
              Object.keys(factColumns)
                .map(() => "?")
                .join(",") +
              ")",
            ...Object.keys(factColumns).map((k) => row[k as keyof Fact]),
          )
          hasFacts = true
        }
        continue
      }
      if (row.timestamp < now - horizon) continue
      hasEvents = true
      const { $set, $set_once, $unset, ...properties } = row.properties
      const session = properties.$session_id
      this.db.exec(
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
    const dropped = this.db.exec(
      "DELETE FROM experiment_facts WHERE occurred_at_ms<?",
      now - horizon,
    ).rowsWritten
    if (hasFacts || dropped) {
      const rows = this.db.exec("SELECT count(*) AS n FROM experiment_facts").one().n
      this.kv.put(tableKey("experiment_facts"), {
        name: "experiment_facts",
        kind: "events",
        rows,
        columns: factColumns,
        updatedAt: now,
      })
      this.invalidate(tableKey("experiment_facts"))
    }
    const removed = this.db.exec("DELETE FROM ws_events WHERE timestamp<?", now - horizon).rowsWritten
    if (hasEvents || removed) this.setEvents(now)
    return { ok: true }
  }
  private setEvents(now: number) {
    const rows = this.db.exec("SELECT count(*) AS n FROM ws_events").one().n
    this.kv.put(tableKey("events"), { name: "events", kind: "events", columns: events, rows, updatedAt: now })
    this.invalidate(tableKey("events"))
  }
  private replace(name: string, columns: Columns, rows: Row[], now: number, source?: Source) {
    identifier(name)
    const cols = snapshot(columns, rows)
    const prior = this.table(name)
    if (name === "events") {
      check(source?.kind === "lake-events", "The events table is managed by capture")
      // Reconcile the overlapping lake window by producer and stable event ID.
      for (const row of rows)
        if (Number(row.timestamp) >= now - horizon)
          this.db.exec(
            "INSERT OR REPLACE INTO ws_events VALUES (?,?,?,?,?,?,?)",
            ...Object.keys(events).map((k) => row[k]),
          )
      this.setEvents(now)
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
      this.db.exec("DELETE FROM ws_identity_map")
      this.db.exec(
        "INSERT INTO ws_identity_map SELECT distinct_id,user_id FROM identities WHERE distinct_id<>user_id",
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
    const updated = { ...model, columns, rows, updatedAt: now, dataAt: state.dataAt, error: undefined }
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
  private run(q: StoredQuery, values: Values, refresh = false): Result {
    const spec = q.spec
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
    const { dataAt, stale } = this.health(inputs, now)
    const result = {
      columns,
      rows,
      truncated,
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
  private save(query: QuerySpec, expected: number, now: number) {
    const plan = definition(query)
    const pins = this.pins(plan)
    const { sql } = select(plan, pins, {}, 0)
    this.db.exec(sql, ...plan.args.map(() => null)).toArray()
    const key = "latest/" + query.name
    const version = next(this.kv.get<number>(key), expected)
    this.kv.put(key, version)
    this.kv.put(queryKey(query.name, version), { spec: query, pins, version, createdAt: now })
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
  private dispatch(t: Task, now: number) {
    switch (t.op) {
      case "catalog":
        return this.catalog(t.admin, t.sources)
      case "project":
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
  async fetch(request: Request) {
    try {
      const task = await request.json<Task>()
      const now = Date.now()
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
