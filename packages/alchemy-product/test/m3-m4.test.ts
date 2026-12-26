import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { Database } from "bun:sqlite"
import { it } from "@alchemy.run/test"
import * as E from "effect/Effect"
import * as S from "effect/Schema"
import * as Domain from "@alchemy.run/domain"
import { Vault, VaultTest } from "@alchemy.run/domain/Vault"
import { Insight } from "../src/Insights.ts"
import {
  WarehouseSource,
  WarehouseModel,
  QueryCache,
  AnalyticsEndpoint,
  DashboardEmbed,
} from "../src/Warehouse.ts"
import { InsightAlert, DashboardDigest, Transport, type DeliveryState } from "../src/Delivery.ts"
import { Subject, type ErasureStage, recordConsent, permitted } from "../src/Privacy.ts"
import { AnalyticsMcp, checkToolSchemaDrift } from "../src/Mcp.ts"
import { ProductConsole } from "../src/Console/index.ts"
import { DashboardEmbedView, renderTrendSvg, renderFunnelSvg } from "../src/Charts/index.ts"

it("runs local Basin and SQLite over Chicago DST, missing properties, and matching drills", () => {
  const db = new Database(":memory:")
  db.exec("CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT)")
  const rows = [
    ["d", "start", "2026-11-01T06:30Z", "{}"],
    ["e", "start", "2026-11-01T07:30Z", "{}"],
    ["f", "start", "2026-11-02T05:59Z", "{}"],
    ["g", "start", "2026-11-02T06:00Z", "{}"],
    ["a", "start", "2026-03-08T05:59Z", "{}"],
    ["a", "end", "2026-03-08T06:01Z", "{}"],
    ["b", "start", "2026-03-09T04:59Z", '{"plan":"pro"}'],
    ["b", "end", "2026-03-09T05:01Z", "{}"],
    ["c", "start", "2026-03-09T05:00Z", "{}"],
  ].map(([user_id, event, time, properties]) => ({ user_id, event, timestamp: Date.parse(time), properties }))
  for (const row of rows) db.run("INSERT INTO events VALUES(?,?,?,?)", Object.values(row))
  const base = {
    days: 3,
    timezone: "America/Chicago" as const,
    asOf: Date.parse("2026-03-09T12:00Z"),
    breakdown: "plan",
    filters: [{ property: "hidden", op: "neq" as const, value: "yes" }],
  }
  const sql: string[] = [],
    expected: unknown[] = []
  for (const kind of ["trend", "funnel", "paths", "stickiness", "lifecycle", "retention"] as const) {
    const spec = Insight.define({
      ...base,
      kind,
      events: ["funnel", "paths", "retention"].includes(kind) ? ["start", "end"] : ["start"],
    })
    const local = Insight.compile(spec, "sqlite"),
      basin = Insight.compile(spec, "basin")
    const result = db.query(local.sql).all() as { label: string; series: string; value: number }[]
    if (kind === "trend")
      assert.deepEqual(
        result.filter((r) => r.value).map((r) => r.label),
        ["2026-03-07", "2026-03-08", "2026-03-09"],
      )
    if (kind === "funnel")
      assert.equal(
        result.filter((r) => r.label === "end").reduce((a, r) => a + r.value, 0),
        2,
      )
    sql.push(basin.sql)
    expected.push(result)
    if (kind === "trend" || kind === "funnel") {
      const point = result.find((r) => r.value && r.series === "(missing)")!
      const members = db.query(local.drill(point.label, point.series)).all()
      assert.equal(members.length, point.value)
      expected.push(members)
      sql.push(basin.drill(point.label, point.series))
    }
  }
  const weekly = Insight.define({
    ...base,
    kind: "trend",
    events: ["start", "end"],
    compare: true,
    interval: "week",
  })
  sql.push(Insight.compile(weekly, "basin").sql)
  expected.push(db.query(Insight.compile(weekly, "sqlite").sql).all())
  const fall = Insight.define({
    ...base,
    kind: "trend",
    events: ["start"],
    days: 2,
    asOf: Date.parse("2026-11-02T12:00Z"),
  })
  const fallRows = db.query(Insight.compile(fall, "sqlite").sql).all() as { value: number }[]
  assert.deepEqual(
    fallRows.map((row) => row.value),
    [3, 1],
  )
  sql.push(Insight.compile(fall, "basin").sql)
  expected.push(fallRows)
  db.close()
  const script = new URL("../node_modules/@alchemy.run/cloudflare/scripts/local-basin.py", import.meta.url)
    .pathname
  const actual = execFileSync(
    "uv",
    [
      "run",
      "--offline",
      "--no-project",
      "--python",
      "3.12",
      "--with",
      "pyiceberg[pyarrow,sql-sqlite]==0.12.0",
      "--with",
      "pyarrow==26.0.1",
      "--with",
      "datafusion==55.0.0",
      "python",
      "-c",
      `
import sys,json,runpy
b=runpy.run_path(sys.argv[1])
rows,queries=json.load(sys.stdin)
ctx=b['SessionContext']()
ctx.register_record_batches('events',[[b['pa'].RecordBatch.from_pylist(rows)]])
def execute(sql):
    try: return ctx.sql(b['register_json'](ctx,sql)).to_arrow_table().to_pylist()
    except Exception:
        print(sql,file=sys.stderr)
        raise
print(json.dumps([execute(sql) for sql in queries]))
`,
      script,
    ],
    { input: JSON.stringify([rows, sql]), encoding: "utf8" },
  )
  assert.deepEqual(JSON.parse(actual), expected)
  assert.throws(() =>
    Insight.compile({ ...base, kind: "trend", events: ["start"], formula: "now()" }, "basin"),
  )
})

