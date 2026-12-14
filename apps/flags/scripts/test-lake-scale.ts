import * as Effect from "effect/Effect"
import { basinLayer } from "../src/worker/basinSql.ts"
import assert from "node:assert/strict"
import { Lake, lakes, type LakeRecord } from "../src/worker/lake.ts"

// Simulate a full-size SQL Server export, acknowledgements and the final
// readback. This exercises pagination and validation only. No live R2,
// Iceberg, SQL execution, alarm timings or price measurements are inferred.
const target = 2_902_133
const state = new Map<string, unknown>()
const config = lakes(
  JSON.stringify({
    stage: {
      warehouse: "a".repeat(32) + "_private",
      token: "example",
      datasets: {
        listens: { kind: "r2", prefix: "listen/", everyMinutes: 15, profile: "sql-server-listens" },
      },
      reports: {},
    },
  }),
).get("stage")!
let received = 0,
  pages = 0,
  checkpoints = 0
const landing = {
  async get(path: string) {
    const start = path === "listen/latest.json" ? 0 : Number(path.slice(7))
    const end = Math.min(start + 1000, target)
    const rows = Array.from({ length: end - start }, (_, i) => ({
      id: String(start + i),
      user_id: "listener-" + (start + i),
      cms_id: "content-" + (i % 100),
      created_utc: 1793273400000,
      progress_percentage: 42,
    }))
    pages++
    const page = { snapshot: "full", rows, next: end === target ? null : String(end) }
    return { size: Buffer.byteLength(JSON.stringify(page)), json: async () => page }
  },
}
const stream = {
  async send(records: LakeRecord[]) {
    for (const r of records) {
      assert.equal(r.ordinal, received)
      assert.equal(r.row_key, String(received))
      assert.equal(r.dataset, "listens")
      received++
    }
  },
}
const open = () =>
  new Lake(
    {
      get: (k: string) => structuredClone(state.get(k)),
      put: (k: string, v: unknown) => {
        state.set(k, structuredClone(v))
      },
      delete: (k: string) => state.delete(k),
    } as unknown as SyncKvStorage,
    { LANDING: landing as unknown as R2Bucket, DATASETS: stream },
  )
const original = globalThis.fetch
try {
  globalThis.fetch = async () => Response.json({ success: true, result: { rows: [{ received }] } })
  let status: string
  do {
    status = await Effect.runPromise(
      open().step("stage", config, "listens").pipe(Effect.provide(basinLayer())),
    )
    checkpoints++
    assert.ok(checkpoints < 200)
  } while (status === "staging")
  assert.equal(status, "ready")
  assert.equal(received, target)
  assert.equal(pages, Math.ceil(target / 1000))
  console.log({ received, pages, checkpoints, status })
} finally {
  globalThis.fetch = original
}
