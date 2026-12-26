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
  sql?: Cloudflare.Worker
  product?: {
    events: Cloudflare.Basin.Stream | Cloudflare.WorkerEntrypointBinding
    changes: Cloudflare.Basin.Stream | Cloudflare.WorkerEntrypointBinding
    routes?: Output.Output<string[]>
    warehouse: Input<string>
    sqlToken: Secret
  }
  root?: string
}) {
  const { product, root = "." } = settings
  const db = yield* Cloudflare.D1.Database("WaystoneDB", {
    migrations: `${root}/migrations`,
    // Flag checks read releases, audiences and traits from the nearest replica.
    readReplication: { mode: "auto" },
  })
  const productDB = product
    ? yield* Cloudflare.D1.Database("ProductDB", {
        migrations: new URL("../../packages/alchemy-product/migrations", import.meta.url).pathname,
        readReplication: { mode: "auto" },
      })
    : undefined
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
    env: {
      ...(settings.datasets && landing
        ? {
            DATASETS: settings.datasets,
            LANDING: landing,
          }
        : {}),
      ...(settings.sql ? { BASIN_SQL: settings.sql } : {}),
      DB: db,
      ...(product && productDB
        ? {
            PRODUCT_DB: productDB,
            PRODUCT_ALARMS: Cloudflare.DurableObject("ProductAlarm", { storage: "sqlite" }),
            ...(product.routes ? { PRODUCT_ROUTES: product.routes } : {}),
            events_v1: product.events,
            changes_v1: product.changes,
            WAREHOUSE: product.warehouse,
            SQL_TOKEN: product.sqlToken,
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
  return { productDB, worker: app, url: app.url.as<string>(), database: db.databaseName }
})
