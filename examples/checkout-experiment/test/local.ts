/// <reference types="bun" />
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { checkout } from "../src/Worker.ts"

export function local() {
  const db = new Database(":memory:")
  db.run(readFileSync(new URL("../migrations/0001_checkout.sql", import.meta.url), "utf8"))
  // Only the D1 methods used by this Worker. Batches commit or roll back as a unit.
  type Bound = { run(): unknown }
  function prepare(sql: string, args: (string | number | null)[] = []) {
    return {
      bind: (...values: typeof args): Bound => prepare(sql, values),
      first(key?: string) {
        const row = db.query(sql).get(...args) as Record<string, unknown> | null
        return key ? (row?.[key] ?? null) : row
      },
      run: () => ({ meta: db.query(sql).run(...args) }),
    }
  }
  const adapter = {
    prepare,
    batch: async (writes: Bound[]) => db.transaction(() => writes.map((write) => write.run()))(),
  } as unknown as D1Database
  async function call(path: string, status = 200, now = Date.now(), maintenance = false) {
    const req = new Request("http://localhost" + path, { method: path === "/report" ? "GET" : "POST" })
    const response = await checkout(req, adapter, now, maintenance)
    assert.equal(response.status, status, path + " " + response.status)
    return response.ok ? ((await response.json()) as Record<string, unknown>) : {}
  }
  return { call, db, [Symbol.dispose]: () => db.close() }
}

export async function shoppers() {
  using shop = local()
  const { call } = shop
  const prefetch = await call("/checkout?shopper=s10")
  assert.equal(prefetch.eligible, true)
  for (const [id, arm] of [
    ["s4", "control"],
    ["s3", "treatment"],
  ]) {
    const { view, variant } = await call("/checkout?shopper=" + id)
    assert.equal(variant, arm)
    const render = `/render?shopper=${id}&view=${view}&variant=${arm}`
    await call(render + "-wrong", 409)
    await call(render)
    await call(render)
    await call("/start?shopper=" + id)
  }
  const pay = "/purchase?shopper=s3&orderId=order-1"
  assert.equal((await call(pay)).recorded, true)
  assert.equal((await call(pay)).recorded, false)
  const report = await call("/report")
  assert.deepEqual(report, { evaluations: 3, enrollments: 2, buyers: 1, credited: 1 })
  assert.deepEqual(
    shop.db.query("SELECT unit,converted FROM enrollments WHERE converted IS NOT NULL").values(),
    [["s3", "order-1"]],
  )
  return report
}
