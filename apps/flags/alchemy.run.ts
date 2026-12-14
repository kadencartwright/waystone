import * as Output from "alchemy/Output"
import { lakeResources } from "./infra-lake.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect, Redacted } from "effect"

export const stack = (local: boolean) =>
  Alchemy.Stack(
    local ? "WaystoneLocal" : "Waystone",
    {
      providers: Cloudflare.providers(),
      state: local ? Alchemy.localState() : Cloudflare.state(),
    },
    Effect.gen(function* () {
      const db = yield* Cloudflare.D1.Database("WaystoneDB", { migrations: "./migrations" })
      const lake = local ? undefined : yield* lakeResources
      const app = yield* Cloudflare.Worker("Waystone", {
        main: "./src/worker/index.ts",
        compatibility: { date: "2026-10-01" },
        assets: { directory: "./dist" },
        crons: local ? [] : ["* * * * *"],
        observability: { enabled: false },
        tags: lake ? [Output.interpolate`waystone:datasets:${lake.pipeline.pipelineId}`] : undefined,
        env: {
          ...(lake
            ? {
                DATASETS: lake.stream,
                LISTENER_INDEX: Cloudflare.DurableObject("ListenerIndex", { storage: "sqlite" }),
                LANDING: lake.landing,
              }
            : {}),
          // Existing ingestion catalogs can be queried without provisioning
          // a fourth stream. Dataset publishing still requires the registry.
          WAYSTONE_LAKE: local
            ? ""
            : lake
              ? Config.Redacted("WAYSTONE_LAKE")
              : Config.Redacted("WAYSTONE_LAKE").pipe(Config.withDefault(Redacted.make(""))),
          DB: db,
          STUDIO: Cloudflare.DurableObject("Warehouse", { storage: "sqlite" }),
          WAYSTONE_SOURCES: local
            ? ""
            : Config.Redacted("WAYSTONE_SOURCES").pipe(Config.withDefault(Redacted.make(""))),
          WAYSTONE_DELIVERY: Config.Redacted("WAYSTONE_DELIVERY").pipe(Config.withDefault(Redacted.make(""))),
          WEBHOOK_HOSTS: Config.String("WEBHOOK_HOSTS").pipe(Config.withDefault("")),
          BRIDGES: local ? "{}" : Config.Redacted("WAYSTONE_BRIDGES"),
          ADMIN_TOKEN: Config.Redacted(local ? "FLAGSTONE_LOCAL_ADMIN" : "ADMIN_TOKEN"),
          UNIT_SECRET: Config.Redacted(local ? "FLAGSTONE_LOCAL_UNIT" : "UNIT_SECRET"),
        },
      })
      return { url: app.url.as<string>(), database: db.databaseName }
    }),
  )

export default stack(false)
