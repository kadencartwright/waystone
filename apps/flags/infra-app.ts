import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Output from "alchemy/Output"
import { Config, Effect, type Redacted } from "effect"

type Secret = Redacted.Redacted<string>

export const application = Effect.fn("WaystoneApplication")(function* (settings: {
  admin: Secret
  unit: Secret
  bridges: Secret
  lake: Secret
  sources: Secret
  delivery: Secret
  webhookHosts: string
  datasets?: Cloudflare.Basin.Stream | Cloudflare.WorkerEntrypointBinding
  tags?: Output.Output<string>[]
  ingest?: Cloudflare.Worker
  sql?: Cloudflare.Worker
}) {
  const db = yield* Cloudflare.D1.Database("WaystoneDB", { migrations: "./migrations" })
  const landing = settings.datasets
    ? yield* Cloudflare.R2.Bucket("WarehouseLanding", { forceDestroy: false })
    : undefined
  const logging = yield* Config.Boolean("WAYSTONE_OBSERVABILITY").pipe(Config.withDefault(true))
  const app = yield* Cloudflare.Worker("Waystone", {
    main: "./src/worker/index.ts",
    compatibility: { date: "2026-10-01" },
    dev: { host: "127.0.0.1", port: 1337 },
    assets: { directory: "../console/dist" },
    crons: ["* * * * *"],
    observability: { enabled: logging, logs: { enabled: logging, invocationLogs: false } },
    tags: settings.tags,
    env: {
      ...(settings.datasets && landing
        ? {
            DATASETS: settings.datasets,
            LISTENER_INDEX: Cloudflare.DurableObject("ListenerIndex", { storage: "sqlite" }),
            LANDING: landing,
          }
        : {}),
      ...(settings.ingest ? { INGEST: settings.ingest } : {}),
      ...(settings.sql ? { BASIN_SQL: settings.sql } : {}),
      DB: db,
      STUDIO: Cloudflare.DurableObject("Warehouse", { storage: "sqlite" }),
      WAYSTONE_LAKE: settings.lake,
      WAYSTONE_SOURCES: settings.sources,
      WAYSTONE_DELIVERY: settings.delivery,
      WEBHOOK_HOSTS: settings.webhookHosts,
      BRIDGES: settings.bridges,
      ADMIN_TOKEN: settings.admin,
      UNIT_SECRET: settings.unit,
    },
  })
  return { url: app.url.as<string>(), database: db.databaseName }
})
