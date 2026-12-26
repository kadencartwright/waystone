import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, FileSystem, Option, Schedule, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe } from "@alchemy.run/cloudflare/Basin/Local"
import { schemas as product } from "@waystone/alchemy-product/Contracts"
import { productSql } from "../src/worker/productSql.ts"
import { lakeQueries } from "./lake-queries.ts"
import { compileIceberg, icebergFunctions } from "../src/worker/icebergSql.ts"
import { sqlPlan } from "@waystone/core/studioSql"

import { icebergScript as script } from "@alchemy.run/cloudflare/Basin/Local"
const token = randomUUID()
const schemas = { ...describe(product), events: { project_id: "string", n: "int64", doc: "string" } }

const start = Effect.fn("LocalBasin.test")(function* (cwd: string) {
  const process = yield* ChildProcess.make("uv", ["run", "--offline", "--script", script], {
    cwd,
    env: { TOKEN: token, WAREHOUSE: "test", SCHEMAS: JSON.stringify(schemas), COMMIT_DELAY_MS: "3000" },
    extendEnv: true,
    stderr: "inherit",
  })
  const line = yield* process.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runHead,
    Effect.timeout("2 minutes"),
  )
  assert(Option.isSome(line) && /^http:\/\/127\.0\.0\.1:\d+$/.test(line.value))
  const post = (path: string, body: string) =>
    Effect.tryPromise((signal) =>
      fetch(line.value + path, {
        signal,
        method: "POST",
        redirect: "manual",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body,
      }),
    )
  const query = Effect.fn("LocalBasin.query")(function* (sql: string) {
    const compiled = compileIceberg(sqlPlan(sql, {}), new Set(["events"]))
    let index = 0
    const body = compiled.text.replace(/\?/g, () => {
      const arg = compiled.args[index++]
      assert(typeof arg !== "string")
      return "'" + arg.literal.replaceAll("'", "''") + "'"
    })
    const query = "WITH events AS (SELECT * FROM product.events) SELECT * FROM (" + body + ") AS report"
    const response = yield* post("/query", JSON.stringify({ warehouse: "test", query }))
    assert.equal(response.status, 200, sql)
    const payload = yield* Effect.tryPromise(() => response.json())
    return (payload as { result: { rows: Record<string, unknown>[] } }).result.rows
  })
  return { post, query, append: (body: string) => post("/append/events", body) }
})

// Keep an executable example of every function the Worker accepts. DataFusion
// can plan a call but still fail when its Arrow result crosses the JSON wire.
const samples = [
  ...`count min max sum avg median stddev stddev_samp stddev_pop variance var_samp var_pop approx_distinct approx_median`
    .split(" ")
    .map((f) => f + "(n)"),
  "approx_percentile_cont(n,0.5)",
  "corr(n,n)",
  "covar_pop(n,n)",
  "covar_samp(n,n)",
  "bool_and(n>0)",
  "bool_or(n>0)",
  "string_agg(project_id, ',')",
  ...[
    "row_number()",
    "rank()",
    "dense_rank()",
    "percent_rank()",
    "cume_dist()",
    "ntile(2)",
    "lag(n)",
    "lead(n)",
    "first_value(n)",
    "last_value(n)",
    "nth_value(n,1)",
  ].map((f) => f + " OVER (ORDER BY n)"),
  ...`abs ceil ceiling floor sqrt ln log exp round trunc sign signum`.split(" ").map((f) => f + "(n)"),
  "mod(n,2)",
  "power(n,2)",
  "greatest(n,2)",
  "least(n,2)",
  "coalesce(n,1)",
  "nullif(n,2)",
  ...`upper lower length char_length octet_length trim ltrim rtrim`.split(" ").map((f) => f + "(project_id)"),
  "replace(project_id,'a','b')",
  "concat(project_id,project_id)",
  "concat_ws('.',project_id,project_id)",
  "starts_with(project_id,'t')",
  "ends_with(project_id,'t')",
  "split_part(project_id,'.',1)",
  "substr(project_id,1)",
  "regexp_like(project_id,'t')",
  "regexp_match(project_id,'(t)')",
  "regexp_replace(project_id,'t','a')",
  "date_trunc('hour',now())",
  "date_part('day',now())",
  "date_bin('1 day', now())",
  "to_date('2000-01-01')",
  "to_char(now(), '%Y')",
  ...`to_timestamp to_timestamp_millis to_timestamp_seconds to_timestamp_micros to_timestamp_nanos from_unixtime`
    .split(" ")
    .map((f) => f + "(n)"),
  "now()",
  ...`json_get json_get_str json_get_int json_get_float json_get_bool json_as_text json_contains`
    .split(" ")
    .map((f) => f + "(doc,'a')"),
]