it("deduplicates Stripe deliveries, retains deletion versions and reconciles gaps", async () => {
  const event = (id: string, created: number, type = "customer.updated") => ({
    id,
    type,
    created,
    data: { object: { id: "cus_1" } },
  })
  const source = WarehouseSource.fromStripe({
    async *reconcile() {
      yield event("old", 1)
    },
  })
  assert.equal(source.ingest(event("evt", 2)), "applied")
  assert.equal(source.ingest(event("evt", 2)), "duplicate")
  source.ingest(event("delete", 4, "customer.deleted"))
  assert.equal(source.ingest(event("late", 3)), "stale")
  await source.reconcile()
  assert.deepEqual(source.state.rows.get("cus_1"), { id: "cus_1", version: 4, deleted: true })
})
it("pulls bounded indexed D1 pages including tombstones", async () => {
  const db = new Database(":memory:")
  db.exec(
    "CREATE TABLE changes(seq INTEGER PRIMARY KEY,id TEXT,deleted INTEGER); INSERT INTO changes VALUES(1,'a',0),(3,'a',1)",
  )
  const source = WarehouseSource.fromD1({
    table: "changes",
    key: "id",
    cursor: "seq",
    tombstone: "deleted",
    pageSize: 1,
    db: {
      prepare: (sql: string) => ({
        bind: (...args: number[]) => ({ all: async () => ({ results: db.query(sql).all(...args) }) }),
      }),
    } as unknown as D1Database,
  })
  const first = await source.pull()
  assert(first.hasMore)
  assert.deepEqual(await source.pull(first.cursor), {
    changes: [{ id: "a", version: 3, deleted: true }],
    cursor: 3,
    hasMore: false,
  })
  db.close()
})
it("checks DAGs and rejects keyed clocks and aggregates, rebuilding after compaction", () => {
  const raw = { kind: "d1", key: "id" } as const
  const model = {
    kind: "model" as const,
    key: "id",
    incremental: "keyed" as const,
    inputs: ["raw"],
    sql: "SELECT id FROM raw",
  }
  const plan = WarehouseModel.define({ clean: model, raw })
  assert.deepEqual(plan.order, ["raw", "clean"])
  assert(!plan.canIncrement({ raw: { generations: ["new"] } }, { raw: "lost" }))
  for (const expression of ["sum(price)", "current_timestamp", "now()"])
    assert.throws(
      () => WarehouseModel.define({ raw, clean: { ...model, sql: "SELECT id," + expression + " FROM raw" } }),
      /Keyed/,
    )
  assert.throws(() => WarehouseModel.define({ clean: { ...model, inputs: ["clean"] } }), /Cyclic/)
  assert.throws(() => WarehouseModel.define({ clean: model }), /Missing/)
})

