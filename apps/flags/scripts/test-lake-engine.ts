// Every query the two Workers and the SQL files send to Iceberg, on two
// engines. The test suites run them on SQLite. Basin SQL runs on DataFusion,
// and so does the local catalog, with real Parquet files underneath.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { datasetFields } from "../infra-lake.ts"
import { lakeQueries, plain } from "./lake-queries.ts"

const path = (name: string) => fileURLToPath(new URL("../../../" + name, import.meta.url))
const start = process.cwd()
process.chdir(path("apps/ingest"))
const { local } = await import("../../ingest/tests/local.ts")
const { findRepeats, listed } = await import("../../ingest/src/repeats.ts")
const { schemas } = await import("../../ingest/tests/lake.ts")
const project = {
  id: "engine",
  key: "engine-write-key",
  adminKey: "local-only-admin-key-".repeat(2),
  bridgeKey: "local-only-bridge-key-".repeat(2),
  erasureKey: "local-only-erasure-key-".repeat(2),
}
const ingest = await local([project])
process.chdir(start)

const root = await mkdtemp(join(tmpdir(), "waystone-engine-"))
const token = "local-only-token"
const engine = spawn("uv", ["run", "--no-project", path("scripts/local-basin.py")], {
  cwd: root,
  env: {
    ...process.env,
    TOKEN: token,
    WAREHOUSE: "test",
    SCHEMAS: JSON.stringify({ ...schemas, datasets: datasetFields }),
    COMMIT_DELAY_MS: "0",
  },
  stdio: ["ignore", "pipe", "inherit"],
})

type Row = Record<string, unknown>
try {
  const line = createInterface({ input: engine.stdout })
  const [origin] = (await once(line, "line", { signal: AbortSignal.timeout(120_000) })) as [string]
  const post = (target: string, body: unknown) =>
    fetch(origin + target, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  const query = async (sql: string) => {
    const response = await post("/query", { warehouse: "test", query: sql })
    assert.equal(response.status, 200, "DataFusion refused:\n" + sql)
    return ((await response.json()) as { result: { rows: Row[] } }).result.rows
  }

  // People who link devices, dispute one, opt out, and leave.
  const send = async (body: unknown) => assert.equal((await ingest.send(body, project)).status, 200)
  const privacy = async (operation: string, body: unknown) => {
    const response = await ingest.mf.dispatchFetch(`https://test.invalid/internal/engine/${operation}`, {
      method: "POST",
      headers: { Authorization: "Bearer " + project.erasureKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
  }
  const at = Date.now() - 60_000
  let n = 0
  const event = (name: string, id: string, properties: Row = {}) => ({
    uuid: "event-" + n,
    event: name,
    distinct_id: id,
    timestamp: new Date(at + n++).toISOString(),
    properties,
  })
  const first = ["ann", "ben", "o'neil"].flatMap((id) => [
    event("visit", "device-" + id, { path: "/" + id }),
    event("$identify", id, { $anon_distinct_id: "device-" + id, $set: { plan: "free", name: id } }),
    event("listen", "device-" + id, { $set: { plan: "pro" } }),
  ])
  await send(first)
  await send(first.slice(0, 2))
  await ingest.fold(project)
  await send([
    event("$identify", "ben", { $anon_distinct_id: "device-ann" }),
    event("$create_alias", "ann", { alias: "phone-ann" }),
    event("listen", "phone-ann"),
    event("listen", "ann", { $unset: ["plan"] }),
    event("listen", "stranger"),
  ])
  await ingest.fold(project)
  await privacy("consent", { id: "stranger", allowEvents: false, revision: 1 })
  await privacy("consent", { id: "stranger", allowEvents: true, revision: 2 })
  await privacy("consent", { id: "ben", allowEvents: false, revision: 3 })
  for (const op of ["prepare", "purge"]) await privacy("erasure", { id: "o'neil", op })
  await ingest.admin("resolve", project, "phone-ann")

  // The hourly job leaves the last minutes alone. This one is not so careful.
  const settled = Date.now() + 60_000
  const found = await findRepeats(ingest.lake.query, { project: "engine", now: settled + 15 * 60_000 })
  assert(found && found.through >= settled && found.repeats.length >= 2)
  const list = found.repeats.map((row) => ({
    project_id: "engine",
    kind: "event",
    ...row,
    through_ms: 0,
    batch: 1,
  }))
  ingest.sink.repeats.push(...list)
  for (const row of list) ingest.lake.add.repeats(row)
  assert.equal(await listed(ingest.lake.query, "engine", 1), list.length)

  for (const table of Object.keys(schemas) as (keyof typeof schemas)[]) {
    const rows = ingest.sink[table]
    if (rows.length) assert.equal((await post("/append/" + table, rows)).status, 204)
    for (let tries = 0; ; tries++) {
      const [{ n }] = await query(`SELECT COUNT(*) AS n FROM waymark.${table}`)
      if (Number(n) === rows.length) break
      assert(tries < 100, table + " never committed")
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  const queries = await lakeQueries("engine", settled)
  for (const sql of new Set(ingest.lake.queries)) queries.set("ingest " + queries.size, sql)

  let compared = 0
  for (const [name, sql] of queries) {
    const actual = await query(sql)
    // SQLite has no Basin JSON functions. Running at all is the check here.
    if (/\bjson_get/.test(sql)) continue
    const expected = ingest.lake.db.prepare(sql).all() as Row[]
    assert.deepEqual(plain(actual), plain(expected), name)
    compared++
  }
  const visible = await query(queries.get("relation events")!)
  assert(visible.length > 0)
  assert(!JSON.stringify(visible).includes("o'neil"))
  assert.deepEqual(plain(await query(queries.get("relation events with a list")!)), plain(visible))
  const uuids = (rows: Row[]) => rows.map((row) => String(row.uuid)).sort()
  assert.deepEqual(uuids(await query(queries.get("relation events without links")!)), uuids(visible))
  console.log(`Ran ${queries.size} lake queries on DataFusion. ${compared} returned the same rows as SQLite.`)
} finally {
  engine.kill()
  await ingest.dispose()
  await rm(root, { recursive: true, force: true })
}