const test = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "waystone-basin-" })
  const doc = JSON.stringify({ a: [{ v: "a,'(b)", n: 2, yes: true, p: 0.5, blank: null }] })
  const batch = [1, 1, 2].map((n) => ({ project_id: "test", n, doc }))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { append, query } = yield* start(cwd)
      assert.equal((yield* append(JSON.stringify([...batch, { ...batch[0], n: "invalid" }]))).status, 204)
      assert.deepEqual(yield* query("SELECT n FROM events"), [])
    }),
  )
  const { append, query, post } = yield* start(cwd)
  const ready = query("SELECT count(*) AS n FROM events").pipe(
    Effect.repeat({ while: ([row]) => row.n === 0, schedule: Schedule.spaced("100 millis"), times: 100 }),
  )
  assert.deepEqual(yield* ready, [{ n: 3 }])
  assert.equal(
    (yield* query("SELECT n FROM events UNION ALL (SELECT n FROM events UNION SELECT n FROM events)")).length,
    5,
  )
  assert.equal(
    (yield* query("SELECT n FROM events UNION ALL SELECT n FROM events UNION SELECT n FROM events")).length,
    2,
  )
  assert.equal(
    (yield* query("SELECT n FROM events UNION ALL (SELECT n FROM events ORDER BY n LIMIT 1)")).length,
    4,
  )
  assert.deepEqual(
    yield* query("SELECT n FROM events UNION ALL SELECT n FROM events ORDER BY n DESC LIMIT 1"),
    [{ n: 2 }],
  )
  const [row] =
    yield* query(`SELECT json_get(doc, 'a', 0, 'n') AS number_value, json_get_int(doc, 'a', 0, 'n') AS i,
    json_get_bool(doc, 'a', 0, 'yes') AS b, json_get_float(doc, 'a', 0, 'p') AS f,
    json_as_text(doc, 'a', 0, 'yes') AS t, json_get_str(json_get(doc, 'a', 0), 'v') AS nested,
    json_contains(doc, 'a', 0, 'blank') AS present, json_contains(doc, 'x') AS missing,
    json_get_str(doc, 'a', 0, 'n') AS mismatch, json_get_str(doc, 'a,''(b)') AS quoted
    FROM events LIMIT 1`)
  assert.deepEqual(row, {
    number_value: 2,
    i: 2,
    b: true,
    f: 0.5,
    t: "true",
    nested: "a,'(b)",
    present: true,
    missing: false,
    mismatch: null,
    quoted: null,
  })
  const [summary] = yield* query("SELECT variance(n) AS sample, var_pop(n) AS pop FROM events")
  assert(Math.abs(Number(summary.sample) - 1 / 3) < 1e-12)
  assert(Math.abs(Number(summary.pop) - 2 / 9) < 1e-12)
  const [clock] = yield* query("SELECT now() AS t, now() AS same_time FROM events LIMIT 1")
  assert.equal(clock.t, clock.same_time)
  assert.match(String(clock.t), /T\d\d:\d\d:\d\d\.\d\d0000000$/)
  assert.deepEqual(new Set(samples.map((s) => s.split("(")[0])), icebergFunctions)
  for (const sample of samples) yield* query("SELECT " + sample + " AS answer FROM events")
  const statements = yield* Effect.promise(() => lakeQueries("test", Date.now()))
  for (const [name, sql] of statements) {
    const result = yield* post("/query", JSON.stringify({ warehouse: "test", query: productSql(sql) }))
    assert.equal(result.status, 200, name)
  }
  const empty = JSON.stringify([{ ...batch[0], doc: "" }])
  const full = JSON.stringify([{ ...batch[0], doc: "x".repeat(5_000_000 - Buffer.byteLength(empty)) }])
  assert.equal((yield* append(full)).status, 204)
  assert.equal((yield* append(full + " ")).status, 413)
  yield* Console.log(
    `Checked ${samples.length} SQL functions, set operations, delayed writes, schema rejection, restart and stream limit.`,
  )
})

NodeRuntime.runMain(test.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