const scope = { tenant: "a", authScope: "member", revision: 2, dataCutoff: 100, privacyRevision: 1 }
it("authorizes before cache lookup, bypasses forced reads and verifies complete days", async () => {
  const cache = new QueryCache()
  let count = 0
  const coverage: Record<string, "complete" | "failed"> = { "2026-01-01": "complete" }
  const endpoint = AnalyticsEndpoint.define({
    name: "orders",
    cache,
    maxAgeMs: 50,
    now: () => 100,
    input: { parse: String },
    output: { parse: Number },
    authorize: (session: string, input) => (session === input ? scope : false),
    requireComplete: true,
    calendar: () => ({ from: "2026-01-01", through: "2026-01-02" }),
    query: async () => ({ value: ++count, dataAt: 100, coverage }),
  })
  await assert.rejects(endpoint.read("b", "a"), /Forbidden/)
  assert.equal(cache.reads, 0)
  assert.deepEqual(await endpoint.read("a", "a"), { status: "unavailable", reason: "incomplete" })
  coverage["2026-01-02"] = "failed"
  assert.equal((await endpoint.read("a", "a", true)).status, "unavailable")
  coverage["2026-01-02"] = "complete"
  const answer = await endpoint.read("a", "a", true)
  assert.deepEqual(answer, { status: "ok", value: 3, dataAt: 100 })
  assert.equal(cache.reads, 1)
  assert.deepEqual(await endpoint.read("a", "a"), answer)
  assert.equal(count, 3)
})
it("discards opt-out races and isolates authorization and privacy revisions", async () => {
  const cache = new QueryCache(2)
  const pending = Promise.withResolvers<number>()
  const late = cache.query(scope, "q", 1000, () => pending.promise)
  cache.invalidate("a")
  pending.resolve(3)
  await assert.rejects(late, /invalidated/)
  let n = 0
  for (const s of [scope, { ...scope, authScope: "guest" }, { ...scope, privacyRevision: 2 }, scope])
    await cache.query(s, "q", 1000, async () => ++n)
  assert.equal(n, 4)
})
it("verifies signed tenant, variables, revision, expiry and revocation before every cached read", async () => {
  let now = 10,
    epoch = 1
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
  const cache = new QueryCache()
  const board = DashboardEmbed.define({
    key,
    now: () => now,
    epoch: () => epoch,
    read: () => cache.query(scope, "board", 100, async () => 7),
  })
  const viewer = { tenant: "a", boardRevision: 1, variables: { region: "us" } }
  const grant = await board.issue(viewer, 100)
  for (const fields of [{ tenant: "b" }, { boardRevision: 2 }, { variables: { region: "uk" } }])
    await assert.rejects(board.read(grant, { ...viewer, ...fields }))
  now = 100
  await assert.rejects(board.read(grant, viewer))
  now = 20
  epoch++
  await assert.rejects(board.read(grant, viewer))
  assert.equal(cache.reads, 0)
  assert.equal(await board.read(await board.issue(viewer, 100), viewer), 7)
})
it("rearms alerts and retries pending digests with a stable id and a fresh permission check", async () => {
  let allowed = true,
    stale = true,
    value = 5,
    fail = true
  const ids: string[] = []
  const options = {
    id: "alert",
    allowed: async () => allowed,
    sample: async () => {
      if (value < 0) throw Error("failed")
      return {
        columns: ["n"],
        rows: [{ n: value }],
        cached: false,
        truncated: false,
        stale,
        dataAt: 1,
        executedAt: 1,
      }
    },
    send: async ({ id }: { id: string }) => {
      ids.push(id)
      if (fail) throw Error("retry")
    },
  }
  const alert = InsightAlert.define({
    ...options,
    rule: { column: "n", comparison: "above", reduction: "last", threshold: 3 },
  })
  await assert.rejects(alert.tick(1), /complete/)
  stale = false
  value = -1
  await assert.rejects(alert.tick(1), /failed/)
  assert.deepEqual(alert.state.history, [])
  value = 5
  await assert.rejects(alert.tick(1), /retry/)
  allowed = false
  assert.equal(await alert.tick(1), "forbidden")
  allowed = true
  fail = false
  assert.equal(await alert.tick(1), "sent")
  assert.deepEqual(ids, ["alert-1", "alert-1"])
  assert.equal(await alert.tick(2), "quiet")
  value = 1
  await alert.tick(3)
  value = 5
  assert.equal(await alert.tick(4), "sent")
  const box = Transport.outbox()
  const digest = DashboardDigest.define({ ...options, send: box.send })
  await Promise.all([digest.tick(5), digest.tick(5)])
  assert.equal(box.messages.size, 1)
  let persisted: DeliveryState | undefined
  const store = {
    load: async () => persisted,
    save: async (next: DeliveryState) => {
      persisted = structuredClone(next)
    },
  }
  const define = () => DashboardDigest.define({ ...options, id: "digest", store })
  fail = true
  await assert.rejects(define().tick(6), /retry/)
  allowed = false
  assert.equal(await define().tick(6), "forbidden")
  allowed = true
  fail = false
  assert.equal(await define().tick(6), "sent")
  assert.deepEqual(ids.slice(-2), ["digest-6", "digest-6"])
  assert.equal(await define().tick(6), "duplicate")
})
it("resumes a blocked subject, shreds with Domain Vault and requires physical history evidence", async () => {
  const vault = await E.runPromise(Vault.pipe(E.provide(VaultTest)))
  const field = Domain.Sealed(S.String)
  const sealed = await E.runPromise(vault.seal(field, "u", "private"))
  let stage: ErasureStage | undefined,
    blocks = 0,
    attempts = 0
  const plan = {
    load: async () => stage,
    checkpoint: async (_: string, next: ErasureStage) => {
      stage = next
    },
    block: async () => {
      blocks++
    },
    purge: async () => {
      if (!attempts++) throw Error("interrupted")
    },
    shred: Subject.vault(vault, E.runPromise),
  }
  await assert.rejects(Subject.erase("u", plan))
  assert.equal(stage, "blocked")
  assert.equal(await Subject.erase("u", plan), "operationally_purged")
  assert.equal((await E.runPromise(vault.open(field, sealed)))._tag, "None")
  assert.equal(blocks, 1)
  assert.equal(
    await Subject.erase("u", {
      ...plan,
      rewriteCurrent: async () => {},
      verifyHistory: async () => ({ kind: "denials" }),
    }),
    "current_lake_rewritten",
  )
  assert.equal(
    await Subject.erase("u", {
      ...plan,
      verifyHistory: async () => ({ kind: "physical", remainingCopies: 0, allSnapshotsScanned: true }),
    }),
    "historical_verified",
  )
})
it("sequences purpose-specific receipts and makes erasure terminal", () => {
  const granted = recordConsent({}, "measurement", 0, "grant")
  assert(permitted(granted, "measurement") && !permitted(granted, "analytics"))
  const withdrawn = recordConsent(granted, "measurement", 1, "withdraw")
  assert.throws(() => recordConsent(withdrawn, "measurement", 1, "grant"))
  const erased = recordConsent(withdrawn, "outreach", 0, "erase")
  assert.throws(() => recordConsent(erased, "measurement", 3, "grant"))
})
class Counts extends Domain.Query("Counts", { input: {}, success: S.Array(S.Struct({ count: S.Int })) }) {}
class Reports extends Domain.Model("Reports", { aggregates: [], queries: [Counts] }) {}
class Api extends Domain.Api("ReportsApi", {
  model: Reports,
  commands: [],
  views: [],
  streams: [],
  queries: ["Counts"],
}) {}
it("checks actual MCP reply schemas before creating HTTP and stdio transports", () => {
  const server = AnalyticsMcp.serve(Api, { Counts: ["count"] })
  assert(server.http && server.stdio)
  assert.throws(() => AnalyticsMcp.serve(Api, { Counts: ["other"] }), /count/)
  assert.throws(
    () => checkToolSchemaDrift(S.Array(S.Struct({ count: S.Int, email: S.String })), ["count", "email"]),
    /email/,
  )
  assert.throws(
    () => checkToolSchemaDrift(S.Struct({ info: S.Struct({ extra: S.String }) }), ["info"]),
    /extra/,
  )
})
it("renders escaped SVG and scopes one-shot console queries without idle sockets", () => {
  const data = [{ label: "<script>", value: 1 }]
  for (const svg of [
    renderTrendSvg(data),
    renderFunnelSvg(data),
    DashboardEmbedView([{ title: "<script>", kind: "trend", data }]),
  ]) {
    assert(svg.includes("<svg") && !svg.includes("<script>"))
  }
  const original = globalThis.WebSocket
  let sockets = 0
  try {
    globalThis.WebSocket = class extends original {
      constructor(url: string) {
        sockets++
        super(url)
      }
    } as typeof WebSocket
    const ui = ProductConsole.from(Api)
    const a = ui.session("a", "x")
    assert.equal(ui.session("a", "x"), a)
    assert.notEqual(ui.session("a", "y").Counts, a.Counts)
    assert.notEqual(ui.session("b", "y").Counts, a.Counts)
    assert(!("watch" in a.Counts))
    assert.equal(sockets, 0)
  } finally {
    globalThis.WebSocket = original
  }
})

it("shares concurrent reads and expires samples at their data freshness boundary", async () => {
  const cache = new QueryCache()
  let count = 0,
    now = 100
  const endpoint = AnalyticsEndpoint.define({
    name: "sales",
    cache,
    maxAgeMs: 10,
    now: () => now,
    input: { parse: String },
    output: { parse: Number },
    authorize: () => scope,
    query: async () => ({ value: ++count, dataAt: now - 8 }),
  })
  const read = () => endpoint.read("session", "input")
  assert.deepEqual(await Promise.all([read(), read()]), Array(2).fill({ status: "ok", value: 1, dataAt: 92 }))
  now = 103
  assert.deepEqual(await read(), { status: "ok", value: 2, dataAt: 95 })
})
