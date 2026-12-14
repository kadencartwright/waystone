import { deploymentState } from "../../packages/infra/state.ts"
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
    return yield* application({
      datasets: lake?.stream,
      tags: lake ? [Output.interpolate`waystone:datasets:${lake.pipeline.pipelineId}`] : undefined,
      // Existing catalogs are queryable without provisioning the dataset stream.
      lake: yield* lake ? Config.Redacted("WAYSTONE_LAKE") : optional("WAYSTONE_LAKE"),
      sources: yield* optional("WAYSTONE_SOURCES"),
      delivery: yield* optional("WAYSTONE_DELIVERY"),
      webhookHosts: yield* Config.String("WEBHOOK_HOSTS").pipe(Config.withDefault("")),
      bridges: yield* Config.Redacted("WAYSTONE_BRIDGES"),
      admin: yield* Config.Redacted("ADMIN_TOKEN"),
      unit: yield* Config.Redacted("UNIT_SECRET"),
    })
  }),
)
