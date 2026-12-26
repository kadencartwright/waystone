import { deploymentState } from "@waystone/infra/state"
import { parseBridges } from "@waystone/protocol/bridges"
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
    const bridges = yield* Config.Redacted("WAYSTONE_BRIDGES")
    const product = parseBridges(Redacted.value(bridges), []).size ? yield* lakeResources : undefined
    const { url, database } = yield* application({
      product,
      datasets: product?.datasets,
      lake: yield* optional("WAYSTONE_LAKE"),
      sources: yield* optional("WAYSTONE_SOURCES"),
      delivery: yield* optional("WAYSTONE_DELIVERY"),
      webhookHosts: yield* Config.String("WEBHOOK_HOSTS").pipe(Config.withDefault("")),
      bridges,
      admin: yield* Config.Redacted("ADMIN_TOKEN"),
      unit: yield* Config.Redacted("UNIT_SECRET"),
    })
    return { url, database }
  }),
)
