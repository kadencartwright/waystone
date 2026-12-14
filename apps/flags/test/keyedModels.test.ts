import * as Effect from "effect/Effect"
import { basinLayer } from "../src/worker/basinSql.ts"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { canIncrement, keyedPage as keyedPageEffect, validateKeyedModel } from "../src/worker/keyedModels.ts"
import { lakes, type Head, type SourceRequest } from "../src/worker/lake.ts"

const keyedPage = (request: SourceRequest) =>
  Effect.runPromise(keyedPageEffect(request).pipe(Effect.provide(basinLayer())))

const input = {
  kind: "cursor" as const,
  everyMinutes: 15,
  url: "https://source.invalid/",
  columns: { id: "TEXT" as const, amount: "INTEGER" as const },
  key: "id",
}
const model = {
  kind: "model" as const,
  incremental: "keyed" as const,
  inputs: ["orders", "refunds"],
  sql: `SELECT o.id, o.amount - coalesce(r.amount, 0) AS amount
    FROM orders AS o LEFT JOIN refunds r ON r.id = o.id
    WHERE o.amount > coalesce(r.amount, 0)`,
  key: "id",
  columns: input.columns,
  everyMinutes: 15,
  pageSize: 2,
}
const config = {
  warehouse: "a".repeat(32) + "_test-bucket",
  token: "local",
  datasets: { orders: input, refunds: input, net: model },
  reports: {},
}
const head = (...generations: string[]): Head => ({
  at: 10,
  published: 11,
  watermark: "cutoff",
  hash: "same",
  inputs: {},
  generations,
})
const heads = { orders: head("initial", "updates", "more"), refunds: head("base", "corrections") }
const previous = { orders: "initial", refunds: "base" }
const request = (cursor?: string): SourceRequest => ({
  env: "live",
  config,
  source: model,
  bindings: {},
  job: {
    generation: "next",
    since: "old",
    inputs: heads,
    previousInputs: previous,
    cursor,
    hash: "model",
    started: 1,
    offset: 0,
    pages: 0,
  },
})
afterEach(() => vi.unstubAllGlobals())

it("only opts in single-key projections and joins over approved dataset names", () => {
  const valid = (sql: string) => validateKeyedModel({ ...model, sql }, config)
  expect(lakes(JSON.stringify({ live: config })).has("live")).toBe(true)
  valid(model.sql)
  valid("SELECT id, o.amount FROM orders o JOIN refunds r USING (id)")
  valid("SELECT o.amount, o.id AS id FROM orders o INNER JOIN refunds r ON o.id=r.id WHERE o.amount>1")
  validateKeyedModel({ ...model, inputs: ["orders"], sql: "SELECT * FROM orders WHERE amount >= 5" }, config)
  for (const sql of [
    "SELECT o.id FROM orders o JOIN refunds r ON r.id = o.amount",
    "SELECT o.id FROM orders o JOIN refunds r ON r.id = r.id",
    "SELECT id FROM orders UNION ALL SELECT id FROM refunds",
    "SELECT id FROM orders JOIN refunds USING (id) LIMIT 3",
    "SELECT id, sum(o.amount) FROM orders o JOIN refunds USING(id)",
    "SELECT o.id, o.id AS id FROM orders o JOIN refunds USING(id)",
    "SELECT o.id, r.id FROM orders o JOIN refunds r USING(id)",
    "SELECT o.*, o.amount AS id FROM orders o JOIN refunds USING(id)",
    "SELECT concat(o.id,'-2') AS id FROM orders o JOIN refunds USING(id)",
    "SELECT id FROM orders JOIN refunds USING(id) WHERE id IN (SELECT id FROM orders)",
    "SELECT id FROM orders JOIN waymark.datasets USING(id)",
  ])
    expect(() => valid(sql)).toThrow("Keyed")
  expect(() =>
    validateKeyedModel(model, {
      ...config,
      datasets: { ...config.datasets, refunds: { ...input, key: "other" } },
    }),
  ).toThrow("Keyed")
})

it("requires contiguous ancestry, with no upstream reads on unchanged inputs", async () => {
  expect(canIncrement(heads, previous)).toBe(true)
  expect(canIncrement({ ...heads, orders: head("replaced") }, previous)).toBe(false)
  expect(canIncrement(heads, { orders: "initial" })).toBe(false)
  const req = request()
  req.job.previousInputs = { orders: "more", refunds: "corrections" }
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  expect(await keyedPage(req)).toEqual({ base: "old", delta: true, snapshot: "next", rows: [] })
  expect(fetch).not.toHaveBeenCalled()
})

it("paginates changes across both inputs and re-evaluates each key against its pinned generation", async () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(
      "ATTACH DATABASE ':memory:' AS waymark; CREATE TABLE waymark.datasets(project_id,dataset,generation,ordinal,row_key,payload_json,deleted)",
    )
    for (const type of ["str", "int"])
      db.function("json_get_" + type, (s, k) => JSON.parse(String(s))[String(k)])
    const insert = db.prepare("INSERT INTO waymark.datasets VALUES(?,?,?,?,?,?,?)")
    const put = (name: string, generation: string, id: string, amount: number | null, env = "live") =>
      insert.run(env, name, generation, 0, id, JSON.stringify({ id, amount }), Number(amount === null))
    for (const id of ["a", "b", "c", "x", "z"]) put("orders", "initial", id, 20)
    put("refunds", "base", "c", 7)
    put("refunds", "corrections", "a", 20) // no longer eligible
    put("orders", "updates", "b", null) // deleted
    put("orders", "updates", "c", 10)
    put("orders", "more", "c", 17) // last change wins
    put("orders", "more", "c", 17) // repeated delivery
    put("refunds", "corrections", "x", null)
    put("orders", "more", "y'1", 5)
    put("orders", "future", "z", 100)
    put("orders", "more", "z", 100, "other")
    const queries: string[] = []
    vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
      const sql = JSON.parse(String(init.body)).query
      queries.push(sql)
      return Response.json({ success: true, result: { rows: db.prepare(sql).all() } })
    })
    const first = await keyedPage(request())
    expect(first).toEqual({
      delta: true,
      base: "old",
      snapshot: "next",
      rows: [],
      deleted: ["a", "b"],
      next: "b",
    })
    const second = await keyedPage(request(first.next!))
    expect(second).toMatchObject({
      rows: [
        { id: "c", amount: 10 },
        { id: "x", amount: 20 },
      ],
      deleted: [],
      next: "x",
    })
    expect(await keyedPage(request(second.next!))).toMatchObject({
      rows: [{ id: "y'1", amount: 5 }],
      deleted: [],
      next: null,
    })
    expect(queries).toHaveLength(6)
    expect(queries[0]).not.toContain("initial")
    expect(queries[1].match(/row_key IN/gi)).toHaveLength(2)
    expect(queries[1]).toContain("'initial'")
    expect(queries[5]).toContain("y''1")
  } finally {
    db.close()
  }
})

it("fails closed if the change scan or the model returns duplicate or foreign keys", async () => {
  const reply = (rows: unknown[]) => Response.json({ success: true, result: { rows } })
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(reply([{ row_key: "a" }, { row_key: "a" }])))
  await expect(keyedPage(request())).rejects.toThrow("unique")
  for (const invalid of [[{ id: "a" }, { id: "a" }], [{ id: "unrelated" }]]) {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply([{ row_key: "a" }]))
        .mockResolvedValueOnce(reply(invalid)),
    )
    await expect(keyedPage(request())).rejects.toThrow("one result")
  }
})
