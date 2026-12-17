import * as Cloudflare from "@alchemy.run/cloudflare"
import type { Input } from "alchemy/Input"
import type * as Output from "alchemy/Output"
import { Config, Effect, type Redacted } from "effect"

type Secret = Input<Redacted.Redacted<string>>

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
  sql?: Cloudflare.Worker
  // The ingestion Worker in this account, by script name, and its database.
  ingest?: {
    worker: Input<string>
    profiles: Cloudflare.D1.Database
  }
  root?: string
}) {
  const { ingest, root = "." } = settings
  const db = yield* Cloudflare.D1.Database("WaystoneDB", {
    migrations: `${root}/migrations`,
    // Flag checks read releases, audiences and traits from the nearest replica.
    readReplication: { mode: "auto" },
  })
  const landing = settings.datasets
    ? yield* Cloudflare.R2.Bucket("WarehouseLanding", { forceDestroy: false })
    : undefined
  const logging = yield* Config.Boolean("WAYSTONE_OBSERVABILITY").pipe(Config.withDefault(true))
  const app = yield* Cloudflare.Worker("Waystone", {
    main: `${root}/src/worker/index.ts`,
    compatibility: { date: "2026-10-01" },
    dev: { host: "127.0.0.1", port: 1337 },
    assets: { directory: `${root}/../console/dist` },
    crons: ["* * * * *"],
    observability: { enabled: logging, logs: { enabled: logging, invocationLogs: false } },
    tags: settings.tags,
    env: {
      ...(settings.datasets && landing
        ? {
            DATASETS: settings.datasets,
            LANDING: landing,
          }
        : {}),
      ...(settings.sql ? { BASIN_SQL: settings.sql } : {}),
      DB: db,
      ...(ingest
        ? {
            INGEST_PROFILES: Cloudflare.DurableObject("Profile", { scriptName: ingest.worker }),
            INGEST_DB: ingest.profiles,
          }
        : {}),
      // Traits of environments without a collector.
      PROFILES: Cloudflare.DurableObject("Profile", { storage: "sqlite" }),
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
  // Cloudflare documents error 1042 for a plain fetch between two Workers on
  // one zone. A service binding has no such limit.
  if (ingest)
    yield* app.bind("INGEST", { bindings: [{ type: "service", name: "INGEST", service: ingest.worker }] })
  return { worker: app, url: app.url.as<string>(), database: db.databaseName }
})
