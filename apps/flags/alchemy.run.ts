import { deploymentState } from "@waystone/infra/state"
import { parseBridges } from "@waystone/protocol/bridges"
import * as Output from "alchemy/Output"
import { application } from "./infra-app.ts"
import { lakeResources } from "./infra-lake.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect, Redacted } from "effect"

const optional = (name: string) => Config.Redacted(name).pipe(Config.withDefault(Redacted.make("")))

export default Alchemy.Stack(
  "Waystone",
  { providers: Cloudflare.providers(), state: deploymentState() },
  Effect.gen(function* () {
    const lake = yield* lakeResources
    const bridges = yield* Config.Redacted("WAYSTONE_BRIDGES")
    const ingest = yield* Config.String("WAYSTONE_INGEST_WORKER").pipe(Config.withDefault(""))
    const profiles = yield* Config.String("WAYSTONE_INGEST_DATABASE").pipe(Config.withDefault(""))
    if (!ingest !== !profiles || (!ingest && parseBridges(Redacted.value(bridges), []).size))
      throw new Error(
        "Set WAYSTONE_INGEST_WORKER and WAYSTONE_INGEST_DATABASE to the names printed by the ingestion deployment",
      )
    const { url, database } = yield* application({
      datasets: lake?.stream,
      tags: lake ? [Output.interpolate`waystone:datasets:${lake.pipeline.pipelineId}`] : undefined,
      // Existing catalogs are queryable without provisioning the dataset stream.
      lake: yield* lake ? Config.Redacted("WAYSTONE_LAKE") : optional("WAYSTONE_LAKE"),
      sources: yield* optional("WAYSTONE_SOURCES"),
      delivery: yield* optional("WAYSTONE_DELIVERY"),
      webhookHosts: yield* Config.String("WEBHOOK_HOSTS").pipe(Config.withDefault("")),
      bridges,
      ingest: ingest
        ? { worker: ingest, profiles: Cloudflare.D1.Database.lookup({ name: profiles }) }
        : undefined,
      admin: yield* Config.Redacted("ADMIN_TOKEN"),
      unit: yield* Config.Redacted("UNIT_SECRET"),
    })
    return { url, database }
  }),
)
