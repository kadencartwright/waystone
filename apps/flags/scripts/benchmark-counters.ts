import { build } from "esbuild"
import { Miniflare } from "miniflare"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import type { StudioCatalog } from "../src/core/studio.ts"

// Measure SQL cursor reads on workerd itself. Keep metering and fault
// injection out of the deployed Durable Object.
export async function meteredWarehouse() {
  const bundle = await build({
    write: false,
    bundle: true,
    format: "esm",
    target: "es2023",
    stdin: {
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      contents: `
        import { Warehouse } from "./src/worker/warehouse.ts"
        export class Metered {
          constructor(state, env) {
            this.storage = state.storage
            this.env = env
            this.restart()
          }
          restart() {
            const { kv, sql } = this.storage
            this.cursors = []
            const measured = { exec: (statement, ...args) => {
              const cursor = sql.exec(statement, ...args)
              this.cursors.push(cursor)
              return cursor
            } }
            this.warehouse = new Warehouse({ storage: {
              kv, sql: measured, transactionSync: fn => this.storage.transactionSync(fn)
            } }, this.env)
          }
          async fetch(request) {
            const { task, restart, drift, expire } = await request.json()
            const { kv, sql } = this.storage
            if (drift) kv.put("table/events", { ...kv.get("table/events"), rows: 77 })
            if (expire) {
              sql.exec("UPDATE ws_events SET timestamp=0 WHERE uuid='old'")
              sql.exec("UPDATE experiment_facts SET occurred_at_ms=0 WHERE fact_id='old'")
            }
            this.cursors = []
            if (restart) this.restart()
            const response = await this.warehouse.fetch(new Request("https://internal/", {
              method: "POST", body: JSON.stringify(task)
            }))
            const reads = this.cursors.reduce((n, c) => n + c.rowsRead, 0)
            const writes = this.cursors.reduce((n, c) => n + c.rowsWritten, 0)
            return Response.json({ result: await response.json(), status: response.status, reads, writes })
          }
        }
        export default {fetch(req, env) {
          return env.STUDIO.getByName(new URL(req.url).pathname).fetch(req)
        }}
      `,
    },
  })
  const mf = new Miniflare({
    host: "127.0.0.1",
    enableDevRegistry: false,
    cf: false,
    workers: [
      {
        config: {
          name: "counters",
          compatibilityDate: "2026-10-01",
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
          },
          exports: { Metered: { type: "durable-object", storage: "sqlite" } },
          env: { STUDIO: { type: "durable-object", worker: "counters", exportName: "Metered" } },
        },
      },
    ],
  })
  return {
    fixture: (name: string) => fixture(mf, name),
    dispose: () => mf.dispose(),
  }
}

function fixture(mf: Miniflare, name: string) {
  const call = async (
    task: unknown,
    options: { restart?: boolean; expire?: boolean; drift?: boolean; status?: number } = {},
  ) => {
    const res = await mf.dispatchFetch("https://test/" + name, {
      method: "POST",
      body: JSON.stringify({ task, ...options }),
    })
    const data = (await res.json()) as { result: any; status: number; reads: number; writes: number }
    assert.equal(data.status, options.status ?? 200, JSON.stringify(data.result))
    return data
  }
  const counts = async () => {
    const catalog: StudioCatalog = (await call({ op: "catalog", admin: true, sources: [] })).result
    return Object.fromEntries(catalog.tables.map((t) => [t.name, t.rows]))
  }
  return { call, counts }
}

export const event = (id: string) => ({
  uuid: id,
  event: "Play",
  source: "server",
  distinct_id: id,
  subject: id,
  properties: {},
  timestamp: Date.now(),
})
export const fact = (id: string) => ({
  project_id: "benchmark",
  fact_id: id,
  kind: "exposure",
  source: "server",
  unit: id,
  subject: id,
  experiment: "share",
  design: "design",
  metric: "",
  flag: "share",
  variant: "a",
  version: 1,
  event_uuid: id,
  occurred_at_ms: Date.now(),
  value: 1,
})
export const erase = {
  op: "erase",
  scope: "operational",
  ids: ["user"],
  subjects: ["user"],
  units: ["user", "unit"],
  sources: [],
}

export async function measureCounters(runtime: Awaited<ReturnType<typeof meteredWarehouse>>) {
  const { call, counts } = runtime.fixture("cost")
  const batch = (i: number) => ({
    op: "project",
    entries: [
      ...Array.from({ length: 100 }, (_, j) => event(i + "-" + j)),
      ...Array.from({ length: 40 }, (_, j) => fact(i + "-" + j)),
    ],
  })
  const usage = ({ reads, writes }: { reads: number; writes: number }) => ({ reads, writes })
  const empty = usage(await call(batch(0)))
  for (let i = 1; i < 20; i++) await call(batch(i))
  const loaded = usage(await call(batch(20)))
  assert.deepEqual(await counts(), { events: 2100, experiment_facts: 840 })
  await call({ op: "project", entries: [event("user"), fact("user"), fact("unit")] })
  const cleanup = usage(await call(erase))
  assert.deepEqual(await counts(), { events: 2100, experiment_facts: 840 })
  const audit = usage(await call({ op: "tick" }, { drift: true }))
  assert.deepEqual(await counts(), { events: 2100, experiment_facts: 840 })
  const restart = usage(await call({ op: "tick" }, { restart: true }))
  return { empty, loaded, cleanup, audit, restart }
}

if (import.meta.main) {
  const runtime = await meteredWarehouse()
  try {
    const sample = await measureCounters(runtime)
    console.log(
      JSON.stringify(
        {
          scope:
            "Local workerd SQL cursor totals only, excluding KV. One batch contains 100 events and 40 facts. Loaded starts with 2,800 retained rows.",
          ...sample,
        },
        null,
        2,
      ),
    )
    assert(
      sample.loaded.reads < 100 && sample.loaded.reads <= sample.empty.reads + 10,
      "Projection scanned history",
    )
    assert(sample.cleanup.reads < 100, "Cleanup scanned history")
    assert(sample.audit.reads >= 2940 && sample.restart.reads < 100, "Expected one scheduled audit")
  } finally {
    await runtime.dispose()
  }
}
