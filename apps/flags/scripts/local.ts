import { splitSqliteStatements } from "@alchemy.run/sql/SqlFile"
import { readFile, readdir } from "node:fs/promises"
import { build } from "esbuild"
import { Miniflare, type DevConfig } from "miniflare"

export async function bundle() {
  const result = await build({
    entryPoints: ["src/worker/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
    target: "es2023",
    platform: "browser",
    minify: true,
  })
  return result.outputFiles[0].text
}

export async function local(options: {
  admin: string
  secret: string
  assets?: boolean
  webhookHosts?: string
  sources?: string
  delivery?: string
  lake?: string
  bridges?: Record<string, { origin: string; key: string; erasureKey?: string }>
  outboundService?: DevConfig["outboundService"]
  seedLegacy?: (db: Awaited<ReturnType<Miniflare["getD1Database"]>>) => Promise<void>
}) {
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    enableDevRegistry: false,
    cf: false,
    workers: [
      {
        dev: { outboundService: options.outboundService },
        config: {
          name: "flagstone",
          compatibilityDate: "2026-10-01",
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: await bundle() } },
          },
          exports: {
            ListenerIndex: { type: "durable-object", storage: "sqlite" },
            Warehouse: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            LISTENER_INDEX: { type: "durable-object", worker: "flagstone", exportName: "ListenerIndex" },
            STUDIO: { type: "durable-object", worker: "flagstone", exportName: "Warehouse" },
            WAYSTONE_DELIVERY: { type: "text", value: options.delivery ?? "" },
            WAYSTONE_LAKE: { type: "text", value: options.lake ?? "" },
            ...(options.lake
              ? { DATASETS: { type: "pipeline" as const, streamId: "waystone-datasets" } }
              : {}),
            WAYSTONE_SOURCES: { type: "text", value: options.sources ?? "" },
            DB: { type: "d1", id: "flagstone" },
            ADMIN_TOKEN: { type: "text", value: options.admin },
            WEBHOOK_HOSTS: { type: "text", value: options.webhookHosts ?? "" },
            BRIDGES: { type: "text", value: JSON.stringify(options.bridges ?? {}) },
            UNIT_SECRET: { type: "text", value: options.secret },
          },
          assets: options.assets ? { directory: "../console/dist", hasUserWorker: true } : undefined,
        },
      },
    ],
  })
  try {
    const db = await mf.getD1Database("DB")
    for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = await readFile("migrations/" + file, "utf8")
      const statements = splitSqliteStatements(sql)
      await db.batch(statements.map((s) => db.prepare(s)))
      if (file === "0001_initial.sql") await options.seedLegacy?.(db)
    }
    return mf
  } catch (error) {
    await mf.dispose()
    throw error
  }
}
